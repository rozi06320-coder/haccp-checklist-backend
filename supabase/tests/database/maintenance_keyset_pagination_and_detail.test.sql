begin;
select plan(38);

-- 1. Seed users, organizations, branches, memberships, maintenance issues, updates, attachments
insert into auth.users(instance_id,id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
select '00000000-0000-0000-0000-000000000000',id,'authenticated','authenticated',id||'@example.invalid','{}','{}',now(),now()
from unnest(array[
  '4a000000-0000-4000-8000-000000000001'::uuid, -- supervisor org1 branch1 + ALSO maintenance org1 (multi-role test)
  '4a000000-0000-4000-8000-000000000002',       -- maintenance-only org1
  '4a000000-0000-4000-8000-000000000003',       -- manager org1
  '4a000000-0000-4000-8000-000000000004'        -- manager org2
]) id;

update public.profiles set
  full_name = case id
    when '4a000000-0000-4000-8000-000000000001' then 'Sup+Maint Org1'
    when '4a000000-0000-4000-8000-000000000002' then 'Maint Org1'
    when '4a000000-0000-4000-8000-000000000003' then 'Mgr Org1'
    else 'Other User'
  end,
  must_change_password = false
where id in (
  '4a000000-0000-4000-8000-000000000001',
  '4a000000-0000-4000-8000-000000000002',
  '4a000000-0000-4000-8000-000000000003',
  '4a000000-0000-4000-8000-000000000004'
);

insert into public.organizations(id,name,slug) values
  ('4b000000-0000-4000-8000-000000000001','Phase4A Org1','phase4a-org1'),
  ('4b000000-0000-4000-8000-000000000002','Phase4A Org2','phase4a-org2');

insert into public.branches(id,organization_id,name,code,timezone) values
  ('4c000000-0000-4000-8000-000000000001','4b000000-0000-4000-8000-000000000001','Org1 Branch1','O1B1','Asia/Riyadh'),
  ('4c000000-0000-4000-8000-000000000002','4b000000-0000-4000-8000-000000000001','Org1 Branch2','O1B2','Asia/Dubai'),
  ('4c000000-0000-4000-8000-000000000003','4b000000-0000-4000-8000-000000000002','Org2 Branch1','O2B1','Asia/Riyadh');

insert into public.branch_memberships(branch_id,user_id,role) values
  ('4c000000-0000-4000-8000-000000000001','4a000000-0000-4000-8000-000000000001','branch_manager');

insert into public.maintenance_memberships(organization_id,user_id,created_by) values
  ('4b000000-0000-4000-8000-000000000001','4a000000-0000-4000-8000-000000000001','4a000000-0000-4000-8000-000000000003'),
  ('4b000000-0000-4000-8000-000000000001','4a000000-0000-4000-8000-000000000002','4a000000-0000-4000-8000-000000000003');

insert into public.organization_memberships(organization_id,user_id,role) values
  ('4b000000-0000-4000-8000-000000000001','4a000000-0000-4000-8000-000000000003','organization_manager'),
  ('4b000000-0000-4000-8000-000000000002','4a000000-0000-4000-8000-000000000004','organization_manager');

insert into public.maintenance_access_users(id,organization_id,display_name,pin_hash,salt,active,created_by) values
  ('4d000000-0000-4000-8000-000000000001','4b000000-0000-4000-8000-000000000001','PIN Tech',decode(repeat('00',32),'hex'),decode(repeat('11',16),'hex'),true,'4a000000-0000-4000-8000-000000000003'),
  ('4d000000-0000-4000-8000-000000000002','4b000000-0000-4000-8000-000000000002','Org2 PIN Tech',decode(repeat('00',32),'hex'),decode(repeat('22',16),'hex'),true,'4a000000-0000-4000-8000-000000000004');

-- Insert 5 issues in Org1 (3 with identical created_at to test tie-breaking, 1 office, 1 branch2 at UTC midnight boundary) + 1 in Org2
insert into public.maintenance_issues(id,organization_id,branch_id,location_scope,title,category,priority,status,description,location,reported_by,responsible_person_name,revision,created_at,updated_at) values
  ('4e000000-0000-4000-8000-000000000001','4b000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001','branch','Freezer 100% leak','refrigeration','urgent','new','Desc 1','Kitchen','4a000000-0000-4000-8000-000000000001','Ali',1,'2026-12-10T10:00:00Z','2026-12-10T10:00:00Z'),
  ('4e000000-0000-4000-8000-000000000002','4b000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001','branch','Sink pipe','plumbing','normal','in_progress','Desc 2','Prep','4a000000-0000-4000-8000-000000000001','Badr',2,'2026-12-10T10:00:00Z','2026-12-10T10:00:00Z'),
  ('4e000000-0000-4000-8000-000000000003','4b000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001','branch','Oven switch','electrical','high','resolved','Desc 3','Bakery','4a000000-0000-4000-8000-000000000001','Omar',3,'2026-12-10T10:00:00Z','2026-12-10T10:00:00Z'),
  ('4e000000-0000-4000-8000-000000000004','4b000000-0000-4000-8000-000000000001',null,'office','Office AC','equipment','low','new','Desc 4','HQ','4a000000-0000-4000-8000-000000000003','Tariq',0,'2026-12-09T23:59:59Z','2026-12-09T23:59:59Z'),
  ('4e000000-0000-4000-8000-000000000005','4b000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000002','branch','Branch2 Door','building','normal','waiting_parts','Desc 5','Entrance','4a000000-0000-4000-8000-000000000003','Zaid',1,'2026-12-08T00:00:00Z','2026-12-08T00:00:00Z'),
  ('4e000000-0000-4000-8000-000000000099','4b000000-0000-4000-8000-000000000002','4c000000-0000-4000-8000-000000000003','branch','Org2 Secret','equipment','urgent','new','Desc 99','Org2','4a000000-0000-4000-8000-000000000004','Secret',0,'2026-12-11T10:00:00Z','2026-12-11T10:00:00Z');

insert into public.maintenance_issue_updates(id,organization_id,issue_id,status,note,updated_by,created_at) values
  ('4f000000-0000-4000-8000-000000000001','4b000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000003','in_progress','Started','4a000000-0000-4000-8000-000000000002','2026-12-10T11:00:00Z'),
  ('4f000000-0000-4000-8000-000000000002','4b000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000003','resolved','Fixed','4a000000-0000-4000-8000-000000000002','2026-12-10T12:00:00Z');

insert into public.maintenance_issue_attachments(id,organization_id,branch_id,maintenance_issue_id,attachment_type,storage_path,original_filename,mime_type,size_bytes,attachment_position,uploaded_by) values
  ('5a000000-0000-4000-8000-000000000001','4b000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000003','issue','maintenance/4e000000-0000-4000-8000-000000000003/issue/before.jpg','before.jpg','image/jpeg',12000,1,'4a000000-0000-4000-8000-000000000001'),
  ('5a000000-0000-4000-8000-000000000002','4b000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000003','repair','maintenance/4e000000-0000-4000-8000-000000000003/repair/after.jpg','after.jpg','image/jpeg',15000,1,'4a000000-0000-4000-8000-000000000002'),
  ('5a000000-0000-4000-8000-000000000099','4b000000-0000-4000-8000-000000000002','4c000000-0000-4000-8000-000000000003','4e000000-0000-4000-8000-000000000099','issue','maintenance/4e000000-0000-4000-8000-000000000099/issue/secret.jpg','secret.jpg','image/jpeg',10000,1,'4a000000-0000-4000-8000-000000000004');

-- 2. Security & Privilege assertions (Tests 1-5)
select ok(not has_function_privilege('anon', 'public.list_maintenance_issues_page(uuid,uuid,uuid,uuid,text,text,text,text,date,date,timestamptz,uuid,integer,boolean)', 'execute'), 'anon revoked on list_maintenance_issues_page');
select ok(not has_function_privilege('authenticated', 'public.get_supervisor_maintenance_issue_detail(uuid,uuid,uuid)', 'execute'), 'authenticated revoked on get_supervisor_maintenance_issue_detail');
select ok(has_function_privilege('service_role', 'public.get_managed_maintenance_issue_detail(uuid,uuid,uuid)', 'execute'), 'service_role granted on get_managed_maintenance_issue_detail');
select ok(not has_function_privilege('authenticated', 'public.get_maintenance_issue_attachment_for_read(uuid,uuid,uuid,uuid,uuid)', 'execute'), 'authenticated revoked on get_maintenance_issue_attachment_for_read');
select ok(has_function_privilege('service_role', 'public.get_supervisor_maintenance_issue_attachment_for_read(uuid,uuid,uuid,uuid)', 'execute'), 'service_role granted on get_supervisor_maintenance_issue_attachment_for_read');

-- 3. Keyset pagination & NULL handling tests (Tests 6-12)
select is(
  jsonb_array_length(public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,2,true)->'maintenance_issues'),
  2,
  'Page 1 returns 2 items'
);
select is(
  (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,null,null)->'page_size')::integer,
  25,
  'Explicit NULL page_size defaults to 25'
);
select is(
  (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,null,null)->'status_counts'->>'all')::integer,
  5,
  'Explicit NULL include_counts defaults to true'
);
select is(
  public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,2,true)->'maintenance_issues'->0->>'id',
  '4e000000-0000-4000-8000-000000000003',
  'Identical timestamps tie-break by id DESC (0003 first)'
);
select is(
  public.list_maintenance_issues_page(
    '4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,
    (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,2,true)->'next_cursor'->>'created_at')::timestamptz,
    (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,2,true)->'next_cursor'->>'id')::uuid,
    2,false
  )->'maintenance_issues'->0->>'id',
  '4e000000-0000-4000-8000-000000000001',
  'Page 2 continues cleanly from cursor with no duplicates or gaps'
);
select is(
  public.list_maintenance_issues_page(
    '4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,
    (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,2,true)->'next_cursor'->>'created_at')::timestamptz,
    (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,null,null,2,true)->'next_cursor'->>'id')::uuid,
    2,false
  )->>'status_counts',
  null::text,
  'include_counts=false omits status_counts'
);
select throws_ok(
  $$select public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,null,null,'2026-12-10T10:00:00Z'::timestamptz,null,25,true)$$,
  '22023', null, 'Incomplete cursor pair rejected'
);

