-- =============================================================================
-- 3. Maintenance Pagination Production Rehearsal (Rolled Back — Zero Writes)
-- =============================================================================
-- Safe for Supabase Dashboard SQL Editor (no psql commands, no COMMIT).
-- Executes inside BEGIN ... ROLLBACK with short timeouts.
-- Aborts immediately if any verification assertion fails.
-- =============================================================================

BEGIN;
SET LOCAL statement_timeout = '15000';
SET LOCAL lock_timeout = '3000';

-- 1. Snapshot legacy RPC fingerprints and grants before applying candidate migration
CREATE TEMP TABLE _legacy_before ON COMMIT DROP AS
SELECT
  n.nspname,
  p.proname,
  pg_get_function_identity_arguments(p.oid) AS args,
  md5(pg_get_functiondef(p.oid)) AS def_md5,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'list_maintenance_issues_v2',
    'list_supervisor_maintenance_issues_v2',
    'list_managed_maintenance_issues_v2',
    'list_managed_maintenance_issues',
    'list_maintenance_issue_attachments'
  );

-- 2. Inlined Candidate Migration (exact verbatim contents of 20261214120000_maintenance_keyset_pagination_and_detail.sql)
-- Phase 4A: Additive keyset-paginated Maintenance issue RPCs, endpoint-scoped detail/attachment RPCs,
-- and supporting composite indexes. Preserves all legacy RPCs, triggers, and business semantics.

-- 1. Supporting composite indexes (justified by keyset ORDER BY created_at DESC, id DESC)
create index if not exists maintenance_issues_org_created_id_idx
  on public.maintenance_issues(organization_id, created_at desc, id desc);

create index if not exists maintenance_issues_org_branch_scope_created_id_idx
  on public.maintenance_issues(organization_id, branch_id, location_scope, created_at desc, id desc);

create index if not exists maintenance_issue_updates_issue_created_id_idx
  on public.maintenance_issue_updates(issue_id, created_at, id);

