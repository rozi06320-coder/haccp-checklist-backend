-- Phase 5A: Cash Deposit Date-Range Reporting — Postdeploy Verification (READ-ONLY)
-- Run after applying 20261230140000_cash_deposit_manager_date_range_report.sql to Production.

select
  n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as signature,
  p.prosecdef as security_definer,
  p.provolatile as volatility,
  p.proconfig as config,
  has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role_exec,
  md5(pg_get_functiondef(p.oid)) as md5_fingerprint
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where (n.nspname = 'private' and p.proname = 'cash_deposit_date_range_report')
   or (n.nspname = 'public' and p.proname in (
     'get_managed_cash_deposit_date_range_report',
     'get_managed_cash_deposit_monthly_summary',
     'list_managed_cash_deposits'
   ))
order by signature;
