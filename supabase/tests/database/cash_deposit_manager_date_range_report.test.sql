begin;
select no_plan();

-- 1. Privilege and security checks
select ok(
  has_function_privilege(
    'service_role',
    'public.get_managed_cash_deposit_date_range_report(uuid,uuid,date,date,uuid,text,integer,integer)',
    'EXECUTE'
  ),
  'service_role can execute get_managed_cash_deposit_date_range_report'
);
select ok(
  not has_function_privilege(
    'authenticated',
    'public.get_managed_cash_deposit_date_range_report(uuid,uuid,date,date,uuid,text,integer,integer)',
    'EXECUTE'
  ),
  'authenticated cannot execute get_managed_cash_deposit_date_range_report'
);
select ok(
  not has_function_privilege(
    'anon',
    'public.get_managed_cash_deposit_date_range_report(uuid,uuid,date,date,uuid,text,integer,integer)',
    'EXECUTE'
  ),
  'anon cannot execute get_managed_cash_deposit_date_range_report'
);

-- 2. Seed isolated orgs, active + inactive branches, manager, supervisor, outsider
insert into auth.users(instance_id,id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
values
('00000000-0000-4000-8000-000000000000','b1000000-0000-4000-8000-000000000001','authenticated','authenticated','dr-sup@example.invalid','{}','{}',now(),now()),
('00000000-0000-4000-8000-000000000000','b1000000-0000-4000-8000-000000000002','authenticated','authenticated','dr-mgr@example.invalid','{}','{}',now(),now()),
('00000000-0000-4000-8000-000000000000','b1000000-0000-4000-8000-000000000003','authenticated','authenticated','dr-other-mgr@example.invalid','{}','{}',now(),now());

update public.profiles set full_name = 'DateRange Tester', must_change_password = false
where id::text like 'b1000000-%';

insert into public.organizations(id,name,slug) values
('b2000000-0000-4000-8000-000000000001','DateRange Org','daterange-org'),
('b2000000-0000-4000-8000-000000000002','Other DateRange Org','other-daterange-org');

insert into public.branches(id,organization_id,name,code,timezone,country_code,active) values
('b3000000-0000-4000-8000-000000000001','b2000000-0000-4000-8000-000000000001','Active Branch','ACT1','Asia/Riyadh','SA',true),
('b3000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001','Closed Historical Branch','OLD1','Asia/Riyadh','SA',true),
('b3000000-0000-4000-8000-000000000003','b2000000-0000-4000-8000-000000000002','Other Org Branch','OTH1','Asia/Riyadh','SA',true);

insert into public.branch_memberships(branch_id,user_id,role) values
('b3000000-0000-4000-8000-000000000001','b1000000-0000-4000-8000-000000000001','branch_manager'),
('b3000000-0000-4000-8000-000000000002','b1000000-0000-4000-8000-000000000001','branch_manager');

insert into public.organization_memberships(organization_id,user_id,role) values
('b2000000-0000-4000-8000-000000000001','b1000000-0000-4000-8000-000000000002','organization_manager'),
('b2000000-0000-4000-8000-000000000002','b1000000-0000-4000-8000-000000000003','organization_manager');

-- Build 4 sales dates inside the current Riyadh month (using relative dates safe across any day of month)
do $$
declare
  v_today date := private.phase4a_business_date('Asia/Riyadh');
  v_d1 date := date_trunc('month', v_today)::date;
  v_d2 date := date_trunc('month', v_today)::date + 1;
  v_d3 date := date_trunc('month', v_today)::date + 2;
  v_d4 date := date_trunc('month', v_today)::date + 3;
  v_sup uuid := 'b1000000-0000-4000-8000-000000000001';
  v_b1 uuid := 'b3000000-0000-4000-8000-000000000001';
  v_b2 uuid := 'b3000000-0000-4000-8000-000000000002';
  v_org uuid := 'b2000000-0000-4000-8000-000000000001';
  v_tok text;
  v_r2 uuid;
  v_r3 uuid;
begin
  -- Date 1 (Active Branch): 100.50 SAR, exact deposit (remaining_cash = 9999 must be ignored)
  perform public.save_sales_tracking_draft(v_sup, v_b1, v_d1, 0, 'closing_shift',
    format('[{"entry_date":"%s","actual_cash":"100.50","actual_credit":"0","pos_cash":"100.50","pos_credit":"0","online_delivery":"0"}]', v_d1)::jsonb,
    format('[{"entry_date":"%s","remaining_cash":"9999.00","denom_1":1}]', v_d1)::jsonb);
  perform public.submit_sales_tracking(v_sup, v_b1, v_d1, 1, 'b5000000-0000-4000-8000-000000000001', repeat('1', 64));

  -- Date 2 (Active Branch): initially 100.00 SAR, deposited, then corrected UP to 130.25 SAR (under_deposited: outstanding=30.25, discrepancy=+30.25)
  perform public.save_sales_tracking_draft(v_sup, v_b1, v_d2, 0, 'closing_shift',
    format('[{"entry_date":"%s","actual_cash":"100.00","actual_credit":"0","pos_cash":"100.00","pos_credit":"0","online_delivery":"0"}]', v_d2)::jsonb,
    format('[{"entry_date":"%s","remaining_cash":"8888.00","denom_1":1}]', v_d2)::jsonb);
  perform public.submit_sales_tracking(v_sup, v_b1, v_d2, 1, 'b5000000-0000-4000-8000-000000000002', repeat('2', 64));

  -- Date 3 (Active Branch): initially 200.00 SAR, deposited, then corrected DOWN to 150.75 SAR (over_deposited: excess=49.25, discrepancy=-49.25)
  perform public.save_sales_tracking_draft(v_sup, v_b1, v_d3, 0, 'closing_shift',
    format('[{"entry_date":"%s","actual_cash":"200.00","actual_credit":"0","pos_cash":"200.00","pos_credit":"0","online_delivery":"0"}]', v_d3)::jsonb,
    format('[{"entry_date":"%s","remaining_cash":"7777.00","denom_1":1}]', v_d3)::jsonb);
  perform public.submit_sales_tracking(v_sup, v_b1, v_d3, 1, 'b5000000-0000-4000-8000-000000000003', repeat('3', 64));

  -- Date 4 (Historical Branch that will be deactivated): 75.50 SAR, NO deposit (unpaid: outstanding=75.50)
  perform public.save_sales_tracking_draft(v_sup, v_b2, v_d4, 0, 'closing_shift',
    format('[{"entry_date":"%s","actual_cash":"75.50","actual_credit":"0","pos_cash":"75.50","pos_credit":"0","online_delivery":"0"}]', v_d4)::jsonb,
    format('[{"entry_date":"%s","remaining_cash":"6666.00","denom_1":1}]', v_d4)::jsonb);
  perform public.submit_sales_tracking(v_sup, v_b2, v_d4, 1, 'b5000000-0000-4000-8000-000000000004', repeat('4', 64));

  -- Deposit Date 1..3 for Active Branch (total deposited = 100.50 + 100.00 + 200.00 = 400.50)
  insert into storage.objects(bucket_id,name,metadata) values
  ('cash-deposit-evidence', v_org || '/' || v_b1 || '/cash-deposits/b6000000-0000-4000-8000-000000000001/b7000000-0000-4000-8000-000000000001.jpg', '{"mimetype":"image/jpeg","size":100}');
  v_tok := public.preview_branch_cash_deposit(v_sup, v_b1, v_d1, v_d3) ->> 'preview_token';
  perform public.submit_branch_cash_deposit(
    v_sup, v_b1, v_d1, v_d3, v_d3,
    'b6000000-0000-4000-8000-000000000001',
    'b8000000-0000-4000-8000-000000000001',
    v_tok,
    jsonb_build_object(
      'id', 'b7000000-0000-4000-8000-000000000001',
      'storage_path', v_org || '/' || v_b1 || '/cash-deposits/b6000000-0000-4000-8000-000000000001/b7000000-0000-4000-8000-000000000001.jpg',
      'mime_type', 'image/jpeg',
      'size_bytes', 100,
      'original_filename', 'batch1.jpg'
    )
  );

  -- Simulate authoritative correction via real Sales Tracking correction workflow:
  -- Date 2 (+30.25 -> 130.25) and Date 3 (-49.25 -> 150.75)
  select authoritative_report_id into v_r2 from public.sales_tracking_report_cases where branch_id = v_b1 and business_date = v_d2;
  perform public.set_managed_sales_tracking_review_status('b1000000-0000-4000-8000-000000000002', v_org, v_r2, 0, 'needs_review');
  perform public.start_sales_tracking_correction(v_sup, v_b1, v_r2, 1);
  select open_correction_report_id into v_r2 from public.sales_tracking_report_cases where branch_id = v_b1 and business_date = v_d2;
  perform public.save_sales_tracking_correction(v_sup, v_b1, v_r2, 1, 'closing_shift',
    format('[{"entry_date":"%s","actual_cash":"130.25","actual_credit":"0","pos_cash":"130.25","pos_credit":"0","online_delivery":"0"}]', v_d2)::jsonb,
    format('[{"entry_date":"%s","remaining_cash":"0"}]', v_d2)::jsonb);
  perform public.submit_sales_tracking_correction(v_sup, v_b1, v_r2, 2, 'b9000000-0000-4000-8000-000000000002', repeat('a', 64));

  select authoritative_report_id into v_r3 from public.sales_tracking_report_cases where branch_id = v_b1 and business_date = v_d3;
  perform public.set_managed_sales_tracking_review_status('b1000000-0000-4000-8000-000000000002', v_org, v_r3, 0, 'needs_review');
  perform public.start_sales_tracking_correction(v_sup, v_b1, v_r3, 1);
  select open_correction_report_id into v_r3 from public.sales_tracking_report_cases where branch_id = v_b1 and business_date = v_d3;
  perform public.save_sales_tracking_correction(v_sup, v_b1, v_r3, 1, 'closing_shift',
    format('[{"entry_date":"%s","actual_cash":"150.75","actual_credit":"0","pos_cash":"150.75","pos_credit":"0","online_delivery":"0"}]', v_d3)::jsonb,
    format('[{"entry_date":"%s","remaining_cash":"0"}]', v_d3)::jsonb);
  perform public.submit_sales_tracking_correction(v_sup, v_b1, v_r3, 2, 'b9000000-0000-4000-8000-000000000003', repeat('b', 64));

  -- Deactivate Branch 2 to test historical inactive branch visibility
  update public.branches set active = false where id = v_b2;
end $$;

-- 3. Verify full-month equivalence against get_managed_cash_deposit_monthly_summary
with bounds as (
  select
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date as first_day,
    (date_trunc('month', private.phase4a_business_date('Asia/Riyadh')) + interval '1 month - 1 day')::date as last_day
),
monthly as (
  select public.get_managed_cash_deposit_monthly_summary(
    'b1000000-0000-4000-8000-000000000002',
    'b2000000-0000-4000-8000-000000000001',
    bounds.first_day,
    null
  ) as res from bounds
),
ranged as (
  select public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002',
    'b2000000-0000-4000-8000-000000000001',
    bounds.first_day,
    bounds.last_day,
    null,
    'all',
    50,
    0
  ) as res from bounds
)
select ok(
  (ranged.res->>'required_sar')::numeric = (monthly.res->>'required_sar')::numeric
  and (ranged.res->>'deposited_sar')::numeric = (monthly.res->>'deposited_sar')::numeric
  and (ranged.res->>'outstanding_sar')::numeric = (monthly.res->>'outstanding_sar')::numeric
  and (ranged.res->>'excess_sar')::numeric = (monthly.res->>'excess_sar')::numeric
  and (ranged.res->>'discrepancy_sar')::numeric = (monthly.res->>'discrepancy_sar')::numeric
  and (ranged.res->>'submitted_sales_dates')::bigint = (monthly.res->>'submitted_sales_dates')::bigint
  and (ranged.res->>'transaction_date_deposited_sar')::numeric = (monthly.res->>'transaction_date_deposited_sar')::numeric
  and (ranged.res->>'transaction_count')::bigint = (monthly.res->>'transaction_count')::bigint,
  'Full-month date-range report matches monthly summary exactly'
) from monthly, ranged;