-- 2. Private helper to escape LIKE wildcards safely for search_filter
create or replace function private.escape_like_pattern(candidate text)
returns text
language sql
immutable
set search_path = ''
as $$
  select replace(replace(replace(candidate, '\', '\\'), '%', '\%'), '_', '\_');
$$;

revoke all on function private.escape_like_pattern(text)
  from public, anon, authenticated, service_role;

-- 3. Set-based paginated Maintenance Issues RPC (Maintenance role only, org-scoped)
create or replace function public.list_maintenance_issues_page(
  actor_user_id uuid,
  access_user_id uuid,
  target_organization_id uuid default null,
  branch_filter uuid default null,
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
  if (status_filter is not null and status_filter not in ('new', 'in_progress', 'waiting_parts', 'resolved', 'closed'))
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

  -- SARGable UTC calendar-date bounds (semantically equivalent to created_at::date in v2)
  if date_from_filter is not null then
    date_from_ts := (date_from_filter::timestamp at time zone 'UTC');
  end if;
  if date_to_filter is not null then
    date_to_ts := ((date_to_filter + 1)::timestamp at time zone 'UTC');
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
  base_filtered as (
    select
      issue.id,
      issue.organization_id,
      issue.branch_id,
      issue.location_scope,
      issue.title,
      issue.category,
      issue.priority,
      issue.status,
      issue.description,
      issue.location,
      issue.reported_by,
      issue.assigned_to,
      issue.responsible_person_name,
      issue.revision,
      issue.planned_repair_date,
      issue.created_at,
      issue.updated_at
    from public.maintenance_issues issue
    join authorized_orgs auth_org on auth_org.organization_id = issue.organization_id
    where (branch_filter is null or issue.branch_id = branch_filter)
      and (priority_filter is null or issue.priority = priority_filter)
      and (category_filter is null or issue.category = category_filter)
      and (date_from_ts is null or issue.created_at >= date_from_ts)
      and (date_to_ts is null or issue.created_at < date_to_ts)
      and (
        escaped_search is null
        or issue.title ilike escaped_search escape '\'
        or coalesce(issue.location, '') ilike escaped_search escape '\'
        or coalesce(issue.description, '') ilike escaped_search escape '\'
        or coalesce(issue.responsible_person_name, '') ilike escaped_search escape '\'
      )
  ),
  counters as (
    select
      count(*) filter (where bf.status = 'new')::integer as new_count,
      count(*) filter (where bf.status = 'in_progress')::integer as in_progress_count,
      count(*) filter (where bf.status = 'waiting_parts')::integer as waiting_parts_count,
      count(*) filter (where bf.status = 'resolved')::integer as resolved_count,
      count(*) filter (where bf.status = 'closed')::integer as closed_count,
      count(*) filter (where bf.status in ('new', 'in_progress', 'waiting_parts'))::integer as open_count,
      count(*) filter (where bf.status in ('resolved', 'closed'))::integer as completed_count,
      count(*)::integer as total_unfiltered_status_count,
      count(*) filter (where status_filter is null or bf.status = status_filter)::integer as filtered_total_count
    from base_filtered bf
    where should_include_counts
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
        'branch_name', case when pr.location_scope = 'office' then 'Office' else branch.name end,
        'location_scope', pr.location_scope,
        'title', pr.title,
        'category', pr.category,
        'priority', pr.priority,
        'status', pr.status,
        'description', pr.description,
        'location', pr.location,
        'reported_by', pr.reported_by,
        'reporter_name', reporter.full_name,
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
    left join public.branches branch on branch.id = pr.branch_id
    left join public.profiles reporter on reporter.id = pr.reported_by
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
        'all', c.total_unfiltered_status_count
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

revoke all on function public.list_maintenance_issues_page(
  uuid, uuid, uuid, uuid, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) from public, anon, authenticated;
grant execute on function public.list_maintenance_issues_page(
  uuid, uuid, uuid, uuid, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) to service_role;

-- 4. Set-based paginated Supervisor Maintenance Issues RPC (branch-scoped, excludes office)
create or replace function public.list_supervisor_maintenance_issues_page(
  actor_user_id uuid,
  target_branch_id uuid,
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
  authorized_org_id uuid;
  authorized_branch_id uuid;
  page_size integer := coalesce(requested_page_size, 25);
  should_include_counts boolean := coalesce(include_counts, true);
  cleaned_search text := nullif(btrim(search_filter), '');
  escaped_search text;
  date_from_ts timestamptz;
  date_to_ts timestamptz;
  result_payload jsonb;
begin
  if page_size < 1 or page_size > 100 then
    raise exception 'invalid maintenance issue page size' using errcode = '22023';
  end if;
  if (cursor_created_at is null) <> (cursor_id is null) then
    raise exception 'incomplete maintenance issue cursor' using errcode = '22023';
  end if;
  if (status_filter is not null and status_filter not in ('new', 'in_progress', 'waiting_parts', 'resolved', 'closed'))
    or (priority_filter is not null and priority_filter not in ('low', 'normal', 'high', 'urgent'))
    or (category_filter is not null and category_filter not in ('equipment', 'plumbing', 'electrical', 'refrigeration', 'building', 'other'))
    or (date_from_filter is not null and date_to_filter is not null and date_from_filter > date_to_filter) then
    raise exception 'invalid maintenance issue filter' using errcode = '22023';
  end if;

  select req.organization_id, req.branch_id
    into authorized_org_id, authorized_branch_id
  from private.require_supervisor_maintenance_branch(actor_user_id, target_branch_id) req;

  if authorized_branch_id is null then
    raise exception 'maintenance issue access denied' using errcode = '42501';
  end if;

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
      issue.location_scope,
      issue.title,
      issue.category,
      issue.priority,
      issue.status,
      issue.description,
      issue.location,
      issue.reported_by,
      issue.assigned_to,
      issue.responsible_person_name,
      issue.revision,
      issue.planned_repair_date,
      issue.created_at,
      issue.updated_at
    from public.maintenance_issues issue
    where issue.organization_id = authorized_org_id
      and issue.branch_id = authorized_branch_id
      and issue.location_scope = 'branch'
      and (priority_filter is null or issue.priority = priority_filter)
      and (category_filter is null or issue.category = category_filter)
      and (date_from_ts is null or issue.created_at >= date_from_ts)
      and (date_to_ts is null or issue.created_at < date_to_ts)
      and (
        escaped_search is null
        or issue.title ilike escaped_search escape '\'
        or coalesce(issue.location, '') ilike escaped_search escape '\'
        or coalesce(issue.description, '') ilike escaped_search escape '\'
        or coalesce(issue.responsible_person_name, '') ilike escaped_search escape '\'
      )
  ),
  counters as (
    select
      count(*) filter (where bf.status = 'new')::integer as new_count,
      count(*) filter (where bf.status = 'in_progress')::integer as in_progress_count,
      count(*) filter (where bf.status = 'waiting_parts')::integer as waiting_parts_count,
      count(*) filter (where bf.status = 'resolved')::integer as resolved_count,
      count(*) filter (where bf.status = 'closed')::integer as closed_count,
      count(*) filter (where bf.status in ('new', 'in_progress', 'waiting_parts'))::integer as open_count,
      count(*) filter (where bf.status in ('resolved', 'closed'))::integer as completed_count,
      count(*)::integer as total_unfiltered_status_count,
      count(*) filter (where status_filter is null or bf.status = status_filter)::integer as filtered_total_count
    from base_filtered bf
    where should_include_counts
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
        'branch_name', branch.name,
        'location_scope', pr.location_scope,
        'title', pr.title,
        'category', pr.category,
        'priority', pr.priority,
        'status', pr.status,
        'description', pr.description,
        'location', pr.location,
        'reported_by', pr.reported_by,
        'reporter_name', reporter.full_name,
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
    left join public.branches branch on branch.id = pr.branch_id
    left join public.profiles reporter on reporter.id = pr.reported_by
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
        'all', c.total_unfiltered_status_count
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

revoke all on function public.list_supervisor_maintenance_issues_page(
  uuid, uuid, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) from public, anon, authenticated;
grant execute on function public.list_supervisor_maintenance_issues_page(
  uuid, uuid, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) to service_role;

-- 5. Set-based paginated Manager Maintenance Issues RPC (Manager role only, org-scoped)
create or replace function public.list_managed_maintenance_issues_page(
  actor_user_id uuid,
  target_organization_id uuid,
  branch_filter uuid default null,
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
    ))
    or (status_filter is not null and status_filter not in ('new', 'in_progress', 'waiting_parts', 'resolved', 'closed'))
    or (priority_filter is not null and priority_filter not in ('low', 'normal', 'high', 'urgent'))
    or (category_filter is not null and category_filter not in ('equipment', 'plumbing', 'electrical', 'refrigeration', 'building', 'other'))
    or (date_from_filter is not null and date_to_filter is not null and date_from_filter > date_to_filter) then
    raise exception 'managed maintenance issue access denied' using errcode = '42501';
  end if;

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
      issue.location_scope,
      issue.title,
      issue.category,
      issue.priority,
      issue.status,
      issue.description,
      issue.location,
      issue.reported_by,
      issue.responsible_person_name,
      issue.revision,
      issue.planned_repair_date,
      issue.created_at,
      issue.updated_at
    from public.maintenance_issues issue
    where issue.organization_id = target_organization_id
      and (branch_filter is null or issue.branch_id = branch_filter)
      and (priority_filter is null or issue.priority = priority_filter)
      and (category_filter is null or issue.category = category_filter)
      and (date_from_ts is null or issue.created_at >= date_from_ts)
      and (date_to_ts is null or issue.created_at < date_to_ts)
      and (
        escaped_search is null
        or issue.title ilike escaped_search escape '\'
        or coalesce(issue.location, '') ilike escaped_search escape '\'
        or coalesce(issue.description, '') ilike escaped_search escape '\'
        or coalesce(issue.responsible_person_name, '') ilike escaped_search escape '\'
      )
  ),
  counters as (
    select
      count(*) filter (where bf.status = 'new')::integer as new_count,
      count(*) filter (where bf.status = 'in_progress')::integer as in_progress_count,
      count(*) filter (where bf.status = 'waiting_parts')::integer as waiting_parts_count,
      count(*) filter (where bf.status = 'resolved')::integer as resolved_count,
      count(*) filter (where bf.status = 'closed')::integer as closed_count,
      count(*) filter (where bf.status in ('new', 'in_progress', 'waiting_parts'))::integer as open_count,
      count(*) filter (where bf.status in ('resolved', 'closed'))::integer as completed_count,
      count(*)::integer as total_unfiltered_status_count,
      count(*) filter (where status_filter is null or bf.status = status_filter)::integer as filtered_total_count
    from base_filtered bf
    where should_include_counts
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
        'branch_name', case when pr.location_scope = 'office' then 'Office' else branch.name end,
        'location_scope', pr.location_scope,
        'title', pr.title,
        'category', pr.category,
        'priority', pr.priority,
        'status', pr.status,
        'description', pr.description,
        'location', pr.location,
        'reported_by', pr.reported_by,
        'reporter_name', reporter.full_name,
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
    left join public.branches branch on branch.id = pr.branch_id
    left join public.profiles reporter on reporter.id = pr.reported_by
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
        'all', c.total_unfiltered_status_count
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

revoke all on function public.list_managed_maintenance_issues_page(
  uuid, uuid, uuid, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) from public, anon, authenticated;
grant execute on function public.list_managed_maintenance_issues_page(
  uuid, uuid, uuid, text, text, text, text, date, date, timestamptz, uuid, integer, boolean
) to service_role;

-- 6. Endpoint-scoped Detail RPCs (zero cross-role permission inheritance)
create or replace function public.get_maintenance_issue_detail(
  actor_user_id uuid,
  access_user_id uuid,
  target_issue_id uuid,
  target_organization_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  issue_row public.maintenance_issues%rowtype;
  detail_json jsonb;
begin
  if (actor_user_id is null) = (access_user_id is null) then
    raise exception 'maintenance issue access denied' using errcode = '42501';
  end if;
  if target_issue_id is null then
    raise exception 'invalid maintenance issue id' using errcode = '22023';
  end if;

  select * into issue_row
  from public.maintenance_issues issue
  where issue.id = target_issue_id;

  if not found
    or (target_organization_id is not null and issue_row.organization_id <> target_organization_id)
    or not private.actor_can_maintain_organization(actor_user_id, access_user_id, issue_row.organization_id) then
    raise exception 'maintenance issue access denied' using errcode = '42501';
  end if;

  select
    private.maintenance_issue_json(issue_row)
    || jsonb_build_object(
      'location_scope', issue_row.location_scope,
      'attachments', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', att.id,
            'maintenance_issue_id', att.maintenance_issue_id,
            'attachment_type', att.attachment_type,
            'storage_path', att.storage_path,
            'original_filename', att.original_filename,
            'mime_type', att.mime_type,
            'size_bytes', att.size_bytes,
            'attachment_position', att.attachment_position,
            'created_at', att.created_at
          ) order by att.attachment_type, att.attachment_position, att.created_at
        )
        from public.maintenance_issue_attachments att
        where att.maintenance_issue_id = issue_row.id
      ), '[]'::jsonb)
    )
    into detail_json;

  return detail_json;
end;
$$;

revoke all on function public.get_maintenance_issue_detail(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.get_maintenance_issue_detail(uuid, uuid, uuid, uuid)
  to service_role;

create or replace function public.get_supervisor_maintenance_issue_detail(
  actor_user_id uuid,
  target_branch_id uuid,
  target_issue_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  authorized record;
  issue_row public.maintenance_issues%rowtype;
  detail_json jsonb;
begin
  if target_issue_id is null then
    raise exception 'invalid maintenance issue id' using errcode = '22023';
  end if;

  select * into authorized
  from private.require_supervisor_maintenance_branch(actor_user_id, target_branch_id);
  if authorized.branch_id is null then
    raise exception 'maintenance issue access denied' using errcode = '42501';
  end if;

  select * into issue_row
  from public.maintenance_issues issue
  where issue.id = target_issue_id
    and issue.organization_id = authorized.organization_id
    and issue.branch_id = authorized.branch_id
    and issue.location_scope = 'branch';

  if not found then
    raise exception 'maintenance issue access denied' using errcode = '42501';
  end if;

  select
    private.maintenance_issue_json(issue_row)
    || jsonb_build_object(
      'location_scope', issue_row.location_scope,
      'attachments', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', att.id,
            'maintenance_issue_id', att.maintenance_issue_id,
            'attachment_type', att.attachment_type,
            'storage_path', att.storage_path,
            'original_filename', att.original_filename,
            'mime_type', att.mime_type,
            'size_bytes', att.size_bytes,
            'attachment_position', att.attachment_position,
            'created_at', att.created_at
          ) order by att.attachment_type, att.attachment_position, att.created_at
        )
        from public.maintenance_issue_attachments att
        where att.maintenance_issue_id = issue_row.id
      ), '[]'::jsonb)
    )
    into detail_json;

  return detail_json;
