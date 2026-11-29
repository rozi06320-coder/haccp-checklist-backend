-- Employee Left Company Date (Phase 2: Database)
-- Additive schema + versioned non-overloaded RPCs preserving all legacy records,
-- active/inactive employment_status, 04:00 cutoff, Day Off, and Custom Cold Storage.

begin;

alter table public.operational_staff
  add column if not exists left_company_date date;

alter table public.operational_staff_removal_audits
  add column if not exists left_company_date date;

create or replace function private.resolve_operational_staff_leaving_date(
  p_staff public.operational_staff,
  p_assignment public.operational_staff_assignments,
  p_branch_timezone text,
  p_requested_date date default null
)
returns date
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_current_business_date date := private.phase4a_business_date(p_branch_timezone);
  v_leaving_date date := coalesce(p_requested_date, v_current_business_date);
begin
  if v_leaving_date > v_current_business_date then
    raise exception 'left company date cannot be in the future' using errcode = '22023';
  end if;

  if v_leaving_date < p_assignment.valid_from then
    raise exception 'left company date precedes assignment start' using errcode = '22023';
  end if;

  return v_leaving_date;
end;
$$;
revoke all on function private.resolve_operational_staff_leaving_date(
  public.operational_staff,
  public.operational_staff_assignments,
  text,
  date
) from public, anon, authenticated, service_role;

create or replace function public.leave_operational_staff_company_v2(
  actor_user_id uuid,
  target_branch_id uuid,
  target_staff_id uuid,
  expected_assignment_id uuid,
  effective_leaving_date date default null
)
returns table(staff_id uuid, assignment_id uuid, employment_status text, left_company_date date)
language plpgsql
security definer
set search_path = ''
as $$
declare
  staff_row public.operational_staff%rowtype;
  assignment_row public.operational_staff_assignments%rowtype;
  branch_tz text;
  resolved_leaving_date date;
begin
  select * into strict staff_row
  from public.operational_staff staff
  where staff.id = target_staff_id
    and staff.branch_id = target_branch_id
  for update;

  select * into strict assignment_row
  from public.operational_staff_assignments assignment
  where assignment.operational_staff_id = target_staff_id
    and assignment.active
  for update;

  if assignment_row.id <> expected_assignment_id then
    raise exception 'staff assignment changed' using errcode = '40001';
  end if;

  if staff_row.employment_status <> 'active'
    or not private.actor_can_write_operational_team(actor_user_id, target_branch_id, assignment_row.operational_team_id)
  then
    raise exception 'staff leave denied' using errcode = '42501';
  end if;

  select branch.timezone into strict branch_tz
  from public.branches branch
  where branch.id = target_branch_id
    and branch.active;

  resolved_leaving_date := private.resolve_operational_staff_leaving_date(
    staff_row,
    assignment_row,
    branch_tz,
    effective_leaving_date
  );

  update public.operational_staff_assignments assignment
  set active = false,
      valid_to = resolved_leaving_date,
      closed_at = now(),
      closed_by_user_id = actor_user_id,
      closure_reason = 'left_company'
  where assignment.id = assignment_row.id;

  update public.operational_staff staff
  set employment_status = 'inactive',
      deactivated_at = now(),
      deactivated_by = actor_user_id,
      left_company_date = resolved_leaving_date
  where staff.id = target_staff_id;

  insert into public.account_management_audit_logs(organization_id, actor_user_id, branch_id, action, details)
  values(
    staff_row.organization_id,
    actor_user_id,
    target_branch_id,
    'operational_staff_deactivated',
    pg_catalog.jsonb_build_object(
      'team_id', assignment_row.operational_team_id,
      'operational_staff_id', target_staff_id,
      'assignment_id', assignment_row.id,
      'previous_status', 'active',
      'new_status', 'inactive',
      'operational_roles', assignment_row.operational_roles
    )
  );

  return query select target_staff_id, assignment_row.id, 'inactive'::text, resolved_leaving_date;
exception
  when no_data_found or too_many_rows then
    raise exception 'staff leave denied' using errcode = '42501';
end;
$$;
revoke all on function public.leave_operational_staff_company_v2(uuid, uuid, uuid, uuid, date) from public, anon, authenticated;
grant execute on function public.leave_operational_staff_company_v2(uuid, uuid, uuid, uuid, date) to service_role;

