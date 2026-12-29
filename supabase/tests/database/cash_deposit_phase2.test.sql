begin;
select no_plan();

select has_table('public','cash_deposit_batches','Cash deposit batches exist');
select has_table('public','cash_deposit_allocations','Cash deposit allocations exist');
select has_table('public','cash_deposit_evidence','Private evidence metadata exists');
select has_table('public','cash_deposit_audit_events','Immutable audit exists');
select ok((select not public from storage.buckets where id='cash-deposit-evidence'),
 'Evidence bucket is private');
select ok(not has_table_privilege('anon','public.cash_deposit_batches','INSERT'),
 'Browser cannot insert deposits');
select ok(not has_table_privilege('authenticated','public.cash_deposit_allocations','UPDATE'),
 'Browser cannot mutate allocations');
select ok(has_function_privilege('service_role',
 'public.submit_branch_cash_deposit(uuid,uuid,date,date,date,uuid,uuid,text,jsonb)','EXECUTE'),
 'Service role can submit');
select ok(not has_function_privilege('authenticated',
 'public.submit_branch_cash_deposit(uuid,uuid,date,date,date,uuid,uuid,text,jsonb)','EXECUTE'),
 'Browser cannot submit RPC directly');

insert into auth.users(instance_id,id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
values
('00000000-0000-0000-0000-000000000000','a1000000-0000-4000-8000-000000000001','authenticated','authenticated','deposit-supervisor@example.invalid','{}','{}',now(),now()),
('00000000-0000-0000-0000-000000000000','a1000000-0000-4000-8000-000000000002','authenticated','authenticated','deposit-manager@example.invalid','{}','{}',now(),now()),
('00000000-0000-0000-0000-000000000000','a1000000-0000-4000-8000-000000000003','authenticated','authenticated','deposit-outsider@example.invalid','{}','{}',now(),now());
update public.profiles set full_name='Deposit Test',must_change_password=false
where id::text like 'a1000000-%';
insert into public.organizations(id,name,slug) values
('a2000000-0000-4000-8000-000000000001','Deposit Org','deposit-org'),
('a2000000-0000-4000-8000-000000000002','Other Deposit Org','other-deposit-org');
insert into public.branches(id,organization_id,name,code,timezone,country_code) values
('a3000000-0000-4000-8000-000000000001','a2000000-0000-4000-8000-000000000001','Deposit Branch','DEP','Asia/Riyadh','SA'),
('a3000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000002','Outside Branch','OUT','Asia/Riyadh','SA');
insert into public.branch_memberships(branch_id,user_id,role) values
('a3000000-0000-4000-8000-000000000001','a1000000-0000-4000-8000-000000000001','branch_manager');
insert into public.organization_memberships(organization_id,user_id,role) values
('a2000000-0000-4000-8000-000000000001','a1000000-0000-4000-8000-000000000002','organization_manager');

select lives_ok(format($$select public.save_sales_tracking_draft('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',0,'closing_shift','[{"entry_date":"%s","actual_cash":"10.25","actual_credit":"0","pos_cash":"10.25","pos_credit":"0","online_delivery":"0"}]','[{"entry_date":"%s","remaining_cash":"999","denom_1":1}]')$$,
 private.phase4a_business_date('Asia/Riyadh')-1,private.phase4a_business_date('Asia/Riyadh')-1,private.phase4a_business_date('Asia/Riyadh')-1),'First source draft saves');
select lives_ok(format($$select public.submit_sales_tracking('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',1,'a5000000-0000-4000-8000-000000000001',repeat('a',64))$$,
 private.phase4a_business_date('Asia/Riyadh')-1),'First source submits');
select is((public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-1,private.phase4a_business_date('Asia/Riyadh')-1)->>'required_cash_sar')::numeric,10.25::numeric,
 'Required cash uses actual_cash, not remaining_cash');