end;
$$;

revoke all on function public.get_supervisor_maintenance_issue_detail(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.get_supervisor_maintenance_issue_detail(uuid, uuid, uuid)
  to service_role;

create or replace function public.get_managed_maintenance_issue_detail(
  actor_user_id uuid,
  target_organization_id uuid,
  target_issue_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  issue_row public.maintenance_issues%rowtype;
  detail_json jsonb;
begin
  if target_issue_id is null then
    raise exception 'invalid maintenance issue id' using errcode = '22023';
  end if;

  if not private.actor_manages_active_organization(actor_user_id, target_organization_id) then
    raise exception 'managed maintenance issue access denied' using errcode = '42501';
  end if;

  select * into issue_row
  from public.maintenance_issues issue
  where issue.id = target_issue_id
    and issue.organization_id = target_organization_id;

  if not found then
    raise exception 'managed maintenance issue access denied' using errcode = '42501';
  end if;

  select
    private.maintenance_issue_json(issue_row)
    || jsonb_build_object(
      'location_scope', issue_row.location_scope,
      'attachments', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', att.id,
            'maintenance_issue_id', att.maintenance_issue_id,
            'attachment_type', att.attachment_type,
            'storage_path', att.storage_path,
            'original_filename', att.original_filename,
            'mime_type', att.mime_type,
            'size_bytes', att.size_bytes,
            'attachment_position', att.attachment_position,
            'created_at', att.created_at
          ) order by att.attachment_type, att.attachment_position, att.created_at
        )
        from public.maintenance_issue_attachments att
        where att.maintenance_issue_id = issue_row.id
      ), '[]'::jsonb)
    )
    into detail_json;

  return detail_json;
