-- Phase 5A: Cash Deposit Date-Range Reporting — Production Preflight (READ-ONLY)
-- Safe for direct execution in Supabase Dashboard SQL Editor.

set local lock_timeout = '3s';
set local statement_timeout = '10s';

with checks as (
  select 'required_tables_present' as check_name,
    case when
      to_regclass('public.sales_tracking_report_cases') is not null
      and to_regclass('public.sales_tracking_reports') is not null
      and to_regclass('public.sales_tracking_sales_rows') is not null
      and to_regclass('public.cash_deposit_batches') is not null
      and to_regclass('public.cash_deposit_allocations') is not null
      and to_regclass('public.branches') is not null
    then 'PASS' else 'FAIL' end as status,
    'All required Sales Tracking and Cash Deposit tables exist' as details
  union all
  select 'required_auth_helper_present',
    case when to_regprocedure('private.cash_deposit_can_manage(uuid,uuid)') is not null
    then 'PASS' else 'FAIL' end,
    'private.cash_deposit_can_manage(uuid,uuid) is installed'
  union all
  select 'existing_phase2_monthly_rpc_present',
    case when to_regprocedure('public.get_managed_cash_deposit_monthly_summary(uuid,uuid,date,uuid)') is not null
    then 'PASS' else 'FAIL' end,
    'Phase 2 monthly summary RPC is installed'
  union all
  select 'new_private_rpc_no_conflict',
    case when to_regprocedure('private.cash_deposit_date_range_report(uuid,uuid,date,date,text,integer,integer)') is null
    then 'PASS' else 'WARNING' end,
    'private.cash_deposit_date_range_report should not exist before first deploy'
  union all
  select 'new_public_rpc_no_conflict',
    case when to_regprocedure('public.get_managed_cash_deposit_date_range_report(uuid,uuid,date,date,uuid,text,integer,integer)') is null
    then 'PASS' else 'WARNING' end,
    'public.get_managed_cash_deposit_date_range_report should not exist before first deploy'
)
select check_name, status, details from checks;

-- Baseline fingerprints of existing deployed Phase 2 Deposit RPCs (must remain unchanged)
select
  n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as signature,
  md5(pg_get_functiondef(p.oid)) as md5_fingerprint
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where (n.nspname = 'public' and p.proname in (
  'preview_branch_cash_deposit',
  'submit_branch_cash_deposit',
  'list_branch_cash_deposits',
  'list_managed_cash_deposits',
  'get_branch_cash_deposit_monthly_summary',
  'get_managed_cash_deposit_monthly_summary',
  'get_cash_deposit_evidence'
))
order by signature;