select throws_ok($$select public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000002','a3000000-0000-4000-8000-000000000001',current_date,current_date)$$,'42501','cash deposit access denied','Manager cannot preview as Supervisor');
select throws_ok($$select public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000003','a3000000-0000-4000-8000-000000000001',current_date,current_date)$$,'42501','cash deposit access denied','Cross-org preview denied');
select throws_ok($$select public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',current_date-31,current_date)$$,'22023','invalid cash deposit date range','31-day maximum enforced');

insert into storage.objects(bucket_id,name,metadata) values
('cash-deposit-evidence','a2000000-0000-4000-8000-000000000001/a3000000-0000-4000-8000-000000000001/cash-deposits/a6000000-0000-4000-8000-000000000001/a7000000-0000-4000-8000-000000000001.jpg','{"mimetype":"image/jpeg","size":100}');
select lives_ok(format($$select public.submit_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s','%s','%s','a6000000-0000-4000-8000-000000000001','a8000000-0000-4000-8000-000000000001','%s',%L::jsonb)$$,
 private.phase4a_business_date('Asia/Riyadh')-1,private.phase4a_business_date('Asia/Riyadh')-1,
 private.phase4a_business_date('Asia/Riyadh'),
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-1,private.phase4a_business_date('Asia/Riyadh')-1)->>'preview_token',
 jsonb_build_object('id','a7000000-0000-4000-8000-000000000001','storage_path','a2000000-0000-4000-8000-000000000001/a3000000-0000-4000-8000-000000000001/cash-deposits/a6000000-0000-4000-8000-000000000001/a7000000-0000-4000-8000-000000000001.jpg','mime_type','image/jpeg','size_bytes',100,'original_filename','deposit.jpg')::text),
 'Positive cash deposits with scoped evidence');
select is((select amount_sar from public.cash_deposit_batches where id='a6000000-0000-4000-8000-000000000001'),10.25::numeric,
 'Recorded amount has exact two-decimal SAR precision');
select is((select count(*) from public.cash_deposit_allocations),1::bigint,'One date allocated once');
select is((public.get_managed_cash_deposit_monthly_summary('a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',date_trunc('month',private.phase4a_business_date('Asia/Riyadh')-1)::date,null)->>'deposited_sar')::numeric,10.25::numeric,
 'Manager monthly sales-date deposited sum is exact');
select is((public.list_managed_cash_deposits('a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',null,current_date-7,current_date,10,0)->>'total_count')::bigint,1::bigint,
 'Manager history includes recorded batch');
select throws_ok($$update public.cash_deposit_batches set amount_sar=1 where id='a6000000-0000-4000-8000-000000000001'$$,'55000','recorded cash deposit is immutable','Recorded batch cannot change');
select throws_ok($$delete from public.cash_deposit_evidence where batch_id='a6000000-0000-4000-8000-000000000001'$$,'55000','recorded cash deposit is immutable','Evidence metadata cannot be removed');
select throws_ok($$delete from storage.objects where bucket_id='cash-deposit-evidence'$$);
select ok((select count(*)=1 from public.cash_deposit_audit_events),'Submission audit is recorded once');


select is((public.submit_branch_cash_deposit(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 b.sales_date_from,b.sales_date_to,b.actual_deposit_date,b.id,b.idempotency_key,b.preview_token,
 jsonb_build_object('id',e.id,'storage_path',e.storage_path,'mime_type',e.mime_type,
  'size_bytes',e.size_bytes,'original_filename',e.original_filename))->>'idempotent_replay')::boolean,
 true,'Exact submission replay is idempotent')
from public.cash_deposit_batches b join public.cash_deposit_evidence e on e.batch_id=b.id
where b.id='a6000000-0000-4000-8000-000000000001';
select throws_ok(format($$select public.submit_branch_cash_deposit(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s','%s','%s','a6000000-0000-4000-8000-000000000099',
 'a8000000-0000-4000-8000-000000000099','%s',null)$$,
 b.sales_date_from,b.sales_date_to,b.actual_deposit_date,b.preview_token),
 'PT409','cash deposit preview changed','Overlapping stale preview is rejected')
from public.cash_deposit_batches b where b.id='a6000000-0000-4000-8000-000000000001';
select lives_ok(format($$select public.save_sales_tracking_draft('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',0,'closing_shift','[{"entry_date":"%s","actual_cash":"5.00","actual_credit":"0","pos_cash":"5.00","pos_credit":"0","online_delivery":"0"}]','[{"entry_date":"%s","remaining_cash":"0"}]')$$,
 private.phase4a_business_date('Asia/Riyadh')-2,private.phase4a_business_date('Asia/Riyadh')-2,private.phase4a_business_date('Asia/Riyadh')-2),'Second date draft saves');
select lives_ok(format($$select public.submit_sales_tracking('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',1,'a5000000-0000-4000-8000-000000000002',repeat('b',64))$$,
 private.phase4a_business_date('Asia/Riyadh')-2),'Second date submits');
select lives_ok(format($$select public.save_sales_tracking_draft('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',0,'closing_shift','[{"entry_date":"%s","actual_cash":"7.25","actual_credit":"0","pos_cash":"7.25","pos_credit":"0","online_delivery":"0"}]','[{"entry_date":"%s","remaining_cash":"0"}]')$$,
 private.phase4a_business_date('Asia/Riyadh')-3,private.phase4a_business_date('Asia/Riyadh')-3,private.phase4a_business_date('Asia/Riyadh')-3),'Third date draft saves');
select lives_ok(format($$select public.submit_sales_tracking('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',1,'a5000000-0000-4000-8000-000000000003',repeat('c',64))$$,
 private.phase4a_business_date('Asia/Riyadh')-3),'Third date submits');
select is((public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-3,private.phase4a_business_date('Asia/Riyadh')-1)->>'required_cash_sar')::numeric,12.25::numeric,
 'Overlapping range excludes the already deposited date');
select throws_ok(format($$select public.submit_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s','%s','%s','a6000000-0000-4000-8000-000000000002','a8000000-0000-4000-8000-000000000002','%s',null)$$,
 private.phase4a_business_date('Asia/Riyadh')-3,private.phase4a_business_date('Asia/Riyadh')-1,private.phase4a_business_date('Asia/Riyadh'),
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-3,private.phase4a_business_date('Asia/Riyadh')-1)->>'preview_token'),
 '22023','invalid cash deposit evidence','Positive multi-date deposit requires a photo');