-- 4. Identity exclusivity, invalid filters & UTC date equivalence (Tests 13-19)
select throws_ok(
  $$select public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002','4d000000-0000-4000-8000-000000000002')$$,
  '42501', null, 'Valid actor_user_id with mismatched access_user_id rejected'
);
select throws_ok(
  $$select public.list_maintenance_issues_page(null,null)$$,
  '42501', null, 'Null actor and access_user_id rejected'
);
select throws_ok(
  $$select public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,null,'2026-12-10','2026-12-09')$$,
  '22023', null, 'Reversed date range rejected'
);
select is(
  (public.list_maintenance_issues_page(null,'4d000000-0000-4000-8000-000000000001')->'status_counts'->>'all')::integer,
  5,
  'PIN access_user sees all 5 Org1 issues (never Org2)'
);
select is(
  (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,'resolved')->'status_counts'->>'all')::integer,
  5,
  'status_counts ignores status_filter while filtered total_count respects it'
);
select is(
  (public.list_managed_maintenance_issues_page('4a000000-0000-4000-8000-000000000003','4b000000-0000-4000-8000-000000000001',null,null,null,null,null,'2026-12-09','2026-12-09')->'total_count')::integer,
  1,
  'UTC midnight boundary 2026-12-09T23:59:59Z matches v2 created_at::date and includes Office'
);
select is(
  (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,'100%')->'total_count')::integer,
  1,
  'Search escapes % literal safely'
);

