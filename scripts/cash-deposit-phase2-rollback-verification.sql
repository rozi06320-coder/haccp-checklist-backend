-- After the rehearsal ROLLBACK, compare source counts with preflight.
-- Phase 2 preflight. Read-only. One result set for Supabase SQL Editor.
with checks as (
 select 'source_cases_present'::text check_name,
  case when to_regclass('public.sales_tracking_report_cases') is not null then 'PASS' else 'BLOCKED' end status,
  to_regclass('public.sales_tracking_report_cases')::text detail
 union all select 'source_reports_present',
  case when to_regclass('public.sales_tracking_reports') is not null then 'PASS' else 'BLOCKED' end,
  to_regclass('public.sales_tracking_reports')::text
 union all select 'source_sales_rows_present',
  case when to_regclass('public.sales_tracking_sales_rows') is not null then 'PASS' else 'BLOCKED' end,
  to_regclass('public.sales_tracking_sales_rows')::text
 union all select 'deposit_tables_absent',
  case when to_regclass('public.cash_deposit_batches') is null
   and to_regclass('public.cash_deposit_allocations') is null
   and to_regclass('public.cash_deposit_evidence') is null
   and to_regclass('public.cash_deposit_audit_events') is null then 'PASS' else 'BLOCKED' end,
  format('batches=%s allocations=%s evidence=%s audit=%s',
   to_regclass('public.cash_deposit_batches'),to_regclass('public.cash_deposit_allocations'),
   to_regclass('public.cash_deposit_evidence'),to_regclass('public.cash_deposit_audit_events'))
 union all select 'supervisor_day_off_rpc_fingerprint',
  case when exists(select 1 from pg_catalog.pg_proc p where
   p.oid=to_regprocedure('public.get_supervisor_branch_day_off_status(uuid,uuid)')
   and p.prokind in ('f','p') and md5(pg_get_functiondef(p.oid))='1c9944137d0c4624da5aafc9322dcc41')
   then 'PASS' else 'BLOCKED' end,
  (select md5(pg_get_functiondef(p.oid)) from pg_catalog.pg_proc p where
   p.oid=to_regprocedure('public.get_supervisor_branch_day_off_status(uuid,uuid)')
   and p.prokind in ('f','p'))
 union all select 'unsubmitted_dates_rpc_fingerprint',
  case when exists(select 1 from pg_catalog.pg_proc p where
   p.oid=to_regprocedure('public.list_branch_unsubmitted_sales_tracking_dates(uuid,uuid,integer)')
   and p.prokind in ('f','p') and md5(pg_get_functiondef(p.oid))='fc4fceffbc7b61746912e8bbf44a3c85')
   then 'PASS' else 'BLOCKED' end,
  (select md5(pg_get_functiondef(p.oid)) from pg_catalog.pg_proc p where
   p.oid=to_regprocedure('public.list_branch_unsubmitted_sales_tracking_dates(uuid,uuid,integer)')
   and p.prokind in ('f','p'))
 union all select 'source_case_count','OBSERVED',count(*)::text from public.sales_tracking_report_cases
 union all select 'source_report_count','OBSERVED',count(*)::text from public.sales_tracking_reports
 union all select 'source_sales_row_count','OBSERVED',count(*)::text from public.sales_tracking_sales_rows
), final_results as (
 select check_name,status,detail from checks
 union all select 'overall_verdict',
  case when count(*) filter(where status='BLOCKED')=0 then 'PASS' else 'BLOCKED' end,
  format('%s checks; %s blocked',count(*),count(*) filter(where status='BLOCKED')) from checks
)
select check_name,status,detail from final_results
order by case when check_name='overall_verdict' then 1 else 0 end,check_name;
