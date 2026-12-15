-- =============================================================================
-- 3. Phase 4C BEGIN/ROLLBACK Rehearsal (SQL Editor Safe)
-- =============================================================================
-- Dynamically snapshots all 14 installed legacy + Phase 4A RPC fingerprints
-- BEFORE applying the exact inline migration, verifies 0 fingerprint drift
-- and hardened Phase 4C objects AFTER, and terminates with ROLLBACK.
-- =============================================================================

BEGIN;
SET LOCAL statement_timeout = '10000';
SET LOCAL lock_timeout = '3000';

CREATE TEMP TABLE pre_rehearsal_rpc_fingerprints ON COMMIT DROP AS
SELECT
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  md5(pg_get_functiondef(p.oid)) AS definition_md5
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'list_maintenance_issues_v2',
    'list_supervisor_maintenance_issues_v2',
    'list_managed_maintenance_issues_v2',
    'list_managed_maintenance_issues',
    'list_maintenance_issue_attachments',
    'list_maintenance_issues_page',
    'list_supervisor_maintenance_issues_page',
    'list_managed_maintenance_issues_page',
    'get_maintenance_issue_detail',
    'get_supervisor_maintenance_issue_detail',
    'get_managed_maintenance_issue_detail',
    'get_maintenance_issue_attachment_for_read',
    'get_supervisor_maintenance_issue_attachment_for_read',
    'get_managed_maintenance_issue_attachment_for_read'
  );

-- Phase 4C: Additive Maintenance Pagination v2 RPCs resolving Phase 5A functional blockers:
-- 1. Global urgent_high counter in status_counts
-- 2. Server-side location_scope_filter ('branch' | 'office' | null)
-- 3. Role-specific calendar-date timezone parity (Asia/Riyadh for Maintenance, UTC for Manager)
-- 4. Full original 6-field search parity (title, branchName, category, location, description, reportedBy)
-- 5. Server-generated Asia/Riyadh quick date counts (all, today, yesterday) in list_maintenance_issues_page_v2
--
-- Preserves 20261214120000_maintenance_keyset_pagination_and_detail.sql and all 9 Phase 4A RPCs untouched.

-- 1. Supporting index for org + location_scope + created_at DESC, id DESC (Office-only pagination)
create index if not exists maintenance_issues_org_scope_created_id_idx
  on public.maintenance_issues(organization_id, location_scope, created_at desc, id desc);

