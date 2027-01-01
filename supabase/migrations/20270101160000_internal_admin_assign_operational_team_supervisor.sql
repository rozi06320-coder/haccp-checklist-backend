-- Additive Internal Admin RPC to assign a Primary Supervisor to an unassigned Operational Team
-- or add a Backup Supervisor to any active Operational Team.
begin;

create or replace function public.assign_internal_admin_operational_team_supervisor(
  actor_user_id uuid,
  target_organization_id uuid,
  target_operational_team_id uuid,
  destination_supervisor_user_id uuid,
  target_assignment_role text
)
returns table(
  operational_team_id uuid,
  branch_id uuid,
  assignment_id uuid,
  supervisor_user_id uuid,
  assignment_role text,
  effective_business_date date
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  target_team public.branch_operational_teams%rowtype;
  branch_row public.branches%rowtype;
  existing_primary public.branch_operational_team_supervisors%rowtype;
  destination_existing public.branch_operational_team_supervisors%rowtype;
  inserted_assignment public.branch_operational_team_supervisors%rowtype;
  current_business_date date;
  closed_at timestamptz := now();
begin
  if not private.is_internal_admin(actor_user_id) then
    raise exception 'internal admin access denied' using errcode='42501';
  end if;

  if target_assignment_role is null or target_assignment_role not in ('primary', 'backup') then
    raise exception 'invalid operational team assignment role' using errcode='22023';
  end if;

  select * into target_team
  from public.branch_operational_teams team
  where team.id = target_operational_team_id
    and team.organization_id = target_organization_id
  for update;
  if not found then
    raise exception 'operational team supervisor assignment denied' using errcode='42501';
  end if;
  if not target_team.active then
    raise exception 'operational team is inactive' using errcode='23514';
  end if;

  select * into branch_row
  from public.branches branch
  where branch.id = target_team.branch_id
    and branch.organization_id = target_organization_id
  for update;
  if not found or not branch_row.active then
    raise exception 'operational team supervisor assignment denied' using errcode='42501';
  end if;
  current_business_date := private.phase4a_business_date(branch_row.timezone);

  perform 1
  from public.profiles profile
  join public.branch_memberships membership
    on membership.user_id = profile.id
   and membership.branch_id = target_team.branch_id
   and membership.role = 'branch_manager'
   and membership.active
  where profile.id = destination_supervisor_user_id
    and profile.disabled_at is null
    and not profile.must_change_password
  for update of profile, membership;
  if not found then
    raise exception 'destination supervisor unavailable' using errcode='23514';
  end if;

  select * into destination_existing
  from public.branch_operational_team_supervisors assignment
  where assignment.operational_team_id = target_team.id
    and assignment.supervisor_user_id = destination_supervisor_user_id
    and assignment.active
  for update;

  if target_assignment_role = 'primary' then
    select * into existing_primary
    from public.branch_operational_team_supervisors assignment
    where assignment.operational_team_id = target_team.id
      and assignment.organization_id = target_organization_id
      and assignment.branch_id = target_team.branch_id
      and assignment.assignment_role = 'primary'
      and assignment.active
    for update;
    if found then
      raise exception 'operational team already has an active primary supervisor' using errcode='23505';
    end if;

    if destination_existing.id is not null then
      update public.branch_operational_team_supervisors assignment
      set active = false,
          valid_to = greatest(assignment.valid_from, current_business_date),
          updated_at = closed_at
      where assignment.id = destination_existing.id;
    end if;
  else
    if destination_existing.id is not null then
      raise exception 'supervisor is already assigned to this operational team' using errcode='23505';
    end if;
  end if;

  insert into public.branch_operational_team_supervisors(
    organization_id,
    branch_id,
    operational_team_id,
    supervisor_user_id,
    assignment_role,
    valid_from,
    created_by
  )
  values(
    target_organization_id,
    target_team.branch_id,
    target_team.id,
    destination_supervisor_user_id,
    target_assignment_role,
    current_business_date,
    actor_user_id
  )
  returning * into inserted_assignment;

  insert into public.account_management_audit_logs(
    organization_id,
    actor_user_id,
    target_user_id,
    branch_id,
    action,
    details
  )
  values(
    target_organization_id,
    actor_user_id,
    destination_supervisor_user_id,
    target_team.branch_id,
    'supervisor_team_assigned',
    pg_catalog.jsonb_build_object(
      'team_id', target_team.id,
      'assignment_id', inserted_assignment.id,
      'assignment_role', target_assignment_role,
      'previous_status', 'inactive',
      'new_status', 'active',
      'destination_branch_id', target_team.branch_id,
      'destination_team_id', target_team.id,
      'effective_business_date', current_business_date
    )
  );

  return query select
    target_team.id,
    target_team.branch_id,
    inserted_assignment.id,
    destination_supervisor_user_id,
    target_assignment_role,
    current_business_date;
end
$$;

revoke all on function public.assign_internal_admin_operational_team_supervisor(uuid,uuid,uuid,uuid,text)
  from public, anon, authenticated;
grant execute on function public.assign_internal_admin_operational_team_supervisor(uuid,uuid,uuid,uuid,text)
  to service_role;

notify pgrst, 'reload schema';

commit;
