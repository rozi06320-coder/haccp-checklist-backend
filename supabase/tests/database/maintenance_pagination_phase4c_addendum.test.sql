begin;
select plan(46);

-- 1. Seed users, organizations, branches, memberships, issues
insert into auth.users(instance_id,id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
select '00000000-0000-0000-0000-000000000000',id,'authenticated','authenticated',id||'@example.invalid','{}','{}',now(),now()
from unnest(array[
  '5a000000-0000-4000-8000-000000000001'::uuid, -- supervisor org1 branch1 + maintenance org1 (multi-role)
  '5a000000-0000-4000-8000-000000000002',       -- maintenance-only org1
  '5a000000-0000-4000-8000-000000000003',       -- manager org1
  '5a000000-0000-4000-8000-000000000004'        -- manager org2
]) id;

update public.profiles set
  full_name = case id
    when '5a000000-0000-4000-8000-000000000001' then 'Rami Reporter'
    when '5a000000-0000-4000-8000-000000000002' then 'Maint Org1'
    when '5a000000-0000-4000-8000-000000000003' then 'Mgr Org1'
    else 'Org2 User'
  end,
  must_change_password = false
where id in (
  '5a000000-0000-4000-8000-000000000001',
  '5a000000-0000-4000-8000-000000000002',
  '5a000000-0000-4000-8000-000000000003',
  '5a000000-0000-4000-8000-000000000004'
);

insert into public.organizations(id,name,slug) values
  ('5b000000-0000-4000-8000-000000000001','Phase4C Org1','phase4c-org1'),
  ('5b000000-0000-4000-8000-000000000002','Phase4C Org2','phase4c-org2');

insert into public.branches(id,organization_id,name,code,timezone) values
  ('5c000000-0000-4000-8000-000000000001','5b000000-0000-4000-8000-000000000001','Riyadh North','RN1','Asia/Riyadh'),
  ('5c000000-0000-4000-8000-000000000002','5b000000-0000-4000-8000-000000000001','Jeddah West','JW1','Asia/Riyadh'),
  ('5c000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000002','Org2 Branch','O2B1','Asia/Riyadh');

insert into public.branch_memberships(branch_id,user_id,role) values
  ('5c000000-0000-4000-8000-000000000001','5a000000-0000-4000-8000-000000000001','branch_manager');

insert into public.maintenance_memberships(organization_id,user_id,created_by) values
  ('5b000000-0000-4000-8000-000000000001','5a000000-0000-4000-8000-000000000001','5a000000-0000-4000-8000-000000000003'),
  ('5b000000-0000-4000-8000-000000000001','5a000000-0000-4000-8000-000000000002','5a000000-0000-4000-8000-000000000003');

insert into public.organization_memberships(organization_id,user_id,role) values
  ('5b000000-0000-4000-8000-000000000001','5a000000-0000-4000-8000-000000000003','organization_manager'),
  ('5b000000-0000-4000-8000-000000000002','5a000000-0000-4000-8000-000000000004','organization_manager');

insert into public.maintenance_access_users(id,organization_id,display_name,pin_hash,salt,active,created_by) values
  ('5d000000-0000-4000-8000-000000000001','5b000000-0000-4000-8000-000000000001','PIN Tech',decode(repeat('00',32),'hex'),decode(repeat('11',16),'hex'),true,'5a000000-0000-4000-8000-000000000003'),
  ('5d000000-0000-4000-8000-000000000002','5b000000-0000-4000-8000-000000000002','Org2 PIN Tech',decode(repeat('00',32),'hex'),decode(repeat('22',16),'hex'),true,'5a000000-0000-4000-8000-000000000004');

-- Seed 7 Org1 issues covering:
-- - Riyadh vs UTC midnight boundaries (20:59:59Z, 21:00:00Z, 23:59:59Z, 00:00:00Z)
-- - Month/year boundary (2025-12-31T21:30:00Z = 2026-01-01 00:30 Riyadh)
-- - Today & Yesterday in Riyadh (dynamically relative to clock_timestamp())
-- - Office issues (older than page_size=2 so absent from page 1!)
-- - Special search chars (% and _ and \) + reporter name + branch name + category
-- - Org2 isolation issue
insert into public.maintenance_issues(id,organization_id,branch_id,location_scope,title,category,priority,status,description,location,reported_by,responsible_person_name,revision,created_at,updated_at) values
  ('5e000000-0000-4000-8000-000000000001','5b000000-0000-4000-8000-000000000001','5c000000-0000-4000-8000-000000000001','branch','Today Riyadh Issue','equipment','urgent','new','100% check_val \\ slash','Line 1','5a000000-0000-4000-8000-000000000001','RespOnlyName',1,clock_timestamp() - interval '10 minutes',clock_timestamp()),
  ('5e000000-0000-4000-8000-000000000002','5b000000-0000-4000-8000-000000000001','5c000000-0000-4000-8000-000000000002','branch','Yesterday Riyadh Issue','plumbing','high','in_progress','Pipe noise','Prep','5a000000-0000-4000-8000-000000000002','Tech B',1,clock_timestamp() - interval '1 day',clock_timestamp()),
  ('5e000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001','5c000000-0000-4000-8000-000000000001','branch','Riyadh 20:59:59Z','electrical','high','new','Before Riyadh midnight','Grill','5a000000-0000-4000-8000-000000000001',null,0,'2026-11-10T20:59:59Z','2026-11-10T20:59:59Z'),
  ('5e000000-0000-4000-8000-000000000004','5b000000-0000-4000-8000-000000000001','5c000000-0000-4000-8000-000000000001','branch','Riyadh 21:00:00Z','refrigeration','normal','resolved','Exact Riyadh midnight','Chiller','5a000000-0000-4000-8000-000000000001',null,0,'2026-11-10T21:00:00Z','2026-11-10T21:00:00Z'),
  ('5e000000-0000-4000-8000-000000000005','5b000000-0000-4000-8000-000000000001','5c000000-0000-4000-8000-000000000002','branch','UTC 23:59:59Z','building','low','closed','Before UTC midnight','Door','5a000000-0000-4000-8000-000000000002',null,0,'2026-11-10T23:59:59Z','2026-11-10T23:59:59Z'),
  ('5e000000-0000-4000-8000-000000000006','5b000000-0000-4000-8000-000000000001',null,'office','Office Historical Urgent','equipment','urgent','new','Old HQ AC','HQ Floor 2','5a000000-0000-4000-8000-000000000003',null,0,'2025-12-31T21:30:00Z','2025-12-31T21:30:00Z'),
  ('5e000000-0000-4000-8000-000000000099','5b000000-0000-4000-8000-000000000002','5c000000-0000-4000-8000-000000000003','branch','Org2 Secret Issue','equipment','urgent','new','Secret','Secret','5a000000-0000-4000-8000-000000000004',null,0,clock_timestamp(),clock_timestamp());

-- 2. Security & Privilege assertions (Tests 1-6)
select ok(not has_function_privilege('anon', 'public.list_maintenance_issues_page_v2(uuid,uuid,uuid,uuid,text,text,text,text,text,date,date,timestamptz,uuid,integer,boolean)', 'execute'), 'anon revoked on list_maintenance_issues_page_v2');
select ok(not has_function_privilege('authenticated', 'public.list_maintenance_issues_page_v2(uuid,uuid,uuid,uuid,text,text,text,text,text,date,date,timestamptz,uuid,integer,boolean)', 'execute'), 'authenticated revoked on list_maintenance_issues_page_v2');
select ok(has_function_privilege('service_role', 'public.list_maintenance_issues_page_v2(uuid,uuid,uuid,uuid,text,text,text,text,text,date,date,timestamptz,uuid,integer,boolean)', 'execute'), 'service_role granted on list_maintenance_issues_page_v2');
select ok(not has_function_privilege('anon', 'public.list_managed_maintenance_issues_page_v2(uuid,uuid,uuid,text,text,text,text,text,date,date,timestamptz,uuid,integer,boolean)', 'execute'), 'anon revoked on list_managed_maintenance_issues_page_v2');
select ok(not has_function_privilege('authenticated', 'public.list_managed_maintenance_issues_page_v2(uuid,uuid,uuid,text,text,text,text,text,date,date,timestamptz,uuid,integer,boolean)', 'execute'), 'authenticated revoked on list_managed_maintenance_issues_page_v2');
select ok(has_function_privilege('service_role', 'public.list_managed_maintenance_issues_page_v2(uuid,uuid,uuid,text,text,text,text,text,date,date,timestamptz,uuid,integer,boolean)', 'execute'), 'service_role granted on list_managed_maintenance_issues_page_v2');

-- 3. Phase 4A RPCs preserved (Tests 7-8)
select ok(has_function_privilege('service_role', 'public.list_maintenance_issues_page(uuid,uuid,uuid,uuid,text,text,text,text,date,date,timestamptz,uuid,integer,boolean)', 'execute'), 'Phase 4A list_maintenance_issues_page preserved');
select ok(has_function_privilege('service_role', 'public.list_managed_maintenance_issues_page(uuid,uuid,uuid,text,text,text,text,date,date,timestamptz,uuid,integer,boolean)', 'execute'), 'Phase 4A list_managed_maintenance_issues_page preserved');

-- 4. Manager Urgent / High Counter independent of page_size (Tests 9-14)
-- Total Org1 issues = 6: priorities urgent(2: #1, #6), high(2: #2, #3), normal(1: #4), low(1: #5) -> urgent_high = 4
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,null,null,null,null,null,null,null,null,null,2,true)->'status_counts'->>'urgent_high')::int,
  4,
  'Manager urgent_high=4 even with page_size=2'
);
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,null,'new',null,null,null,null,null,null,null,2,true)->'status_counts'->>'urgent_high')::int,
  3,
  'Manager urgent_high=3 when status=new (#1, #3, #6)'
);
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,null,'new',null,null,null,null,null,null,null,2,true)->'status_counts'->>'resolved')::int,
  0,
  'Manager status_counts.resolved=0 when status=new (matches Phase 1)'
);
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,null,'new',null,null,null,null,null,null,null,2,true)->'status_counts'->>'all')::int,
  3,
  'Manager status_counts.all=3 when status=new (matches Phase 1)'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,'new','low',null,null,null,null,null,null,2,true)->'status_counts'->>'all')::int,
  6,
  'Maintenance status_counts.all remains 6 (full org) even when status/priority filters active (matches Phase 1)'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,'new','low',null,null,null,null,null,null,2,true)->'status_counts'->>'resolved')::int,
  1,
  'Maintenance status_counts.resolved remains 1 (full org) even when status/priority filters active'
);
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,null,null,'low',null,null,null,null,null,null,2,true)->'status_counts'->>'urgent_high')::int,
  0,
  'Manager urgent_high=0 when priority=low'
);
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,'office',null,null,null,null,null,null,null,null,2,true)->'status_counts'->>'urgent_high')::int,
  1,
  'Manager urgent_high=1 when location_scope=office'
);
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,null,null,null,null,null,null,null,null,null,2,false)->'status_counts'),
  'null'::jsonb,
  'status_counts is null when include_counts=false'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,null,2,true)->'status_counts'->>'urgent_high')::int,
  4,
  'Maintenance urgent_high=4 globally across Org1'
);