end;
$$;

revoke all on function public.get_managed_maintenance_issue_detail(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.get_managed_maintenance_issue_detail(uuid, uuid, uuid)
  to service_role;

-- 7. Endpoint-scoped Attachment Read RPCs (on-demand photo signing / URL renewal)
create or replace function public.get_maintenance_issue_attachment_for_read(
  actor_user_id uuid,
  access_user_id uuid,
  target_issue_id uuid,
  target_attachment_id uuid,
  target_organization_id uuid default null
)
returns table(
  id uuid,
  maintenance_issue_id uuid,
  attachment_type text,
  storage_bucket text,
  storage_path text,
  original_filename text,
  mime_type text,
  size_bytes bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  issue_row public.maintenance_issues%rowtype;
begin
  if (actor_user_id is null) = (access_user_id is null) then
    raise exception 'maintenance issue attachment access denied' using errcode = '42501';
  end if;
  if target_issue_id is null or target_attachment_id is null then
    raise exception 'invalid maintenance issue attachment lookup' using errcode = '22023';
  end if;

  select * into issue_row
  from public.maintenance_issues issue
  where issue.id = target_issue_id;

  if not found
    or (target_organization_id is not null and issue_row.organization_id <> target_organization_id)
    or not private.actor_can_maintain_organization(actor_user_id, access_user_id, issue_row.organization_id) then
    raise exception 'maintenance issue attachment access denied' using errcode = '42501';
  end if;

  return query
  select
    att.id,
    att.maintenance_issue_id,
    att.attachment_type,
    'maintenance-issue-photos'::text as storage_bucket,
    att.storage_path,
    att.original_filename,
    att.mime_type,
    att.size_bytes
  from public.maintenance_issue_attachments att
  where att.id = target_attachment_id
    and att.maintenance_issue_id = issue_row.id;
end;
$$;

revoke all on function public.get_maintenance_issue_attachment_for_read(uuid, uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.get_maintenance_issue_attachment_for_read(uuid, uuid, uuid, uuid, uuid)
  to service_role;

create or replace function public.get_supervisor_maintenance_issue_attachment_for_read(
  actor_user_id uuid,
  target_branch_id uuid,
  target_issue_id uuid,
  target_attachment_id uuid
)
returns table(
  id uuid,
  maintenance_issue_id uuid,
  attachment_type text,
  storage_bucket text,
  storage_path text,
  original_filename text,
  mime_type text,
  size_bytes bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  authorized record;
  issue_row public.maintenance_issues%rowtype;
begin
  if target_issue_id is null or target_attachment_id is null then
    raise exception 'invalid maintenance issue attachment lookup' using errcode = '22023';
  end if;

  select * into authorized
  from private.require_supervisor_maintenance_branch(actor_user_id, target_branch_id);
  if authorized.branch_id is null then
    raise exception 'maintenance issue attachment access denied' using errcode = '42501';
  end if;

  select * into issue_row
  from public.maintenance_issues issue
  where issue.id = target_issue_id
    and issue.organization_id = authorized.organization_id
    and issue.branch_id = authorized.branch_id
    and issue.location_scope = 'branch';

  if not found then
    raise exception 'maintenance issue attachment access denied' using errcode = '42501';
  end if;

  return query
  select
    att.id,
    att.maintenance_issue_id,
    att.attachment_type,
    'maintenance-issue-photos'::text as storage_bucket,
    att.storage_path,
    att.original_filename,
    att.mime_type,
    att.size_bytes
  from public.maintenance_issue_attachments att
  where att.id = target_attachment_id
    and att.maintenance_issue_id = issue_row.id;
end;
$$;

revoke all on function public.get_supervisor_maintenance_issue_attachment_for_read(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.get_supervisor_maintenance_issue_attachment_for_read(uuid, uuid, uuid, uuid)
  to service_role;

create or replace function public.get_managed_maintenance_issue_attachment_for_read(
  actor_user_id uuid,
  target_organization_id uuid,
  target_issue_id uuid,
  target_attachment_id uuid
)
returns table(
  id uuid,
  maintenance_issue_id uuid,
  attachment_type text,
  storage_bucket text,
  storage_path text,
  original_filename text,
  mime_type text,
  size_bytes bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  issue_row public.maintenance_issues%rowtype;
begin
  if target_issue_id is null or target_attachment_id is null then
    raise exception 'invalid maintenance issue attachment lookup' using errcode = '22023';
  end if;

  if not private.actor_manages_active_organization(actor_user_id, target_organization_id) then
    raise exception 'managed maintenance issue attachment access denied' using errcode = '42501';
  end if;

  select * into issue_row
  from public.maintenance_issues issue
  where issue.id = target_issue_id
    and issue.organization_id = target_organization_id;

  if not found then
    raise exception 'managed maintenance issue attachment access denied' using errcode = '42501';
  end if;

  return query
  select
    att.id,
    att.maintenance_issue_id,
    att.attachment_type,
    'maintenance-issue-photos'::text as storage_bucket,
    att.storage_path,
    att.original_filename,
    att.mime_type,
    att.size_bytes
  from public.maintenance_issue_attachments att
  where att.id = target_attachment_id
    and att.maintenance_issue_id = issue_row.id;
end;
$$;

revoke all on function public.get_managed_maintenance_issue_attachment_for_read(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.get_managed_maintenance_issue_attachment_for_read(uuid, uuid, uuid, uuid)
  to service_role;


-- 3. Assert all verification invariants (aborts transaction on any failure)
DO $$
DECLARE
  v_idx_count integer;
  v_rpc_count integer;
  v_legacy_drift integer;
BEGIN
  SELECT count(*) INTO v_idx_count
  FROM pg_index idx
  JOIN pg_class c ON c.oid = idx.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN (
      'maintenance_issues_org_created_id_idx',
      'maintenance_issues_org_branch_scope_created_id_idx',
      'maintenance_issue_updates_issue_created_id_idx'
    )
    AND idx.indisvalid
    AND idx.indisready;

  IF v_idx_count <> 3 THEN
    RAISE EXCEPTION 'Rehearsal failed: expected 3 valid ready indexes, found %', v_idx_count;
  END IF;

  SELECT count(*) INTO v_rpc_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'list_maintenance_issues_page',
      'list_supervisor_maintenance_issues_page',
      'list_managed_maintenance_issues_page',
      'get_maintenance_issue_detail',
      'get_supervisor_maintenance_issue_detail',
      'get_managed_maintenance_issue_detail',
      'get_maintenance_issue_attachment_for_read',
      'get_supervisor_maintenance_issue_attachment_for_read',
      'get_managed_maintenance_issue_attachment_for_read'
    )
    AND p.prosecdef = true
    AND array_to_string(p.proconfig, ',') = 'search_path=""'
    AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
    AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
    AND has_function_privilege('service_role', p.oid, 'EXECUTE');

  IF v_rpc_count <> 9 THEN
    RAISE EXCEPTION 'Rehearsal failed: expected 9 hardened public RPCs, found %', v_rpc_count;
  END IF;

  SELECT count(*) INTO v_legacy_drift
  FROM _legacy_before b
  JOIN pg_namespace n ON n.nspname = b.nspname
  JOIN pg_proc p ON p.pronamespace = n.oid
    AND p.proname = b.proname
    AND pg_get_function_identity_arguments(p.oid) = b.args
  WHERE b.def_md5 <> md5(pg_get_functiondef(p.oid))
     OR b.anon_exec <> has_function_privilege('anon', p.oid, 'EXECUTE')
     OR b.auth_exec <> has_function_privilege('authenticated', p.oid, 'EXECUTE')
     OR b.service_role_exec <> has_function_privilege('service_role', p.oid, 'EXECUTE');

  IF v_legacy_drift <> 0 THEN
    RAISE EXCEPTION 'Rehearsal failed: % legacy RPC(s) changed!', v_legacy_drift;
  END IF;
END $$;

-- 4. Inspect verification summary before ROLLBACK
SELECT
  p.proname AS new_rpc,
  p.prosecdef AS security_definer,
  CASE p.provolatile WHEN 'i' THEN 'IMMUTABLE' WHEN 's' THEN 'STABLE' ELSE 'VOLATILE' END AS volatility,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'list_maintenance_issues_page',
    'list_supervisor_maintenance_issues_page',
    'list_managed_maintenance_issues_page',
    'get_maintenance_issue_detail',
    'get_supervisor_maintenance_issue_detail',
    'get_managed_maintenance_issue_detail',
    'get_maintenance_issue_attachment_for_read',
    'get_supervisor_maintenance_issue_attachment_for_read',
    'get_managed_maintenance_issue_attachment_for_read'
  )
ORDER BY p.proname;

ROLLBACK;