insert into storage.objects(bucket_id,name,metadata) values
('cash-deposit-evidence','a2000000-0000-4000-8000-000000000001/a3000000-0000-4000-8000-000000000001/cash-deposits/a6000000-0000-4000-8000-000000000002/a7000000-0000-4000-8000-000000000002.jpg','{"mimetype":"image/jpeg","size":100}');
select lives_ok(format($$select public.submit_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s','%s','%s','a6000000-0000-4000-8000-000000000002','a8000000-0000-4000-8000-000000000002','%s',%L::jsonb)$$,
 private.phase4a_business_date('Asia/Riyadh')-3,private.phase4a_business_date('Asia/Riyadh')-1,private.phase4a_business_date('Asia/Riyadh'),
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-3,private.phase4a_business_date('Asia/Riyadh')-1)->>'preview_token',
 jsonb_build_object('id','a7000000-0000-4000-8000-000000000002','storage_path','a2000000-0000-4000-8000-000000000001/a3000000-0000-4000-8000-000000000001/cash-deposits/a6000000-0000-4000-8000-000000000002/a7000000-0000-4000-8000-000000000002.jpg','mime_type','image/jpeg','size_bytes',100,'original_filename','deposit2.jpg')::text),
 'Multi-date submission succeeds with exact photo path');
select is((select count(*) from public.cash_deposit_allocations),3::bigint,
 'Overlapping date was not allocated twice');
select is((select amount_sar from public.cash_deposit_batches where id='a6000000-0000-4000-8000-000000000002'),12.25::numeric,
 'Multi-date amount is exact');
select throws_ok($$select public.list_managed_cash_deposits('a1000000-0000-4000-8000-000000000001','a2000000-0000-4000-8000-000000000001',null,current_date-7,current_date,10,0)$$,
 '42501','cash deposit access denied','Supervisor cannot read Manager history');
select throws_ok($$select public.list_managed_cash_deposits('a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000002',null,current_date-7,current_date,10,0)$$,
 '42501','cash deposit access denied','Manager cannot cross organizations');