-- 5. Office Maintenance Filtering before pagination (Tests 15-19)
-- Issue #6 (Office) is oldest, so absent from page 1 with page_size=2; location_scope='office' must still find it
select is(
  jsonb_array_length(public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,'office',null,null,null,null,null,null,null,null,2,true)->'maintenance_issues'),
  1,
  'Maintenance location_scope=office finds office issue beyond page 1'
);
select is(
  public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,'office',null,null,null,null,null,null,null,null,2,true)->'maintenance_issues'->0->>'id',
  '5e000000-0000-4000-8000-000000000006',
  'Maintenance location_scope=office returns Org1 office issue only'
);
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,'branch',null,null,null,null,null,null,null,null,10,true)->>'total_count')::int,
  5,
  'Manager location_scope=branch returns 5 branch issues'
);
select throws_ok(
  $$select public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,'5c000000-0000-4000-8000-000000000001','office',null,null,null,null,null,null,null,null,25,true)$$,
  '22023',
  null,
  'Rejects branch_filter combined with location_scope_filter=office in Maintenance'
);
select throws_ok(
  $$select public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001','5c000000-0000-4000-8000-000000000001','office',null,null,null,null,null,null,null,null,25,true)$$,
  '22023',
  null,
  'Rejects branch_filter combined with location_scope_filter=office in Manager'
);

