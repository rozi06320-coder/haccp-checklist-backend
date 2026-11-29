begin;
create extension if not exists pgtap;
select plan(16);

-- 1. Schema and privilege checks
select has_column('public', 'operational_staff', 'left_company_date', 'operational_staff has left_company_date');
select has_column('public', 'operational_staff_removal_audits', 'left_company_date', 'operational_staff_removal_audits has left_company_date');
select ok(
  not has_function_privilege('public', 'public.leave_operational_staff_company_v2(uuid,uuid,uuid,uuid,date)'::regprocedure, 'EXECUTE')
  and not has_function_privilege('anon', 'public.leave_operational_staff_company_v2(uuid,uuid,uuid,uuid,date)'::regprocedure, 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.leave_operational_staff_company_v2(uuid,uuid,uuid,uuid,date)'::regprocedure, 'EXECUTE')
  and has_function_privilege('service_role', 'public.leave_operational_staff_company_v2(uuid,uuid,uuid,uuid,date)'::regprocedure, 'EXECUTE'),
  'leave_operational_staff_company_v2 is service_role-only'
);
select ok(
  not has_function_privilege('public', 'public.remove_operational_team_staff_v2(uuid,uuid,uuid,uuid,text,text,date)'::regprocedure, 'EXECUTE')
  and not has_function_privilege('anon', 'public.remove_operational_team_staff_v2(uuid,uuid,uuid,uuid,text,text,date)'::regprocedure, 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.remove_operational_team_staff_v2(uuid,uuid,uuid,uuid,text,text,date)'::regprocedure, 'EXECUTE')
  and has_function_privilege('service_role', 'public.remove_operational_team_staff_v2(uuid,uuid,uuid,uuid,text,text,date)'::regprocedure, 'EXECUTE'),
  'remove_operational_team_staff_v2 is service_role-only'
);

-- Seed isolated test fixtures
do $$
declare
  v_org uuid := 'e1000000-0000-4000-8000-000000000001';
  v_other_org uuid := 'e1000000-0000-4000-8000-000000000002';
  v_b1 uuid := 'e2000000-0000-4000-8000-000000000001';
  v_b2 uuid := 'e2000000-0000-4000-8000-000000000002';
  v_sup uuid := 'e3000000-0000-4000-8000-000000000001';
  v_mgr uuid := 'e3000000-0000-4000-8000-000000000002';
  v_sup_team uuid := 'e4000000-0000-4000-8000-000000000001';
  v_op_team1 uuid := 'e5000000-0000-4000-8000-000000000001';
  v_op_team2 uuid := 'e5000000-0000-4000-8000-000000000002';
  v_shift uuid := 'e6000000-0000-4000-8000-000000000001';
  v_staff1 uuid := 'e7000000-0000-4000-8000-000000000001';
  v_staff2 uuid := 'e7000000-0000-4000-8000-000000000002';
  v_staff3 uuid := 'e7000000-0000-4000-8000-000000000003';
  v_asgn1 uuid := 'e8000000-0000-4000-8000-000000000001';
  v_asgn2 uuid := 'e8000000-0000-4000-8000-000000000002';
  v_asgn3 uuid := 'e8000000-0000-4000-8000-000000000003';
  v_bd date;
begin
  insert into auth.users (id, email) values (v_sup, 'lc-sup@example.test'), (v_mgr, 'lc-mgr@example.test') on conflict do nothing;
  insert into public.profiles (id, full_name, disabled_at, must_change_password) values (v_sup, 'LC Sup', null, false), (v_mgr, 'LC Mgr', null, false) on conflict do nothing;
  insert into public.organizations (id, name, slug, active) values (v_org, 'LC Org', 'lc-org', true), (v_other_org, 'LC Other', 'lc-oth', true) on conflict do nothing;
  insert into public.organization_memberships (organization_id, user_id, role, active) values (v_org, v_mgr, 'organization_manager', true) on conflict do nothing;
  insert into public.branches (id, organization_id, name, code, city, timezone, country_code, active)
  values (v_b1, v_org, 'LC Branch 1', 'LC-1', 'Riyadh', 'Asia/Riyadh', 'SA', true),
         (v_b2, v_other_org, 'LC Branch 2', 'LC-2', 'Riyadh', 'Asia/Riyadh', 'SA', true) on conflict do nothing;
  insert into public.branch_memberships (branch_id, user_id, role, active) values (v_b1, v_sup, 'branch_manager', true) on conflict do nothing;
  insert into public.supervisor_access_classifications (organization_id, user_id, classification, created_by, updated_by) values (v_org, v_sup, 'supervisor', v_mgr, v_mgr) on conflict do nothing;
  insert into public.branch_shifts (id, organization_id, branch_id, name, start_time, end_time) values (v_shift, v_org, v_b1, 'Morning', time '08:00', time '16:00') on conflict do nothing;
  insert into public.branch_supervisor_teams (id, organization_id, branch_id, shift_id, supervisor_user_id, active)
  values (v_sup_team, v_org, v_b1, v_shift, v_sup, true) on conflict do nothing;
  select id into strict v_op_team1 from public.branch_operational_teams where legacy_supervisor_team_id = v_sup_team;
  insert into public.branch_operational_teams (id, organization_id, branch_id, name, legacy_supervisor_team_id, active)
  values (v_op_team2, v_org, v_b1, 'LC Op Team 2', null, true) on conflict do nothing;
  insert into public.branch_operational_team_supervisors (organization_id, branch_id, operational_team_id, supervisor_user_id, assignment_role, active, created_by)
  values (v_org, v_b1, v_op_team1, v_sup, 'primary', true, v_mgr) on conflict do nothing;

  v_bd := private.phase4a_business_date('Asia/Riyadh');

  insert into public.operational_staff (id, organization_id, branch_id, display_name, employment_status, created_by, created_at, deactivated_at, deactivated_by)
  values
    (v_staff1, v_org, v_b1, 'Worker One', 'active', v_sup, now() - interval '30 days', null, null),
    (v_staff2, v_org, v_b1, 'Worker Two', 'active', v_sup, now() - interval '30 days', null, null),
    (v_staff3, v_org, v_b1, 'Legacy Left Worker', 'inactive', v_sup, now() - interval '30 days', now() - interval '5 days', v_sup)
  on conflict do nothing;

  insert into public.operational_staff_assignments (id, organization_id, branch_id, operational_staff_id, supervisor_team_id, operational_team_id, shift_id, operational_roles, active, valid_from, created_by_user_id)
  values
    (v_asgn1, v_org, v_b1, v_staff1, v_sup_team, v_op_team1, v_shift, array['kitchen'], true, v_bd - 15, v_sup),
    (v_asgn2, v_org, v_b1, v_staff2, v_sup_team, v_op_team1, v_shift, array['kitchen'], true, v_bd - 15, v_sup)
  on conflict do nothing;

  -- Pending scheduled team move on staff1 to verify auto-cancellation when staff1 leaves
  insert into public.operational_staff_scheduled_team_moves (
    organization_id, branch_id, operational_staff_id, source_assignment_id, source_operational_team_id, destination_operational_team_id,
    requested_business_date, effective_business_date, requested_by_user_id, status
  ) values (
    v_org, v_b1, v_staff1, v_asgn1, v_op_team1, v_op_team2, v_bd, v_bd + 1, v_sup, 'pending'
  ) on conflict do nothing;
end $$;

-- 5. Future leaving date rejected
select throws_ok(
  format('select * from public.leave_operational_staff_company_v2(%L, %L, %L, %L, %L)',
    'e3000000-0000-4000-8000-000000000001', 'e2000000-0000-4000-8000-000000000001',
    'e7000000-0000-4000-8000-000000000001', 'e8000000-0000-4000-8000-000000000001',
    (private.phase4a_business_date('Asia/Riyadh') + 1)::text),
  '22023', null, 'Future leaving date is rejected'
);

-- 6. Leaving date before assignment start rejected
select throws_ok(
  format('select * from public.leave_operational_staff_company_v2(%L, %L, %L, %L, %L)',
    'e3000000-0000-4000-8000-000000000001', 'e2000000-0000-4000-8000-000000000001',
    'e7000000-0000-4000-8000-000000000001', 'e8000000-0000-4000-8000-000000000001',
    (private.phase4a_business_date('Asia/Riyadh') - 30)::text),
  '22023', null, 'Leaving date before assignment valid_from is rejected'
);

-- 7. Manager write denied
select throws_ok(
  format('select * from public.leave_operational_staff_company_v2(%L, %L, %L, %L, %L)',
    'e3000000-0000-4000-8000-000000000002', 'e2000000-0000-4000-8000-000000000001',
    'e7000000-0000-4000-8000-000000000001', 'e8000000-0000-4000-8000-000000000001',
    private.phase4a_business_date('Asia/Riyadh')::text),
  '42501', null, 'Manager cannot execute leave_operational_staff_company_v2'
);

-- 8. Cross-branch write denied
select throws_ok(
  format('select * from public.leave_operational_staff_company_v2(%L, %L, %L, %L, %L)',
    'e3000000-0000-4000-8000-000000000001', 'e2000000-0000-4000-8000-000000000002',
    'e7000000-0000-4000-8000-000000000001', 'e8000000-0000-4000-8000-000000000001',
    private.phase4a_business_date('Asia/Riyadh')::text),
  '42501', null, 'Cross-branch leave is denied'
);

-- 9. Stale assignment concurrency conflict
select throws_ok(
  format('select * from public.leave_operational_staff_company_v2(%L, %L, %L, %L, %L)',
    'e3000000-0000-4000-8000-000000000001', 'e2000000-0000-4000-8000-000000000001',
    'e7000000-0000-4000-8000-000000000001', '99999999-9999-4999-8999-999999999999',
    private.phase4a_business_date('Asia/Riyadh')::text),
  '40001', null, 'Stale expected_assignment_id raises 40001 conflict'
);

-- 10. Non-left_company removal with effective_leaving_date rejected
select throws_ok(
  format('select * from public.remove_operational_team_staff_v2(%L, %L, %L, %L, %L, %L, %L)',
    'e3000000-0000-4000-8000-000000000001', 'e2000000-0000-4000-8000-000000000001',
    'e7000000-0000-4000-8000-000000000002', 'e8000000-0000-4000-8000-000000000002',
    'duplicate', null, private.phase4a_business_date('Asia/Riyadh')::text),
  '22023', null, 'effective_leaving_date rejected for non-left_company reason'
);

-- 11. Valid past leaving date via leave_operational_staff_company_v2
select is(
  (select left_company_date from public.leave_operational_staff_company_v2(
    'e3000000-0000-4000-8000-000000000001', 'e2000000-0000-4000-8000-000000000001',
    'e7000000-0000-4000-8000-000000000001', 'e8000000-0000-4000-8000-000000000001',
    private.phase4a_business_date('Asia/Riyadh') - 3)),
  private.phase4a_business_date('Asia/Riyadh') - 3,
  'leave_operational_staff_company_v2 records valid past left_company_date'
);

-- 12. Pending scheduled team move auto-cancelled on leave
select is(
  (select status from public.operational_staff_scheduled_team_moves where operational_staff_id = 'e7000000-0000-4000-8000-000000000001'),
  'cancelled',
  'Pending scheduled team move cancelled when employee leaves company'
);

-- 13. Valid current leaving date via remove_operational_team_staff_v2(left_company)
select is(
  (select left_company_date from public.remove_operational_team_staff_v2(
    'e3000000-0000-4000-8000-000000000001', 'e2000000-0000-4000-8000-000000000001',
    'e7000000-0000-4000-8000-000000000002', 'e8000000-0000-4000-8000-000000000002',
    'left_company', null, null)),
  private.phase4a_business_date('Asia/Riyadh'),
  'remove_operational_team_staff_v2 defaults left_company_date to branch business date'
);

-- 14. Legacy Left Company record retains null left_company_date
select is(
  (select left_company_date from public.operational_staff where id = 'e7000000-0000-4000-8000-000000000003'),
  null::date,
  'Legacy Left Company employee retains null left_company_date'
);

-- 15. Manager directory exposes left_company_date and preserves legacy null
select ok(
  exists (
    select 1 from jsonb_array_elements(
      public.list_managed_people_directory(
        'e3000000-0000-4000-8000-000000000002', 'e1000000-0000-4000-8000-000000000001',
        'e2000000-0000-4000-8000-000000000001', date_trunc('month', current_date)::date
      ) -> 'people'
    ) p
    where p ->> 'staff_id' = 'e7000000-0000-4000-8000-000000000001'
      and p ->> 'left_company_date' = (private.phase4a_business_date('Asia/Riyadh') - 3)::text
  ),
  'list_managed_people_directory exposes left_company_date'
);

-- 16. list_managed_employee_team exposes left_company_date
select ok(
  exists (
    select 1 from jsonb_array_elements(
      public.list_managed_employee_team(
        'e3000000-0000-4000-8000-000000000002', 'e1000000-0000-4000-8000-000000000001',
        'e2000000-0000-4000-8000-000000000001', date_trunc('month', current_date)::date
      ) -> 'employees'
    ) e
    where e ->> 'staff_id' = 'e7000000-0000-4000-8000-000000000003'
      and e -> 'left_company_date' = 'null'::jsonb
  ),
  'list_managed_employee_team exposes nullable left_company_date'
);

select * from finish();
rollback;