-- 4. Verify non-netting exact SAR totals across all 4 dates:
--    required = 100.50 + 130.25 + 150.75 + 75.50 = 457.00
--    deposited = 400.50
--    outstanding = 0 + 30.25 + 0 + 75.50 = 105.75 (NOT netted with 49.25 excess!)
--    excess = 0 + 0 + 49.25 + 0 = 49.25
--    discrepancy = +30.25 - 49.25 = -19.00
select is(
  (public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date,
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date + 3,
    null,'all',50,0)->>'required_sar')::numeric,
  457.00::numeric,
  'Total required_sar equals exact sum of actual_cash (ignores remaining_cash)'
);

select is(
  (public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date,
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date + 3,
    null,'all',50,0)->>'outstanding_sar')::numeric,
  105.75::numeric,
  'Outstanding is never netted against excess from another date'
);

select is(
  (public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date,
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date + 3,
    null,'all',50,0)->>'excess_sar')::numeric,
  49.25::numeric,
  'Excess is tracked separately from outstanding'
);

select is(
  (public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date,
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date + 3,
    null,'all',50,0)->>'discrepancy_sar')::numeric,
  (-19.00)::numeric,
  'Discrepancy tracks net post-deposit corrections'
);

-- 5. Partial-month range (Date 1..2 only)
select is(
  (public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date,
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date + 1,
    null,'all',50,0)->>'required_sar')::numeric,
  230.75::numeric,
  'Partial-month filter sums only dates inside [date_from, date_to]'
);