select is((public.list_managed_cash_deposits('a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',null,current_date-7,current_date,1,1)->>'total_count')::bigint,2::bigint,
 'Manager history pagination retains full count');
select is(private.phase4a_business_date_at('Asia/Riyadh','2026-01-01 00:30:00+00'::timestamptz),date '2025-12-31',
 'Branch-local 04:00 cutoff preserves prior business date');


select lives_ok(format($$select public.save_sales_tracking_draft('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',0,'closing_shift','[{"entry_date":"%s","actual_cash":"0","actual_credit":"0","pos_cash":"0","pos_credit":"0","online_delivery":"0"}]','[{"entry_date":"%s","remaining_cash":"100"}]')$$,
 private.phase4a_business_date('Asia/Riyadh')-4,private.phase4a_business_date('Asia/Riyadh')-4,private.phase4a_business_date('Asia/Riyadh')-4),'Zero-cash source saves');
select lives_ok(format($$select public.submit_sales_tracking('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',1,'a5000000-0000-4000-8000-000000000004',repeat('d',64))$$,
 private.phase4a_business_date('Asia/Riyadh')-4),'Zero-cash source submits');
select is((public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-4,private.phase4a_business_date('Asia/Riyadh')-4)->>'required_cash_sar')::numeric,0::numeric,
 'Submitted zero Actual Cash requires no deposit despite positive remaining_cash');
select throws_ok(format($$select public.submit_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s','%s','%s','a6000000-0000-4000-8000-000000000004','a8000000-0000-4000-8000-000000000004','%s',null)$$,
 private.phase4a_business_date('Asia/Riyadh')-4,private.phase4a_business_date('Asia/Riyadh')-4,private.phase4a_business_date('Asia/Riyadh'),
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-4,private.phase4a_business_date('Asia/Riyadh')-4)->>'preview_token'),
 '22023','no positive cash deposit outstanding','Zero source cannot create deposit');
select lives_ok(format($$select public.save_sales_tracking_draft('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',0,'closing_shift','[{"entry_date":"%s","actual_cash":"8","actual_credit":"0","pos_cash":"8","pos_credit":"0","online_delivery":"0"}]','[{"entry_date":"%s","remaining_cash":"0"}]')$$,
 private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5),'Unsubmitted draft saves');
select is(public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5)->>'blocked_dates','1',
 'Unsubmitted draft is blocked, not zero');
select is(public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-6,private.phase4a_business_date('Asia/Riyadh')-6)->>'blocked_dates','1',
 'Missing source is blocked, not zero');
select throws_ok(format($$select public.submit_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s','%s','%s','a6000000-0000-4000-8000-000000000005','a8000000-0000-4000-8000-000000000005','%s',null)$$,
 private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh'),
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5)->>'preview_token'),
 '22023','cash deposit requires submitted SAR sales reports','Draft source cannot be deposited');
select lives_ok(format($$select public.submit_sales_tracking('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001','%s',1,'a5000000-0000-4000-8000-000000000005',repeat('e',64))$$,
 private.phase4a_business_date('Asia/Riyadh')-5),'Previously draft source submits');
insert into public.branch_closures(organization_id,branch_id,start_business_date,end_business_date,
 created_by_user_id,updated_by_user_id,reason)
values('a2000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5,
 'a1000000-0000-4000-8000-000000000001','a1000000-0000-4000-8000-000000000001','Closed');
update public.branches set sales_tracking_percentage_included=false
where id='a3000000-0000-4000-8000-000000000001';
select is((public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5)->>'required_cash_sar')::numeric,8::numeric,
 'Submitted cash remains payable on closed and exempt date');
select ok((public.get_cash_deposit_evidence('a1000000-0000-4000-8000-000000000002','a6000000-0000-4000-8000-000000000001')->>'storage_path') like '%cash-deposits%',
 'Manager receives scoped private evidence path');
select throws_ok($$select public.get_cash_deposit_evidence('a1000000-0000-4000-8000-000000000003','a6000000-0000-4000-8000-000000000001')$$,
 '42501','cash deposit evidence denied','Cross-org evidence retrieval denied');

select is((select review_status from public.sales_tracking_reports
 where id=(select source_report_id from public.cash_deposit_allocations
  where batch_id='a6000000-0000-4000-8000-000000000001')),'none',
 'Deposit submission does not alter Need Review');