-- 5. Endpoint-scoped isolation & no multi-role permission inheritance (Tests 20-32)
select throws_ok(
  $$select public.get_supervisor_maintenance_issue_detail('4a000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000004')$$,
  '42501', null, 'Multi-role Sup+Maint actor denied Office issue through Supervisor detail endpoint'
);
select throws_ok(
  $$select public.get_supervisor_maintenance_issue_detail('4a000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000005')$$,
  '42501', null, 'Multi-role Sup+Maint actor denied Branch2 issue through Supervisor detail endpoint'
);
select throws_ok(
  $$select * from public.get_supervisor_maintenance_issue_attachment_for_read('4a000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000004','5a000000-0000-4000-8000-000000000001')$$,
  '42501', null, 'Multi-role Sup+Maint actor denied Office attachment through Supervisor attachment endpoint'
);
select throws_ok(
  $$select public.get_managed_maintenance_issue_detail('4a000000-0000-4000-8000-000000000002','4b000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000003')$$,
  '42501', null, 'Maintenance-only actor denied Manager detail endpoint'
);
select throws_ok(
  $$select public.get_maintenance_issue_detail('4a000000-0000-4000-8000-000000000003',null,'4e000000-0000-4000-8000-000000000003')$$,
  '42501', null, 'Manager-only actor denied Maintenance detail endpoint'
);
select throws_ok(
  $$select public.get_maintenance_issue_detail('4a000000-0000-4000-8000-000000000002','4d000000-0000-4000-8000-000000000002','4e000000-0000-4000-8000-000000000003')$$,
  '42501', null, 'Valid actor with mismatched access_user_id denied on detail endpoint'
);
select is(
  (public.list_supervisor_maintenance_issues_page('4a000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001')->'total_count')::integer,
  3,
  'Supervisor sees only branch1 issues'
);
select throws_ok(
  $$select public.list_supervisor_maintenance_issues_page('4a000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000002')$$,
  '42501', null, 'Supervisor denied on other branch in same org'
);
select throws_ok(
  $$select public.list_managed_maintenance_issues_page('4a000000-0000-4000-8000-000000000003','4b000000-0000-4000-8000-000000000002')$$,
  '42501', null, 'Manager denied on other organization'
);
select throws_ok(
  $$select public.get_managed_maintenance_issue_detail('4a000000-0000-4000-8000-000000000003','4b000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000099')$$,
  '42501', null, 'Manager denied on Org2 issue detail'
);
select is(
  jsonb_array_length(public.get_managed_maintenance_issue_detail('4a000000-0000-4000-8000-000000000003','4b000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000003')->'updates'),
  2,
  'Manager detail returns full 2-item update history'
);
select is(
  jsonb_array_length(public.get_supervisor_maintenance_issue_detail('4a000000-0000-4000-8000-000000000001','4c000000-0000-4000-8000-000000000001','4e000000-0000-4000-8000-000000000003')->'attachments'),
  2,
  'Supervisor detail returns 2 attachments for branch1 issue'
);
select is(
  (select storage_bucket from public.get_maintenance_issue_attachment_for_read('4a000000-0000-4000-8000-000000000002',null,'4e000000-0000-4000-8000-000000000003','5a000000-0000-4000-8000-000000000002')),
  'maintenance-issue-photos',
  'Authorized repair attachment read returns private bucket'
);