-- 6. Inactive historical branch filter & visibility
select is(
  (public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date,
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date + 3,
    'b3000000-0000-4000-8000-000000000002','unpaid',50,0)->'items'->0->>'branch_active'),
  'false',
  'Inactive historical branch remains visible with branch_active=false and unpaid obligation'
);

-- 7. Status filters (unpaid = 2 rows, discrepancy = 2 rows, deposited = 1 row) & pagination
select is(
  (public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date,
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date + 3,
    null,'unpaid',50,0)->>'total_count')::bigint,
  2::bigint,
  'Unpaid filter returns both no-deposit and under-deposited dates'
);

select is(
  (public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date,
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date + 3,
    null,'discrepancy',50,0)->>'total_count')::bigint,
  2::bigint,
  'Discrepancy filter returns under_deposited and over_deposited dates'
);

select is(
  jsonb_array_length(public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date,
    date_trunc('month', private.phase4a_business_date('Asia/Riyadh'))::date + 3,
    null,'all',2,2)->'items'),
  2,
  'Pagination limit=2 offset=2 returns exact second page of 4 obligations'
);

-- 8. Authorization & validation denials
select throws_ok(
  $$select public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000003','b2000000-0000-4000-8000-000000000001',
    '2026-12-01','2026-12-31',null,'all',50,0)$$,
  '42501',
  'cash deposit access denied',
  'Cross-organization manager is denied'
);

select throws_ok(
  $$select public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000001','b2000000-0000-4000-8000-000000000001',
    '2026-12-01','2026-12-31',null,'all',50,0)$$,
  '42501',
  'cash deposit access denied',
  'Supervisor is denied Manager date-range report'
);

select throws_ok(
  $$select public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    '2026-12-01','2026-12-31','b3000000-0000-4000-8000-000000000003','all',50,0)$$,
  '42501',
  'cash deposit access denied',
  'Cross-organization branch_filter is denied'
);

select throws_ok(
  $$select public.get_managed_cash_deposit_date_range_report(
    'b1000000-0000-4000-8000-000000000002','b2000000-0000-4000-8000-000000000001',
    '2025-01-01','2026-12-31',null,'all',50,0)$$,
  '22023',
  'invalid cash deposit date range report filter',
  'Range exceeding 366 days is rejected'
);

select * from finish();
rollback;