-- 2. Additive Maintenance Issues Paginated RPC v2 (Maintenance role only, org-scoped, Asia/Riyadh dates)
create or replace function public.list_maintenance_issues_page_v2(
  actor_user_id uuid,
  access_user_id uuid,
  target_organization_id uuid default null,
  branch_filter uuid default null,
  location_scope_filter text default null,
  status_filter text default null,
  priority_filter text default null,
  category_filter text default null,
  search_filter text default null,
  date_from_filter date default null,
  date_to_filter date default null,
  cursor_created_at timestamptz default null,
  cursor_id uuid default null,
  requested_page_size integer default 25,
  include_counts boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  page_size integer := coalesce(requested_page_size, 25);
  should_include_counts boolean := coalesce(include_counts, true);
  cleaned_search text := nullif(btrim(search_filter), '');
  escaped_search text;
  ref_now timestamptz := clock_timestamp();
  riyadh_today date := (ref_now at time zone 'Asia/Riyadh')::date;
  riyadh_yesterday date := riyadh_today - 1;
  today_start_ts timestamptz := (riyadh_today::timestamp at time zone 'Asia/Riyadh');
  today_end_ts timestamptz := ((riyadh_today + 1)::timestamp at time zone 'Asia/Riyadh');
  yesterday_start_ts timestamptz := (riyadh_yesterday::timestamp at time zone 'Asia/Riyadh');
  date_from_ts timestamptz;
  date_to_ts timestamptz;
  result_payload jsonb;
begin
  -- Enforce exactly one Maintenance identity mode (auth user OR PIN access user, never both or neither)
  if (actor_user_id is null) = (access_user_id is null) then
    raise exception 'maintenance issue access denied' using errcode = '42501';
  end if;
  if page_size < 1 or page_size > 100 then
    raise exception 'invalid maintenance issue page size' using errcode = '22023';
  end if;
  if (cursor_created_at is null) <> (cursor_id is null) then
    raise exception 'incomplete maintenance issue cursor' using errcode = '22023';
  end if;
  if (location_scope_filter is not null and location_scope_filter not in ('branch', 'office'))
    or (branch_filter is not null and location_scope_filter = 'office')
    or (status_filter is not null and status_filter not in ('new', 'in_progress', 'waiting_parts', 'resolved', 'closed'))
    or (priority_filter is not null and priority_filter not in ('low', 'normal', 'high', 'urgent'))
    or (category_filter is not null and category_filter not in ('equipment', 'plumbing', 'electrical', 'refrigeration', 'building', 'other'))
    or (date_from_filter is not null and date_to_filter is not null and date_from_filter > date_to_filter) then
    raise exception 'invalid maintenance issue filter' using errcode = '22023';
  end if;

  if target_organization_id is not null
    and not private.actor_can_maintain_organization(actor_user_id, access_user_id, target_organization_id) then
    raise exception 'maintenance issue access denied' using errcode = '42501';
  end if;

  if branch_filter is not null then
    if not exists (
      select 1
      from public.branches branch
      where branch.id = branch_filter
        and (target_organization_id is null or branch.organization_id = target_organization_id)
        and private.actor_can_maintain_organization(actor_user_id, access_user_id, branch.organization_id)
    ) then
      raise exception 'maintenance issue access denied' using errcode = '42501';
    end if;
  end if;

  -- SARGable Asia/Riyadh calendar-date bounds matching Maintenance Dashboard local date semantics
  if date_from_filter is not null then
    date_from_ts := (date_from_filter::timestamp at time zone 'Asia/Riyadh');
  end if;
  if date_to_filter is not null then
    date_to_ts := ((date_to_filter + 1)::timestamp at time zone 'Asia/Riyadh');
  end if;
  if cleaned_search is not null then
    escaped_search := '%' || private.escape_like_pattern(cleaned_search) || '%';
  end if;

  with authorized_orgs as (
    select distinct org.id as organization_id
    from public.organizations org
    where org.active
      and (target_organization_id is null or org.id = target_organization_id)
      and (
        (
          actor_user_id is not null
          and exists (
            select 1
            from public.maintenance_memberships membership
            join public.profiles profile on profile.id = membership.user_id
            where membership.user_id = actor_user_id
              and membership.organization_id = org.id
              and membership.active
              and profile.disabled_at is null
              and not profile.must_change_password
          )
        )
        or (
          access_user_id is not null
          and exists (
            select 1
            from public.maintenance_access_users access_user
            where access_user.id = access_user_id
              and access_user.organization_id = org.id
              and access_user.active
          )
        )
      )
  ),
  base_no_date as (
    select
      issue.id,
      issue.organization_id,
      issue.branch_id,
      case when issue.location_scope = 'office' then 'Office' else branch.name end as resolved_branch_name,
      issue.location_scope,
      issue.title,
      issue.category,
      issue.priority,
      issue.status,
      issue.description,
      issue.location,
      issue.reported_by,
      reporter.full_name as resolved_reporter_name,
      issue.assigned_to,
      issue.responsible_person_name,
      issue.revision,
      issue.planned_repair_date,
      issue.created_at,
      issue.updated_at
    from public.maintenance_issues issue
    join authorized_orgs auth_org on auth_org.organization_id = issue.organization_id
    left join public.branches branch on branch.id = issue.branch_id
    left join public.profiles reporter on reporter.id = issue.reported_by
    where (branch_filter is null or issue.branch_id = branch_filter)
      and (location_scope_filter is null or issue.location_scope = location_scope_filter)
      and (priority_filter is null or issue.priority = priority_filter)
      and (category_filter is null or issue.category = category_filter)
      and (
        escaped_search is null
        or issue.title ilike escaped_search escape '\'
        or (case when issue.location_scope = 'office' then 'Office' else coalesce(branch.name, '') end) ilike escaped_search escape '\'
        or issue.category ilike escaped_search escape '\'
        or coalesce(issue.location, '') ilike escaped_search escape '\'
        or coalesce(issue.description, '') ilike escaped_search escape '\'
        or coalesce(reporter.full_name, '') ilike escaped_search escape '\'
      )
  ),
  base_filtered as (
    select *
    from base_no_date bnd
    where (date_from_ts is null or bnd.created_at >= date_from_ts)
      and (date_to_ts is null or bnd.created_at < date_to_ts)
  ),
  counters as (
    -- Matches original Maintenance Dashboard `metrics`: complete authorized organization dataset (unfiltered)
    select
      count(*) filter (where issue.status = 'new')::integer as new_count,
      count(*) filter (where issue.status = 'in_progress')::integer as in_progress_count,
      count(*) filter (where issue.status = 'waiting_parts')::integer as waiting_parts_count,
      count(*) filter (where issue.status = 'resolved')::integer as resolved_count,
      count(*) filter (where issue.status = 'closed')::integer as closed_count,
      count(*) filter (where issue.status in ('new', 'in_progress', 'waiting_parts'))::integer as open_count,
      count(*) filter (where issue.status in ('resolved', 'closed'))::integer as completed_count,
      count(*) filter (where issue.priority in ('urgent', 'high'))::integer as urgent_high_count,
      count(*)::integer as all_count
    from public.maintenance_issues issue
    join authorized_orgs auth_org on auth_org.organization_id = issue.organization_id
    where should_include_counts
  ),
  filtered_totals as (
    select
      count(*)::integer as filtered_total_count
    from base_filtered bf
    where should_include_counts
      and (status_filter is null or bf.status = status_filter)
  ),
  date_chip_counts as (
    select
      count(*)::integer as all_count,
      count(*) filter (where bnd.created_at >= today_start_ts and bnd.created_at < today_end_ts)::integer as today_count,
      count(*) filter (where bnd.created_at >= yesterday_start_ts and bnd.created_at < today_start_ts)::integer as yesterday_count
    from base_no_date bnd
    where should_include_counts
      and (status_filter is null or bnd.status = status_filter)
  ),
  page_plus_one as (
    select
      bf.*,
      row_number() over (order by bf.created_at desc, bf.id desc) as rn
    from base_filtered bf
    where (status_filter is null or bf.status = status_filter)
      and (
        cursor_created_at is null
        or (bf.created_at, bf.id) < (cursor_created_at, cursor_id)
      )
    order by bf.created_at desc, bf.id desc
    limit page_size + 1
  ),
  page_rows as (
    select * from page_plus_one where rn <= page_size
  ),
  has_more_flag as (
    select exists(select 1 from page_plus_one where rn > page_size) as has_more
  ),
  attachment_counts as (
    select
      att.maintenance_issue_id,
      count(*) filter (where att.attachment_type = 'issue')::integer as before_photo_count,
      count(*) filter (where att.attachment_type = 'repair')::integer as after_photo_count
    from public.maintenance_issue_attachments att
    join page_rows pr on pr.id = att.maintenance_issue_id
    group by att.maintenance_issue_id
  ),
  update_stats as (
    select
      u.issue_id,
      count(*)::integer as update_count,
      max(u.created_at) as latest_update_at,
      (array_agg(u.status order by u.created_at desc, u.id desc))[1] as latest_update_status
    from public.maintenance_issue_updates u
    join page_rows pr on pr.id = u.issue_id
    group by u.issue_id
  ),
  items_json as (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', pr.id,
        'branch_id', pr.branch_id,
        'branch_name', pr.resolved_branch_name,
        'location_scope', pr.location_scope,
        'title', pr.title,
        'category', pr.category,
        'priority', pr.priority,
        'status', pr.status,
        'description', pr.description,
        'location', pr.location,
        'reported_by', pr.reported_by,
        'reporter_name', pr.resolved_reporter_name,
        'assigned_to', pr.assigned_to,
        'responsible_person_name', pr.responsible_person_name,
        'revision', pr.revision,
        'planned_repair_date', pr.planned_repair_date,
        'created_at', pr.created_at,
        'updated_at', pr.updated_at,
        'before_photo_count', coalesce(ac.before_photo_count, 0),
        'after_photo_count', coalesce(ac.after_photo_count, 0),
        'update_count', coalesce(us.update_count, 0),
        'latest_update_at', us.latest_update_at,
        'latest_update_status', us.latest_update_status
      ) order by pr.rn
    ), '[]'::jsonb) as items
    from page_rows pr
    left join attachment_counts ac on ac.maintenance_issue_id = pr.id
    left join update_stats us on us.issue_id = pr.id
  ),
  tail_row as (
    select pr.created_at, pr.id from page_rows pr order by pr.rn desc limit 1
  )
  select jsonb_build_object(
    'maintenance_issues', items_json.items,
    'page_size', page_size,
    'has_more', hmf.has_more,
    'next_cursor', case
      when hmf.has_more and tr.id is not null then
        jsonb_build_object('created_at', tr.created_at, 'id', tr.id)
      else null
    end,
    'total_count', case when should_include_counts then ft.filtered_total_count else null end,
    'status_counts', case
      when should_include_counts then jsonb_build_object(
        'new', c.new_count,
        'in_progress', c.in_progress_count,
        'waiting_parts', c.waiting_parts_count,
        'resolved', c.resolved_count,
        'closed', c.closed_count,
        'open', c.open_count,
        'completed', c.completed_count,
        'urgent_high', c.urgent_high_count,
        'all', c.all_count
      )
      else null
    end,
    'date_counts', case
      when should_include_counts then jsonb_build_object(
        'reference_date', riyadh_today::text,
        'yesterday_date', riyadh_yesterday::text,
        'all', dcc.all_count,
        'today', dcc.today_count,
        'yesterday', dcc.yesterday_count
      )
      else null
    end
  ) into result_payload
  from items_json
  cross join has_more_flag hmf
  left join tail_row tr on true
  left join counters c on should_include_counts
  left join filtered_totals ft on should_include_counts
  left join date_chip_counts dcc on should_include_counts;

  return result_payload;