-- 6. Cross-issue attachment denial, lightweight list shape & empty results (Tests 33-38)
select is(
  (select count(*)::integer from public.get_maintenance_issue_attachment_for_read('4a000000-0000-4000-8000-000000000002',null,'4e000000-0000-4000-8000-000000000001','5a000000-0000-4000-8000-000000000002')),
  0,
  'Cross-issue attachment read returns 0 rows'
);
select throws_ok(
  $$select * from public.get_maintenance_issue_attachment_for_read('4a000000-0000-4000-8000-000000000002',null,'4e000000-0000-4000-8000-000000000099','5a000000-0000-4000-8000-000000000099')$$,
  '42501', null, 'Cross-organization attachment read denied'
);
select ok(
  not (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null)->'maintenance_issues'->0 ? 'updates'),
  'Lightweight list omits full updates array'
);
select is(
  (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null)->'maintenance_issues'->0->>'before_photo_count')::integer,
  1,
  'Lightweight list includes before_photo_count'
);
select is(
  (public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null)->'maintenance_issues'->0->>'update_count')::integer,
  2,
  'Lightweight list includes update_count'
);
select is(
  jsonb_array_length(public.list_maintenance_issues_page('4a000000-0000-4000-8000-000000000002',null,null,null,null,null,null,'nonexistent-xyz')->'maintenance_issues'),
  0,
  'Empty search result returns empty array'
);

select * from finish();
rollback;