create or replace function public.remove_operational_team_staff_v2(
  actor_user_id uuid,
  target_branch_id uuid,
  target_staff_id uuid,
  expected_assignment_id uuid,
  removal_reason text,
  removal_note text default null,
  effective_leaving_date date default null
)
returns table(staff_id uuid, assignment_id uuid, employment_status text, reason_code text, left_company_date date)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  staff_row public.operational_staff%rowtype;
  assignment_row public.operational_staff_assignments%rowtype;
  branch_tz text;
  current_business_date date;
  resolved_leaving_date date;
  clean_note text := nullif(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(removal_note, ''), '[[:space:]]+', ' ', 'g')), '');
  closure text;
  existing_reason text;
  existing_leaving_date date;
begin
  if removal_reason not in ('duplicate', 'added_by_mistake', 'wrong_employee_data', 'left_company', 'other')
    or (removal_reason = 'other' and clean_note is null)
    or length(coalesce(clean_note, '')) > 1000
    or (effective_leaving_date is not null and removal_reason <> 'left_company')
  then
    raise exception 'invalid staff removal reason' using errcode = '22023';
  end if;

  select * into strict staff_row
  from public.operational_staff staff
  where staff.id = target_staff_id
    and staff.branch_id = target_branch_id
  for update;

  select * into strict assignment_row
  from public.operational_staff_assignments assignment
  where assignment.id = expected_assignment_id
    and assignment.operational_staff_id = target_staff_id
    and assignment.branch_id = target_branch_id
    and assignment.organization_id = staff_row.organization_id
  for update;

  if not private.actor_can_write_operational_team(actor_user_id, target_branch_id, assignment_row.operational_team_id) then
    raise exception 'staff removal denied' using errcode = '42501';
  end if;

  if staff_row.employment_status = 'inactive' or not assignment_row.active then
    select audit.reason_code, audit.left_company_date
    into existing_reason, existing_leaving_date
    from public.operational_staff_removal_audits audit
    where audit.assignment_id = assignment_row.id
    order by audit.created_at desc
    limit 1;
    if existing_reason is null then
      raise exception 'staff removal conflicts with current state' using errcode = '40001';
    end if;
    return query select target_staff_id, assignment_row.id, 'inactive'::text, existing_reason, coalesce(existing_leaving_date, staff_row.left_company_date);
    return;
  end if;

  select branch.timezone into strict branch_tz
  from public.branches branch
  where branch.id = target_branch_id
    and branch.active;

  current_business_date := private.phase4a_business_date(branch_tz);
  if removal_reason = 'left_company' then
    resolved_leaving_date := private.resolve_operational_staff_leaving_date(
      staff_row,
      assignment_row,
      branch_tz,
      effective_leaving_date
    );
    closure := 'left_company';
  else
    resolved_leaving_date := null;
    closure := 'employee_removed';
  end if;

  update public.operational_staff_assignments assignment
  set active = false,
      valid_to = coalesce(resolved_leaving_date, current_business_date),
      closed_at = now(),
      closed_by_user_id = actor_user_id,
      closure_reason = closure
  where assignment.id = assignment_row.id;

  update public.operational_staff staff
  set employment_status = 'inactive',
      deactivated_at = now(),
      deactivated_by = actor_user_id,
      left_company_date = case when removal_reason = 'left_company' then resolved_leaving_date else staff.left_company_date end
  where staff.id = target_staff_id;

  insert into public.operational_staff_removal_audits(
    organization_id, branch_id, operational_team_id, assignment_id, operational_staff_id,
    reason_code, reason_note, actor_user_id, left_company_date
  ) values (
    staff_row.organization_id, target_branch_id, assignment_row.operational_team_id, assignment_row.id,
    target_staff_id, removal_reason, clean_note, actor_user_id, resolved_leaving_date
  ) on conflict (assignment_id) do nothing;

  insert into public.account_management_audit_logs(organization_id, actor_user_id, branch_id, action, details)
  values(
    staff_row.organization_id,
    actor_user_id,
    target_branch_id,
    'operational_staff_deactivated',
    pg_catalog.jsonb_build_object(
      'team_id', assignment_row.operational_team_id,
      'operational_staff_id', target_staff_id,
      'assignment_id', assignment_row.id,
      'previous_status', 'active',
      'new_status', 'inactive',
      'operational_roles', assignment_row.operational_roles
    )
  );

  return query select target_staff_id, assignment_row.id, 'inactive'::text, removal_reason, resolved_leaving_date;