end;
$$;

revoke all on function public.list_maintenance_issues_page_v2(
  uuid, uuid, uuid, uuid, text, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) from public, anon, authenticated;
grant execute on function public.list_maintenance_issues_page_v2(
  uuid, uuid, uuid, uuid, text, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) to service_role;

-- 3. Additive Manager Maintenance Issues Paginated RPC v2 (Manager role only, org-scoped, UTC dates)
create or replace function public.list_managed_maintenance_issues_page_v2(
  actor_user_id uuid,
  target_organization_id uuid,
  branch_filter uuid default null,
  location_scope_filter text default null,
  status_filter text default null,
  priority_filter text default null,
  category_filter text default null,
  search_filter text default null,
  date_from_filter date default null,
  date_to_filter date default null,
  cursor_created_at timestamptz default null,
  cursor_id uuid default null,
  requested_page_size integer default 25,
  include_counts boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  page_size integer := coalesce(requested_page_size, 25);
  should_include_counts boolean := coalesce(include_counts, true);
  cleaned_search text := nullif(btrim(search_filter), '');
  escaped_search text;
  date_from_ts timestamptz;
  date_to_ts timestamptz;
  result_payload jsonb;
begin
  if page_size < 1 or page_size > 100 then
    raise exception 'invalid managed maintenance issue page size' using errcode = '22023';
  end if;
  if (cursor_created_at is null) <> (cursor_id is null) then
    raise exception 'incomplete managed maintenance issue cursor' using errcode = '22023';
  end if;

  if not private.actor_manages_active_organization(actor_user_id, target_organization_id)
    or (branch_filter is not null and not exists (
      select 1 from public.branches managed_branch
      where managed_branch.id = branch_filter
        and managed_branch.organization_id = target_organization_id
    )) then
    raise exception 'managed maintenance issue access denied' using errcode = '42501';
  end if;

  if (location_scope_filter is not null and location_scope_filter not in ('branch', 'office'))
    or (branch_filter is not null and location_scope_filter = 'office')
    or (status_filter is not null and status_filter not in ('new', 'in_progress', 'waiting_parts', 'resolved', 'closed'))
    or (priority_filter is not null and priority_filter not in ('low', 'normal', 'high', 'urgent'))
    or (category_filter is not null and category_filter not in ('equipment', 'plumbing', 'electrical', 'refrigeration', 'building', 'other'))
    or (date_from_filter is not null and date_to_filter is not null and date_from_filter > date_to_filter) then
    raise exception 'invalid managed maintenance issue filter' using errcode = '22023';
  end if;

  -- Preserve Manager phase1 UTC calendar-date filtering
  if date_from_filter is not null then
    date_from_ts := (date_from_filter::timestamp at time zone 'UTC');
  end if;
  if date_to_filter is not null then
    date_to_ts := ((date_to_filter + 1)::timestamp at time zone 'UTC');
  end if;
  if cleaned_search is not null then
    escaped_search := '%' || private.escape_like_pattern(cleaned_search) || '%';
  end if;

  with base_filtered as (
    select
      issue.id,
      issue.organization_id,
      issue.branch_id,
      case when issue.location_scope = 'office' then 'Office' else branch.name end as resolved_branch_name,
      issue.location_scope,
      issue.title,
      issue.category,
      issue.priority,
      issue.status,
      issue.description,
      issue.location,
      issue.reported_by,
      reporter.full_name as resolved_reporter_name,
      issue.responsible_person_name,
      issue.revision,
      issue.planned_repair_date,
      issue.created_at,
      issue.updated_at
    from public.maintenance_issues issue
    left join public.branches branch on branch.id = issue.branch_id
    left join public.profiles reporter on reporter.id = issue.reported_by
    where issue.organization_id = target_organization_id
      and (branch_filter is null or issue.branch_id = branch_filter)
      and (location_scope_filter is null or issue.location_scope = location_scope_filter)
      and (priority_filter is null or issue.priority = priority_filter)
      and (category_filter is null or issue.category = category_filter)
      and (date_from_ts is null or issue.created_at >= date_from_ts)
      and (date_to_ts is null or issue.created_at < date_to_ts)
      and (
        escaped_search is null
        or issue.title ilike escaped_search escape '\'
        or (case when issue.location_scope = 'office' then 'Office' else coalesce(branch.name, '') end) ilike escaped_search escape '\'
        or issue.category ilike escaped_search escape '\'
        or coalesce(issue.location, '') ilike escaped_search escape '\'
        or coalesce(issue.description, '') ilike escaped_search escape '\'
        or coalesce(reporter.full_name, '') ilike escaped_search escape '\'
      )
  ),
  counters as (
    -- Matches original Manager Maintenance UI: all counters reflect the complete filtered dataset (including status_filter)
    select
      count(*) filter (where bf.status = 'new')::integer as new_count,
      count(*) filter (where bf.status = 'in_progress')::integer as in_progress_count,
      count(*) filter (where bf.status = 'waiting_parts')::integer as waiting_parts_count,
      count(*) filter (where bf.status = 'resolved')::integer as resolved_count,
      count(*) filter (where bf.status = 'closed')::integer as closed_count,
      count(*) filter (where bf.status in ('new', 'in_progress', 'waiting_parts'))::integer as open_count,
      count(*) filter (where bf.status in ('resolved', 'closed'))::integer as completed_count,
      count(*)::integer as filtered_total_count,
      count(*) filter (where bf.priority in ('urgent', 'high'))::integer as urgent_high_count
    from base_filtered bf
    where should_include_counts
      and (status_filter is null or bf.status = status_filter)
  ),
  page_plus_one as (
    select
      bf.*,
      row_number() over (order by bf.created_at desc, bf.id desc) as rn
    from base_filtered bf
    where (status_filter is null or bf.status = status_filter)
      and (
        cursor_created_at is null
        or (bf.created_at, bf.id) < (cursor_created_at, cursor_id)
      )
    order by bf.created_at desc, bf.id desc
    limit page_size + 1
  ),
  page_rows as (
    select * from page_plus_one where rn <= page_size
  ),
  has_more_flag as (
    select exists(select 1 from page_plus_one where rn > page_size) as has_more
  ),
  attachment_counts as (
    select
      att.maintenance_issue_id,
      count(*) filter (where att.attachment_type = 'issue')::integer as before_photo_count,
      count(*) filter (where att.attachment_type = 'repair')::integer as after_photo_count
    from public.maintenance_issue_attachments att
    join page_rows pr on pr.id = att.maintenance_issue_id
    group by att.maintenance_issue_id
  ),
  update_stats as (
    select
      u.issue_id,
      count(*)::integer as update_count,
      max(u.created_at) as latest_update_at,
      (array_agg(u.status order by u.created_at desc, u.id desc))[1] as latest_update_status
    from public.maintenance_issue_updates u
    join page_rows pr on pr.id = u.issue_id
    group by u.issue_id
  ),
  items_json as (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', pr.id,
        'branch_id', pr.branch_id,
        'branch_name', pr.resolved_branch_name,
        'location_scope', pr.location_scope,
        'title', pr.title,
        'category', pr.category,
        'priority', pr.priority,
        'status', pr.status,
        'description', pr.description,
        'location', pr.location,
        'reported_by', pr.reported_by,
        'reporter_name', pr.resolved_reporter_name,
        'responsible_person_name', pr.responsible_person_name,
        'revision', pr.revision,
        'planned_repair_date', pr.planned_repair_date,
        'created_at', pr.created_at,
        'updated_at', pr.updated_at,
        'before_photo_count', coalesce(ac.before_photo_count, 0),
        'after_photo_count', coalesce(ac.after_photo_count, 0),
        'update_count', coalesce(us.update_count, 0),
        'latest_update_at', us.latest_update_at,
        'latest_update_status', us.latest_update_status
      ) order by pr.rn
    ), '[]'::jsonb) as items
    from page_rows pr
    left join attachment_counts ac on ac.maintenance_issue_id = pr.id
    left join update_stats us on us.issue_id = pr.id
  ),
  tail_row as (
    select pr.created_at, pr.id from page_rows pr order by pr.rn desc limit 1
  )
  select jsonb_build_object(
    'maintenance_issues', items_json.items,
    'page_size', page_size,
    'has_more', hmf.has_more,
    'next_cursor', case
      when hmf.has_more and tr.id is not null then
        jsonb_build_object('created_at', tr.created_at, 'id', tr.id)
      else null
    end,
    'total_count', case when should_include_counts then c.filtered_total_count else null end,
    'status_counts', case
      when should_include_counts then jsonb_build_object(
        'new', c.new_count,
        'in_progress', c.in_progress_count,
        'waiting_parts', c.waiting_parts_count,
        'resolved', c.resolved_count,
        'closed', c.closed_count,
        'open', c.open_count,
        'completed', c.completed_count,
        'urgent_high', c.urgent_high_count,
        'all', c.filtered_total_count
      )
      else null
    end
  ) into result_payload
  from items_json
  cross join has_more_flag hmf
  left join tail_row tr on true
  left join counters c on should_include_counts;

  return result_payload;