-- 6. Date Filter Timezone Compatibility (Tests 20-25)
-- 20:59:59Z on 2026-11-10 is 23:59:59 Riyadh on 2026-11-10
-- 21:00:00Z on 2026-11-10 is 00:00:00 Riyadh on 2026-11-11
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,'2026-11-10'::date,'2026-11-10'::date,null,null,25,true)->>'total_count')::int,
  1,
  'Maintenance Riyadh 2026-11-10 includes only 20:59:59Z (#3)'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,'2026-11-11'::date,'2026-11-11'::date,null,null,25,true)->>'total_count')::int,
  2,
  'Maintenance Riyadh 2026-11-11 includes 21:00:00Z (#4) and 23:59:59Z (#5)'
);
-- Manager uses UTC: 2026-11-10 UTC includes #3 (20:59:59Z), #4 (21:00:00Z), #5 (23:59:59Z) = 3 issues
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,null,null,null,null,null,'2026-11-10'::date,'2026-11-10'::date,null,null,25,true)->>'total_count')::int,
  3,
  'Manager UTC 2026-11-10 includes all 3 UTC 2026-11-10 issues (#3, #4, #5)'
);
-- Year boundary: 2025-12-31T21:30:00Z is 2026-01-01 00:30 Riyadh vs 2025-12-31 UTC
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,'office',null,null,null,null,'2026-01-01'::date,'2026-01-01'::date,null,null,25,true)->>'total_count')::int,
  1,
  'Maintenance Riyadh year boundary places 2025-12-31T21:30Z office issue in 2026-01-01'
);
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,'office',null,null,null,null,'2025-12-31'::date,'2025-12-31'::date,null,null,25,true)->>'total_count')::int,
  1,
  'Manager UTC year boundary places 2025-12-31T21:30Z office issue in 2025-12-31'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,'2026-11-10'::date,'2026-11-11'::date,null,null,25,true)->>'total_count')::int,
  3,
  'Inclusive date_to includes both 2026-11-10 and 2026-11-11 Riyadh'
);

