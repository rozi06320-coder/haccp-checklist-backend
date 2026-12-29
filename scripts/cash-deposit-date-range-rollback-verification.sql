-- Phase 5A: Cash Deposit Date-Range Reporting — Rollback Verification (READ-ONLY)
-- Run immediately after rehearsal ROLLBACK (or after a rollback) to verify clean baseline state.

select
  'new_private_rpc_absent' as check_name,
  case when to_regprocedure('private.cash_deposit_date_range_report(uuid,uuid,date,date,text,integer,integer)') is null
    then 'PASS' else 'FAIL' end as status
union all
select
  'new_public_rpc_absent',
  case when to_regprocedure('public.get_managed_cash_deposit_date_range_report(uuid,uuid,date,date,uuid,text,integer,integer)') is null
    then 'PASS' else 'FAIL' end
union all
select
  'existing_phase2_monthly_rpc_intact',
  case when to_regprocedure('public.get_managed_cash_deposit_monthly_summary(uuid,uuid,date,uuid)') is not null
    then 'PASS' else 'FAIL' end;