exception
  when no_data_found or too_many_rows then
    raise exception 'staff removal denied' using errcode = '42501';
end;
$$;
revoke all on function public.remove_operational_team_staff_v2(uuid, uuid, uuid, uuid, text, text, date) from public, anon, authenticated;
grant execute on function public.remove_operational_team_staff_v2(uuid, uuid, uuid, uuid, text, text, date) to service_role;

-- Forward-only migration: Update public.list_managed_people_directory to include
-- active Training Supervisors from authoritative training_memberships and
-- training_membership_branches, returning explicit supervisor_role metadata while
-- preserving the existing Manager directory contract, scope, and Staff records.

create or replace function public.list_managed_people_directory(
  actor_user_id uuid,
  target_organization_id uuid,
  branch_filter uuid default null,
  requested_month date default null,
  search_term text default null,
  code_filter text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result jsonb;
  normalized_search text := nullif(pg_catalog.btrim(search_term), '');
  normalized_code_filter text := nullif(pg_catalog.btrim(code_filter), '');
  people_limit constant integer := 1000;
begin
  if requested_month is null
    or requested_month <> pg_catalog.date_trunc('month', requested_month)::date
    or pg_catalog.length(coalesce(search_term, '')) > 120
    or pg_catalog.length(coalesce(code_filter, '')) > 64
    or not private.actor_manages_active_organization(actor_user_id, target_organization_id)
    or (
      branch_filter is not null
      and not exists (
        select 1
        from public.branches branch
        where branch.id = branch_filter
          and branch.organization_id = target_organization_id
      )
    )
  then
    raise exception 'people directory access denied' using errcode = '42501';
  end if;

  with supervisor_organization_joins as materialized (
    select
      joined.user_id as person_id,
      pg_catalog.min(joined.created_at) as joined_at
    from (
      select membership.user_id, membership.created_at
      from public.branch_memberships membership
      join public.branches branch on branch.id = membership.branch_id
      where branch.organization_id = target_organization_id
      union all
      select tm.user_id, tm.created_at
      from public.training_memberships tm
      where tm.organization_id = target_organization_id
    ) joined
    group by joined.user_id
  ),
  standard_supervisors as materialized (
    select
      profile.id as person_id,
      'supervisor'::text as supervisor_role,
      coalesce(profile.full_name, auth_user.email::text) as display_name,
      profile.full_name_ar as display_name_ar,
      profile.person_code,
      profile.phone_number,
      auth_user.email::text as email,
      profile.country_code,
      profile.iqama_number,
      profile.iqama_expiry_date,
      organization_join.joined_at,
      organization_join.joined_at + interval '1 month' as new_until,
      case
        when profile.disabled_at is not null then 'disabled'
        when profile.must_change_password then 'password_change_required'
        else 'active'
      end as person_status,
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', branch.id,
          'name', branch.name,
          'name_ar', branch.name_ar,
          'code', branch.code
        )
        order by pg_catalog.lower(branch.name), branch.id
      ) as branches
    from public.branch_memberships membership
    join public.branches branch
      on branch.id = membership.branch_id
      and branch.organization_id = target_organization_id
      and branch.active
    join public.organizations organization
      on organization.id = branch.organization_id
      and organization.active
    join public.profiles profile on profile.id = membership.user_id
    join auth.users auth_user on auth_user.id = profile.id
    join supervisor_organization_joins organization_join on organization_join.person_id = profile.id
    where membership.role = 'branch_manager'
      and membership.active
      and (
        normalized_search is null
        or pg_catalog.strpos(pg_catalog.lower(coalesce(profile.full_name, '')), pg_catalog.lower(normalized_search)) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(profile.full_name_ar, '')), pg_catalog.lower(normalized_search)) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(profile.person_code, '')), pg_catalog.lower(normalized_search)) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(auth_user.email::text, '')), pg_catalog.lower(normalized_search)) > 0
      )
      and (
        normalized_code_filter is null
        or pg_catalog.strpos(pg_catalog.lower(coalesce(profile.person_code, '')), pg_catalog.lower(normalized_code_filter)) > 0
      )
    group by profile.id, auth_user.email, organization_join.joined_at
    having branch_filter is null or pg_catalog.bool_or(branch.id = branch_filter)
  ),
  training_supervisors as materialized (
    select
      profile.id as person_id,
      'training_supervisor'::text as supervisor_role,
      coalesce(profile.full_name, auth_user.email::text) as display_name,
      profile.full_name_ar as display_name_ar,
      profile.person_code,
      profile.phone_number,
      auth_user.email::text as email,
      profile.country_code,
      profile.iqama_number,
      profile.iqama_expiry_date,
      organization_join.joined_at,
      organization_join.joined_at + interval '1 month' as new_until,
      case
        when profile.disabled_at is not null then 'disabled'
        when profile.must_change_password then 'password_change_required'
        else 'active'
      end as person_status,
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', branch.id,
          'name', branch.name,
          'name_ar', branch.name_ar,
          'code', branch.code
        )
        order by pg_catalog.lower(branch.name), branch.id
      ) as branches
    from public.training_memberships tm
    join public.training_membership_branches tmb
      on tmb.organization_id = tm.organization_id
      and tmb.user_id = tm.user_id
    join public.branches branch
      on branch.id = tmb.branch_id
      and branch.organization_id = target_organization_id
      and branch.active
    join public.organizations organization
      on organization.id = branch.organization_id
      and organization.active
    join public.profiles profile on profile.id = tm.user_id
    join auth.users auth_user on auth_user.id = profile.id
    join supervisor_organization_joins organization_join on organization_join.person_id = profile.id
    where tm.organization_id = target_organization_id
      and tm.active
      and tm.training_role = 'training_supervisor'
      and (
        normalized_search is null
        or pg_catalog.strpos(pg_catalog.lower(coalesce(profile.full_name, '')), pg_catalog.lower(normalized_search)) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(profile.full_name_ar, '')), pg_catalog.lower(normalized_search)) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(profile.person_code, '')), pg_catalog.lower(normalized_search)) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(auth_user.email::text, '')), pg_catalog.lower(normalized_search)) > 0
      )
      and (
        normalized_code_filter is null
        or pg_catalog.strpos(pg_catalog.lower(coalesce(profile.person_code, '')), pg_catalog.lower(normalized_code_filter)) > 0
      )
    group by profile.id, auth_user.email, organization_join.joined_at
    having branch_filter is null or pg_catalog.bool_or(branch.id = branch_filter)
  ),
  supervisor_people as materialized (
    select distinct on (person_id)
      person_id,
      supervisor_role,
      display_name,
      display_name_ar,
      person_code,
      phone_number,
      email,
      country_code,
      iqama_number,
      iqama_expiry_date,
      joined_at,
      new_until,
      person_status,
      branches
    from (
      select * from standard_supervisors
      union all
      select * from training_supervisors
    ) combined_supervisors
    order by person_id, (supervisor_role = 'supervisor') desc
  ),
  people_rows as materialized (
    select
      'staff'::text as person_type,
      staff.id as person_id,
      staff.normalized_name as sort_name,
      pg_catalog.jsonb_build_object(
        'person_type', 'staff',
        'person_id', staff.id,
        'display_name', staff.display_name,
        'display_name_ar', null,
        'person_code', staff.staff_code,
        'phone_number', staff.phone_number,
        'email', staff.email,
        'country_code', staff.country_code,
        'iqama_number', staff.iqama_number,
        'iqama_expiry_date', staff.iqama_expiry_date,
        'branches', pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
          'id', branch.id,
          'name', branch.name,
          'name_ar', branch.name_ar,
          'code', branch.code
        )),
        'status', case
          when staff.employment_status = 'inactive'
            and latest_closed_assignment.closure_reason = 'promoted_to_supervisor'
            then 'promoted_to_supervisor'
          when staff.employment_status = 'inactive'
            then 'left_company'
          when duty.duty_status = 'on_vacation'
            then 'on_vacation'
          else 'active'
        end,
        'joined_at', staff.created_at,
        'new_until', staff.created_at + interval '1 month',
        'is_new', staff.created_at <= pg_catalog.now() and pg_catalog.now() < staff.created_at + interval '1 month',
        'staff_id', staff.id,
        'employment_status', staff.employment_status,
        'left_company_date', staff.left_company_date,
        'company_name', staff.company_name,
        'supervisor_name', supervisor_profile.full_name,
        'supervisor_name_ar', supervisor_profile.full_name_ar,
        'assignment_id', assignment.id,
        'operational_team_id', operational_team.id,
        'operational_team_name', operational_team.name,
        'operational_roles', assignment.operational_roles,
        'duty_status', case
          when staff.employment_status = 'active' and assignment.id is not null
            then coalesce(duty.duty_status, 'on_duty')
          else null
        end,
        'supervisor_training_status', case
          when exists (
            select 1
            from public.operational_staff_supervisor_training training
            where training.operational_staff_id = staff.id
              and training.status = 'training'
          ) then 'training'
          else null
        end
      ) as person
    from public.operational_staff staff
    join public.branches branch on branch.id = staff.branch_id
    left join public.operational_staff_assignments assignment
      on assignment.operational_staff_id = staff.id
      and assignment.active
    left join lateral (
      select a.closure_reason
      from public.operational_staff_assignments a
      where a.operational_staff_id = staff.id
        and not a.active
      order by a.closed_at desc nulls last, a.valid_to desc nulls last, a.id desc
      limit 1
    ) latest_closed_assignment on staff.employment_status = 'inactive'
    left join public.branch_operational_teams operational_team
      on operational_team.id = assignment.operational_team_id
    left join public.branch_supervisor_teams supervisor_team
      on supervisor_team.id = assignment.supervisor_team_id
    left join public.profiles supervisor_profile
      on supervisor_profile.id = supervisor_team.supervisor_user_id
    left join public.operational_staff_duty_statuses duty
      on duty.assignment_id = assignment.id
      and duty.duty_date = private.phase4a_business_date(branch.timezone)
    where staff.organization_id = target_organization_id
      and (branch_filter is null or staff.branch_id = branch_filter)
      and (
        normalized_search is null
        or pg_catalog.strpos(pg_catalog.lower(coalesce(staff.display_name, '')), pg_catalog.lower(normalized_search)) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(staff.staff_code, '')), pg_catalog.lower(normalized_search)) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(staff.email, '')), pg_catalog.lower(normalized_search)) > 0
      )
      and (
        normalized_code_filter is null
        or pg_catalog.strpos(pg_catalog.lower(coalesce(staff.staff_code, '')), pg_catalog.lower(normalized_code_filter)) > 0
      )
      and (
        staff.employment_status = 'active'
        or not exists (
          select 1
          from public.operational_staff_removal_audits removal
          where removal.organization_id = target_organization_id
            and removal.operational_staff_id = staff.id
            and removal.reason_code in ('duplicate', 'added_by_mistake', 'wrong_employee_data', 'other')
        )
      )
      and not (
        staff.employment_status = 'inactive'
        and exists (
          select 1
          from public.operational_staff_supervisor_training promotion
          join supervisor_people promoted_supervisor
            on promoted_supervisor.person_id = promotion.promoted_supervisor_user_id
          where promotion.operational_staff_id = staff.id
            and promotion.organization_id = target_organization_id
            and promotion.status = 'promoted'
        )
      )

    union all

    select
      'supervisor'::text,
      supervisor.person_id,
      pg_catalog.lower(supervisor.display_name),
      pg_catalog.jsonb_build_object(
        'person_type', 'supervisor',
        'person_id', supervisor.person_id,
        'display_name', supervisor.display_name,
        'display_name_ar', supervisor.display_name_ar,
        'person_code', supervisor.person_code,
        'phone_number', supervisor.phone_number,
        'email', supervisor.email,
        'country_code', supervisor.country_code,
        'iqama_number', supervisor.iqama_number,
        'iqama_expiry_date', supervisor.iqama_expiry_date,
        'branches', supervisor.branches,
        'status', supervisor.person_status,
        'joined_at', supervisor.joined_at,
        'new_until', supervisor.new_until,
        'is_new', supervisor.joined_at <= pg_catalog.now() and pg_catalog.now() < supervisor.new_until,
        'supervisor_role', supervisor.supervisor_role
      )
    from supervisor_people supervisor
  ),
  limited_people as materialized (
    select person_type, person_id, sort_name, person
    from people_rows
    order by sort_name, person_type, person_id
    limit people_limit
  )
  select pg_catalog.jsonb_build_object(
    'people', coalesce((
      select pg_catalog.jsonb_agg(person order by sort_name, person_type, person_id)
      from limited_people
    ), '[]'::jsonb),
    'people_total', (select pg_catalog.count(*) from people_rows),
    'people_limit', people_limit,
    'people_truncated', (select pg_catalog.count(*) > people_limit from people_rows),
    'operational_teams', coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', team.id,
        'branch_id', branch.id,
        'branch_name', branch.name,
        'branch_name_ar', branch.name_ar,
        'name', team.name,
        'active', team.active
      ) order by pg_catalog.lower(branch.name), team.normalized_name, team.id)
      from public.branch_operational_teams team
      join public.branches branch on branch.id = team.branch_id
      where team.organization_id = target_organization_id
        and team.active
    ), '[]'::jsonb),
    'health_cards', coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', card.id,
        'operational_staff_id', staff.id,
        'display_name', staff.display_name,
        'branch_id', branch.id,
        'branch_name', branch.name,
        'branch_name_ar', branch.name_ar,
        'certificate_number', card.certificate_number,
        'status', card.status,
        'place_of_issue', card.place_of_issue,
        'expiry_date', card.expiry_date,
        'date_issue', card.date_issue,
        'occupation', card.occupation,
        'company', card.company,
        'branch_name_snapshot', card.branch_name_snapshot,
        'notes', card.notes,
        'updated_at', card.updated_at
      ) order by pg_catalog.lower(staff.display_name), staff.id)
      from public.operational_staff_health_cards card
      join public.operational_staff staff
        on staff.id = card.operational_staff_id
        and staff.organization_id = target_organization_id
      join public.branches branch on branch.id = staff.branch_id
      where branch_filter is null or staff.branch_id = branch_filter
    ), '[]'::jsonb),
    'monthly_evaluations', coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', evaluation.id,
        'operational_staff_id', staff.id,
        'display_name', staff.display_name,
        'branch_id', branch.id,
        'branch_name', branch.name,
        'branch_name_ar', branch.name_ar,
        'evaluation_month', evaluation.evaluation_month,
        'evaluator_name', evaluation.evaluator_name,
        'status', evaluation.status,
        'average_score', evaluation.average_score,
        'scores', coalesce((
          select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'section', score.section,
            'factor_key', score.factor_key,
            'factor_label', score.factor_label,
            'rating', score.rating,
            'comment', score.comment
          ) order by score.section, score.factor_key)
          from public.operational_staff_monthly_evaluation_scores score
          where score.evaluation_id = evaluation.id
        ), '[]'::jsonb),
        'updated_at', evaluation.updated_at
      ) order by pg_catalog.lower(staff.display_name), staff.id)
      from public.operational_staff_monthly_evaluations evaluation
      join public.operational_staff staff
        on staff.id = evaluation.operational_staff_id
        and staff.organization_id = target_organization_id
      join public.branches branch on branch.id = staff.branch_id
      where evaluation.evaluation_month = requested_month
        and (branch_filter is null or staff.branch_id = branch_filter)
    ), '[]'::jsonb)
  ) into result;

  return result;