select lives_ok(format($$select public.set_managed_sales_tracking_review_status(
 'a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',
 '%s',0,'needs_review')$$,(select source_report_id from public.cash_deposit_allocations
 where batch_id='a6000000-0000-4000-8000-000000000001')),
 'Manager can request source correction after deposit');
select lives_ok(format($$select public.start_sales_tracking_correction(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s',1)$$,(select source_report_id from public.cash_deposit_allocations
 where batch_id='a6000000-0000-4000-8000-000000000001')),
 'Supervisor can start source correction after deposit');
select lives_ok(format($$select public.save_sales_tracking_correction(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s',1,'closing_shift','[{"entry_date":"%s","actual_cash":"11.25","actual_credit":"0","pos_cash":"11.25","pos_credit":"0","online_delivery":"0"}]',
 '[{"entry_date":"%s","remaining_cash":"0"}]')$$,
 (select open_correction_report_id from public.sales_tracking_report_cases where id=(select case_id
  from public.cash_deposit_allocations where batch_id='a6000000-0000-4000-8000-000000000001')),
 private.phase4a_business_date('Asia/Riyadh')-1,private.phase4a_business_date('Asia/Riyadh')-1),
 'Correction saves new actual_cash without changing deposit');
select lives_ok(format($$select public.submit_sales_tracking_correction(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s',2,'a9000000-0000-4000-8000-000000000001',repeat('f',64))$$,
 (select open_correction_report_id from public.sales_tracking_report_cases where id=(select case_id
  from public.cash_deposit_allocations where batch_id='a6000000-0000-4000-8000-000000000001'))),
 'Corrected authoritative source submits');
select is((public.get_managed_cash_deposit_monthly_summary(
 'a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh')-1)::date,null)->>'discrepancy_sar')::numeric,1::numeric,
 'Later source correction appears as discrepancy');
select is((select amount_sar from public.cash_deposit_allocations
 where batch_id='a6000000-0000-4000-8000-000000000001'),10.25::numeric,
 'Recorded allocation remains immutable after correction');


select is((public.get_managed_cash_deposit_monthly_summary(
 'a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date,null)->>'transaction_date_deposited_sar')::numeric,
 22.50::numeric,'Transaction-date reporting counts each batch once');
select is((public.get_managed_cash_deposit_monthly_summary(
 'a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date,null)->>'outstanding_sar')::numeric,
 9::numeric,'Sales-date outstanding includes corrected amount and undeposited source');
select throws_ok(format($$select public.submit_branch_cash_deposit(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s','%s','%s','a6000000-0000-4000-8000-000000000006',
 'a8000000-0000-4000-8000-000000000006','%s',
 '{"id":"a7000000-0000-4000-8000-000000000006","storage_path":"a2000000-0000-4000-8000-000000000002/a3000000-0000-4000-8000-000000000002/cash-deposits/forged.jpg","mime_type":"image/jpeg","size_bytes":100,"original_filename":"bad.jpg"}'::jsonb)$$,
 private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh'),
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001',
 'a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh')-5)->>'preview_token'),
 '22023','cash deposit evidence object missing or path invalid',
 'Cross-tenant forged evidence path cannot be linked');


select throws_ok(format($$select public.submit_branch_cash_deposit(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s','%s','%s','a6000000-0000-4000-8000-000000000007',
 'a8000000-0000-4000-8000-000000000007','%s',null)$$,
 private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh')-6,
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001',
 'a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh')-5)->>'preview_token'),
 '22023','invalid cash deposit submission','Transaction date before sales date is rejected');
select throws_ok(format($$select public.submit_branch_cash_deposit(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s','%s','%s','a6000000-0000-4000-8000-000000000008',
 'a8000000-0000-4000-8000-000000000008','%s',null)$$,
 private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh')+1,
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001',
 'a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh')-5)->>'preview_token'),
 '22023','invalid cash deposit submission','Future transaction date is rejected');