end;
$$;

revoke all on function public.list_managed_maintenance_issues_page_v2(
  uuid, uuid, uuid, text, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) from public, anon, authenticated;
grant execute on function public.list_managed_maintenance_issues_page_v2(
  uuid, uuid, uuid, text, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) to service_role;


DO $$
DECLARE
  v_pre_cnt integer;
  v_changed_cnt integer;
  v_new_cnt integer;
  v_idx_valid boolean;
BEGIN
  SELECT count(*) INTO v_pre_cnt FROM pre_rehearsal_rpc_fingerprints;
  IF v_pre_cnt <> 14 THEN
    RAISE EXCEPTION 'Rehearsal failed: expected 14 pre-rehearsal RPCs, found %', v_pre_cnt;
  END IF;

  SELECT count(*) INTO v_changed_cnt
  FROM pre_rehearsal_rpc_fingerprints pre
  LEFT JOIN pg_proc p ON p.proname = pre.function_name
    AND p.pronamespace = 'public'::regnamespace
    AND pg_get_function_identity_arguments(p.oid) = pre.identity_args
  WHERE p.oid IS NULL OR md5(pg_get_functiondef(p.oid)) <> pre.definition_md5;
  IF v_changed_cnt <> 0 THEN
    RAISE EXCEPTION 'Rehearsal failed: % existing RPC fingerprints changed or disappeared', v_changed_cnt;
  END IF;

  SELECT count(*) INTO v_new_cnt
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN ('list_maintenance_issues_page_v2', 'list_managed_maintenance_issues_page_v2')
    AND p.prosecdef = true
    AND array_to_string(p.proconfig, ',') = 'search_path=""'
    AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
    AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
    AND has_function_privilege('service_role', p.oid, 'EXECUTE');
  IF v_new_cnt <> 2 THEN
    RAISE EXCEPTION 'Rehearsal failed: expected 2 hardened Phase 4C RPCs, found %', v_new_cnt;
  END IF;

  SELECT (idx.indisvalid AND idx.indisready) INTO v_idx_valid
  FROM pg_index idx
  JOIN pg_class c ON c.oid = idx.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'maintenance_issues_org_scope_created_id_idx';
  IF coalesce(v_idx_valid, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Rehearsal failed: maintenance_issues_org_scope_created_id_idx missing or invalid';
  END IF;
END;
$$;

SELECT item_type, item_name, status, detail FROM (
  SELECT
    'phase4c_rpc' AS item_type,
    p.proname AS item_name,
    'PASS' AS status,
    'md5=' || md5(pg_get_functiondef(p.oid)) || ', secdef=' || p.prosecdef || ', service_role_only=' || (NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE') AND has_function_privilege('service_role', p.oid, 'EXECUTE')) AS detail
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN ('list_maintenance_issues_page_v2', 'list_managed_maintenance_issues_page_v2')
  UNION ALL
  SELECT
    'phase4c_index',
    c.relname,
    CASE WHEN idx.indisvalid AND idx.indisready THEN 'PASS' ELSE 'FAIL' END,
    pg_get_indexdef(idx.indexrelid)
  FROM pg_index idx
  JOIN pg_class c ON c.oid = idx.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'maintenance_issues_org_scope_created_id_idx'
  UNION ALL
  SELECT
    'preserved_rpc',
    pre.function_name,
    CASE WHEN md5(pg_get_functiondef(p.oid)) = pre.definition_md5 THEN 'PASS' ELSE 'FAIL' END,
    'md5=' || md5(pg_get_functiondef(p.oid)) || ' (unchanged)'
  FROM pre_rehearsal_rpc_fingerprints pre
  JOIN pg_proc p ON p.proname = pre.function_name
    AND p.pronamespace = 'public'::regnamespace
    AND pg_get_function_identity_arguments(p.oid) = pre.identity_args
) consolidated
ORDER BY item_type, item_name;

ROLLBACK;