end;
$$;

comment on function public.list_managed_people_directory(uuid, uuid, uuid, date, text, text) is
  'Additive Manager directory reader. Active Supervisors and Training Supervisors are returned once with active branches in the authorized organization; branch_filter controls person inclusion. Promoted operational staff surface with status promoted_to_supervisor based on latest closed assignment closure_reason. Results are capped at 1000 with explicit total/truncation metadata.';

revoke all on function public.list_managed_people_directory(uuid, uuid, uuid, date, text, text)
  from public, anon, authenticated;
grant execute on function public.list_managed_people_directory(uuid, uuid, uuid, date, text, text)
  to service_role;


-- Hide soft-removed duplicate/mistaken operational staff from the Manager
-- current Employee Directory while preserving Left Company and historical records.

create or replace function public.list_managed_employee_team(
  actor_user_id uuid,target_organization_id uuid,branch_filter uuid default null,requested_month date default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  if requested_month is null or requested_month<>pg_catalog.date_trunc('month',requested_month)::date
    or not private.actor_manages_active_organization(actor_user_id,target_organization_id)
    or (branch_filter is not null and not exists(select 1 from public.branches
      where id=branch_filter and organization_id=target_organization_id))
  then raise exception 'employee team access denied' using errcode='42501'; end if;
  select pg_catalog.jsonb_build_object(
    'employees',coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'staff_id',staff.id,'display_name',staff.display_name,'staff_code',staff.staff_code,'country_code',staff.country_code,
      'employment_status',staff.employment_status,'left_company_date',staff.left_company_date,'company_name',staff.company_name,
      'iqama_number',staff.iqama_number,'phone_number',staff.phone_number,'email',staff.email,
      'branch_id',branch.id,'branch_name',branch.name,'branch_name_ar',branch.name_ar,
      'supervisor_name',profile.full_name,'supervisor_name_ar',profile.full_name_ar,
      'assignment_id',assignment.id,'operational_team_id',operational_team.id,
      'operational_team_name',operational_team.name,'operational_roles',assignment.operational_roles,
      'duty_status',case when staff.employment_status='active' and assignment.id is not null
        then coalesce(duty.duty_status,'on_duty') else null end,
      'supervisor_training_status',case when exists(
        select 1 from public.operational_staff_supervisor_training training
        where training.operational_staff_id=staff.id and training.status='training'
      ) then 'training' else null end
    ) order by staff.normalized_name,staff.id)
    from public.operational_staff staff
    join public.branches branch on branch.id=staff.branch_id
    left join public.operational_staff_assignments assignment
      on assignment.operational_staff_id=staff.id and assignment.active
    left join public.branch_operational_teams operational_team on operational_team.id=assignment.operational_team_id
    left join public.branch_supervisor_teams team on team.id=assignment.supervisor_team_id
    left join public.profiles profile on profile.id=team.supervisor_user_id
    left join public.operational_staff_duty_statuses duty on duty.assignment_id=assignment.id
      and duty.duty_date=private.phase4a_business_date(branch.timezone)
    where staff.organization_id=target_organization_id
      and (branch_filter is null or staff.branch_id=branch_filter)
      and (
        staff.employment_status='active'
        or not exists (
          select 1
          from public.operational_staff_removal_audits removal
          where removal.organization_id=target_organization_id
            and removal.operational_staff_id=staff.id
            and removal.reason_code in('duplicate','added_by_mistake','wrong_employee_data','other')
        )
      )),'[]'::jsonb),
    'operational_teams',coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id',team.id,'branch_id',branch.id,'branch_name',branch.name,'branch_name_ar',branch.name_ar,
      'name',team.name,'active',team.active
    ) order by pg_catalog.lower(branch.name),team.normalized_name,team.id)
    from public.branch_operational_teams team join public.branches branch on branch.id=team.branch_id
    where team.organization_id=target_organization_id and team.active),'[]'::jsonb),
    'health_cards',coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id',card.id,'operational_staff_id',staff.id,'display_name',staff.display_name,
      'branch_id',branch.id,'branch_name',branch.name,'branch_name_ar',branch.name_ar,
      'certificate_number',card.certificate_number,'status',card.status,'place_of_issue',card.place_of_issue,
      'expiry_date',card.expiry_date,'date_issue',card.date_issue,'occupation',card.occupation,
      'company',card.company,'branch_name_snapshot',card.branch_name_snapshot,'notes',card.notes,'updated_at',card.updated_at
    ) order by pg_catalog.lower(staff.display_name),staff.id)
    from public.operational_staff_health_cards card
    join public.operational_staff staff on staff.id=card.operational_staff_id and staff.organization_id=target_organization_id
    join public.branches branch on branch.id=staff.branch_id
    where branch_filter is null or staff.branch_id=branch_filter),'[]'::jsonb),
    'monthly_evaluations',coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id',evaluation.id,'operational_staff_id',staff.id,'display_name',staff.display_name,
      'branch_id',branch.id,'branch_name',branch.name,'branch_name_ar',branch.name_ar,
      'evaluation_month',evaluation.evaluation_month,'evaluator_name',evaluation.evaluator_name,
      'status',evaluation.status,'average_score',evaluation.average_score,
      'scores',coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'section',score.section,'factor_key',score.factor_key,'factor_label',score.factor_label,
        'rating',score.rating,'comment',score.comment) order by score.section,score.factor_key)
        from public.operational_staff_monthly_evaluation_scores score
        where score.evaluation_id=evaluation.id),'[]'::jsonb),'updated_at',evaluation.updated_at
    ) order by pg_catalog.lower(staff.display_name),staff.id)
    from public.operational_staff_monthly_evaluations evaluation
    join public.operational_staff staff on staff.id=evaluation.operational_staff_id
      and staff.organization_id=target_organization_id
    join public.branches branch on branch.id=staff.branch_id
    where evaluation.evaluation_month=requested_month
      and (branch_filter is null or staff.branch_id=branch_filter)),'[]'::jsonb)
  ) into result;
  return result;
end $$;

revoke all on function public.list_managed_employee_team(uuid,uuid,uuid,date) from public,anon,authenticated;
grant execute on function public.list_managed_employee_team(uuid,uuid,uuid,date) to service_role;

commit;