select lives_ok(format($$select public.set_managed_sales_tracking_review_status(
 'a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',
 '%s',2,'needs_review')$$,(select authoritative_report_id from public.sales_tracking_report_cases
 where id=(select case_id from public.cash_deposit_allocations
 where batch_id='a6000000-0000-4000-8000-000000000001'))),
 'Manager starts second correction cycle');
select lives_ok(format($$select public.start_sales_tracking_correction(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s',3)$$,(select authoritative_report_id from public.sales_tracking_report_cases
 where id=(select case_id from public.cash_deposit_allocations
 where batch_id='a6000000-0000-4000-8000-000000000001'))),
 'Supervisor starts second correction');
select lives_ok(format($$select public.save_sales_tracking_correction(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s',1,'closing_shift','[{"entry_date":"%s","actual_cash":"9.25","actual_credit":"0","pos_cash":"9.25","pos_credit":"0","online_delivery":"0"}]',
 '[{"entry_date":"%s","remaining_cash":"0"}]')$$,
 (select open_correction_report_id from public.sales_tracking_report_cases where id=(select case_id
  from public.cash_deposit_allocations where batch_id='a6000000-0000-4000-8000-000000000001')),
 private.phase4a_business_date('Asia/Riyadh')-1,private.phase4a_business_date('Asia/Riyadh')-1),
 'Second correction saves lower actual_cash');
select lives_ok(format($$select public.submit_sales_tracking_correction(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s',2,'a9000000-0000-4000-8000-000000000002',repeat('e',64))$$,
 (select open_correction_report_id from public.sales_tracking_report_cases where id=(select case_id
  from public.cash_deposit_allocations where batch_id='a6000000-0000-4000-8000-000000000001'))),
 'Second corrected authority submits');
select is((public.get_managed_cash_deposit_monthly_summary(
 'a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date,null)->>'excess_sar')::numeric,1::numeric,
 'Lower corrected cash is reported as excess');
select is((public.get_managed_cash_deposit_monthly_summary(
 'a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date,null)->>'outstanding_sar')::numeric,8::numeric,
 'Excess on one date does not cancel another date outstanding');
select is((public.list_managed_cash_deposits('a1000000-0000-4000-8000-000000000002',
 'a2000000-0000-4000-8000-000000000001',null,current_date-7,current_date,10,0)
 ->'items'->1->>'excess_sar')::numeric,1::numeric,
 'Historical batch exposes correction excess without changing evidence');


select ok((public.get_cash_deposit_evidence('a1000000-0000-4000-8000-000000000001',
 'a6000000-0000-4000-8000-000000000001')->>'bucket_id')='cash-deposit-evidence',
 'Authorized Supervisor can retrieve own scoped evidence');
select throws_ok(format($$select public.submit_branch_cash_deposit(
 'a1000000-0000-4000-8000-000000000002','a3000000-0000-4000-8000-000000000001',
 '%s','%s','%s','a6000000-0000-4000-8000-000000000009',
 'a8000000-0000-4000-8000-000000000009','%s',null)$$,
 private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh'),
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001',
 'a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh')-5)->>'preview_token'),
 '42501','cash deposit access denied','Manager cannot submit as Supervisor');
select throws_ok(format($$select public.submit_branch_cash_deposit(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s','%s','%s','a6000000-0000-4000-8000-000000000010',
 'a8000000-0000-4000-8000-000000000010','%s',
 %L::jsonb)$$,
 private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh'),
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001',
 'a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh')-5)->>'preview_token',
 jsonb_build_object('id','a7000000-0000-4000-8000-000000000001',
 'storage_path','a2000000-0000-4000-8000-000000000001/a3000000-0000-4000-8000-000000000001/cash-deposits/a6000000-0000-4000-8000-000000000001/a7000000-0000-4000-8000-000000000001.jpg',
 'mime_type','image/jpeg','size_bytes',100,'original_filename','reuse.jpg')::text),
 '22023','cash deposit evidence object missing or path invalid',
 'Recorded evidence path cannot be reused for another batch');
insert into storage.objects(bucket_id,name,metadata) values
('cash-deposit-evidence','a2000000-0000-4000-8000-000000000001/a3000000-0000-4000-8000-000000000001/cash-deposits/a6000000-0000-4000-8000-000000000013/a7000000-0000-4000-8000-000000000013.jpg',
 '{"mimetype":"image/jpeg","size":200}');
select throws_ok(format($$select public.submit_branch_cash_deposit(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s','%s','%s','a6000000-0000-4000-8000-000000000013',
 'a8000000-0000-4000-8000-000000000013','%s',%L::jsonb)$$,
 private.phase4a_business_date('Asia/Riyadh')-5,private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh'),
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001',
 'a3000000-0000-4000-8000-000000000001',private.phase4a_business_date('Asia/Riyadh')-5,
 private.phase4a_business_date('Asia/Riyadh')-5)->>'preview_token',
 jsonb_build_object('id','a7000000-0000-4000-8000-000000000013',
 'storage_path','a2000000-0000-4000-8000-000000000001/a3000000-0000-4000-8000-000000000001/cash-deposits/a6000000-0000-4000-8000-000000000013/a7000000-0000-4000-8000-000000000013.jpg',
 'mime_type','image/jpeg','size_bytes',100,'original_filename','size.jpg')::text),
 '22023','cash deposit evidence object missing or metadata mismatch',
 'Object byte size must match submitted evidence metadata');