-- 7. Search Parity across 6 original fields + LIKE escaping + no responsible_person_name bleed (Tests 26-33)
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,'Jeddah West',null,null,null,null,25,true)->>'total_count')::int,
  2,
  'Search matches branchName (Jeddah West)'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,'office',null,null,null,null,25,true)->>'total_count')::int,
  1,
  'Search matches Office branch label case-insensitively'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,'Rami Reporter',null,null,null,null,25,true)->>'total_count')::int,
  3,
  'Search matches reportedBy (Rami Reporter)'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,'refrigeration',null,null,null,null,25,true)->>'total_count')::int,
  1,
  'Search matches category'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,'100% check_val \',null,null,null,null,25,true)->>'total_count')::int,
  1,
  'Search matches literal %, _, and backslash'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,'RespOnlyName',null,null,null,null,25,true)->>'total_count')::int,
  0,
  'Search preserves original contract and does not match responsible_person_name'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,'   ',null,null,null,null,25,true)->>'total_count')::int,
  6,
  'Whitespace-only search treated as null'
);
select is(
  (public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000001',null,null,null,null,null,'Rami Reporter',null,null,null,null,25,true)->>'total_count')::int,
  3,
  'Manager search matches reportedBy as well'
);

-- 8. Quick Date Counts (Tests 34-36)
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,null,2,true)->'date_counts'->>'today')::int,
  1,
  'date_counts.today=1 in Asia/Riyadh'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,'2026-11-10'::date,'2026-11-10'::date,null,null,2,true)->'date_counts'->>'yesterday')::int,
  1,
  'date_counts.yesterday remains 1 even when date filter is active'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,null,2,false)->'date_counts'),
  'null'::jsonb,
  'date_counts is null when include_counts=false'
);

-- 9. Authorization & Identity checks (Tests 37-42)
select throws_ok(
  $$select public.list_maintenance_issues_page_v2(null,null,null,null,null,null,null,null,null,null,null,null,null,25,true)$$,
  '42501',
  null,
  'Rejects neither actor nor access user'
);
select throws_ok(
  $$select public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000002','5d000000-0000-4000-8000-000000000001',null,null,null,null,null,null,null,null,null,null,null,25,true)$$,
  '42501',
  null,
  'Rejects both actor and access user'
);
select is(
  (public.list_maintenance_issues_page_v2(null,'5d000000-0000-4000-8000-000000000001',null,null,null,null,null,null,null,null,null,null,null,25,true)->>'total_count')::int,
  6,
  'PIN identity sees only Org1 (6 issues, excludes Org2)'
);
select throws_ok(
  $$select public.list_maintenance_issues_page_v2(null,'5d000000-0000-4000-8000-000000000001','5b000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,25,true)$$,
  '42501',
  null,
  'PIN identity denied cross-org access'
);
select is(
  (public.list_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000001',null,null,null,null,null,null,null,null,null,null,null,null,25,true)->>'total_count')::int,
  6,
  'Multi-role actor (Supervisor+Maintenance) accesses Org1 maintenance issues'
);
select throws_ok(
  $$select public.list_managed_maintenance_issues_page_v2('5a000000-0000-4000-8000-000000000003','5b000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,25,true)$$,
  '42501',
  null,
  'Manager Org1 denied Org2 access'
);

select * from finish();
rollback;