select lives_ok(format($$select public.save_sales_tracking_draft(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s',0,'closing_shift','[{"entry_date":"%s","actual_cash":"3","actual_credit":"0","pos_cash":"3","pos_credit":"0","online_delivery":"0"}]',
 '[{"entry_date":"%s","remaining_cash":"0"}]')$$,
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date-1,
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date-1,
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date-1),
 'Prior-month Sales source saves');
select lives_ok(format($$select public.submit_sales_tracking(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s',1,'a5000000-0000-4000-8000-000000000014',repeat('a',64))$$,
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date-1),
 'Prior-month Sales source submits');
insert into storage.objects(bucket_id,name,metadata) values
('cash-deposit-evidence','a2000000-0000-4000-8000-000000000001/a3000000-0000-4000-8000-000000000001/cash-deposits/a6000000-0000-4000-8000-000000000014/a7000000-0000-4000-8000-000000000014.jpg',
 '{"mimetype":"image/jpeg","size":100}');
select lives_ok(format($$select public.submit_branch_cash_deposit(
 'a1000000-0000-4000-8000-000000000001','a3000000-0000-4000-8000-000000000001',
 '%s','%s','%s','a6000000-0000-4000-8000-000000000014',
 'a8000000-0000-4000-8000-000000000014','%s',%L::jsonb)$$,
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date-1,
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date-1,
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date,
 public.preview_branch_cash_deposit('a1000000-0000-4000-8000-000000000001',
 'a3000000-0000-4000-8000-000000000001',
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date-1,
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date-1)->>'preview_token',
 jsonb_build_object('id','a7000000-0000-4000-8000-000000000014',
 'storage_path','a2000000-0000-4000-8000-000000000001/a3000000-0000-4000-8000-000000000001/cash-deposits/a6000000-0000-4000-8000-000000000014/a7000000-0000-4000-8000-000000000014.jpg',
 'mime_type','image/jpeg','size_bytes',100,'original_filename','month.jpg')::text),
 'Prior-month sales deposited in current transaction month');
select is((public.get_managed_cash_deposit_monthly_summary(
 'a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',
 (date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))-interval '1 month')::date,null)
 ->>'deposited_sar')::numeric,3::numeric,
 'Sales month attributes deposit to prior-month business date');
select is((public.get_managed_cash_deposit_monthly_summary(
 'a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',
 date_trunc('month',private.phase4a_business_date('Asia/Riyadh'))::date,null)
 ->>'transaction_date_deposited_sar')::numeric,25.50::numeric,
 'Transaction month counts prior-month sales deposit only in actual deposit month');

update public.branches set active=false where id='a3000000-0000-4000-8000-000000000001';
select is((public.list_managed_cash_deposits('a1000000-0000-4000-8000-000000000002','a2000000-0000-4000-8000-000000000001',null,current_date-7,current_date,10,0)->>'total_count')::bigint,2::bigint,
 'Manager history remains visible for inactive branch');

select * from finish();
rollback;
