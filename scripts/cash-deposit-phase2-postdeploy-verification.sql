-- Phase 2 postdeploy verification. Read-only; one SQL Editor result set.
with expected_tables(name) as (values
 ('cash_deposit_batches'),('cash_deposit_allocations'),('cash_deposit_evidence'),
 ('cash_deposit_audit_events')),
expected_rpcs(signature) as (values
 ('public.preview_branch_cash_deposit(uuid,uuid,date,date)'),
 ('public.submit_branch_cash_deposit(uuid,uuid,date,date,date,uuid,uuid,text,jsonb)'),
 ('public.list_branch_cash_deposits(uuid,uuid,date,date,integer,integer)'),
 ('public.list_managed_cash_deposits(uuid,uuid,uuid,date,date,integer,integer)'),
 ('public.get_branch_cash_deposit_monthly_summary(uuid,uuid,date)'),
 ('public.get_managed_cash_deposit_monthly_summary(uuid,uuid,date,uuid)'),
 ('public.get_cash_deposit_evidence(uuid,uuid)')),
checks as (
 select 'table:'||t.name as check_name,
  case when c.oid is not null and c.relrowsecurity
   and not has_table_privilege('anon',c.oid,'INSERT')
   and not has_table_privilege('anon',c.oid,'UPDATE')
   and not has_table_privilege('anon',c.oid,'DELETE')
   and not has_table_privilege('anon',c.oid,'TRUNCATE')
   and not has_table_privilege('authenticated',c.oid,'INSERT')
   and not has_table_privilege('authenticated',c.oid,'UPDATE')
   and not has_table_privilege('authenticated',c.oid,'DELETE')
   and not has_table_privilege('authenticated',c.oid,'TRUNCATE')
   and not has_any_column_privilege('anon',c.oid,'INSERT')
   and not has_any_column_privilege('anon',c.oid,'UPDATE')
   and not has_any_column_privilege('authenticated',c.oid,'INSERT')
   and not has_any_column_privilege('authenticated',c.oid,'UPDATE')
  then 'PASS' else 'BLOCKED' end status,
  jsonb_build_object('oid',c.oid,'rls',c.relrowsecurity,'acl',c.relacl)::text detail
 from expected_tables t left join pg_catalog.pg_class c
  on c.oid=to_regclass('public.'||t.name)
 union all select 'rpc:'||r.signature,
  case when p.oid is not null and p.prokind in ('f','p') and p.prosecdef
   and exists(select 1 from unnest(p.proconfig) as cfg(setting)
    where cfg.setting in ('search_path=','search_path=""'))
   and has_function_privilege('service_role',p.oid,'EXECUTE')
   and not has_function_privilege('anon',p.oid,'EXECUTE')
   and not has_function_privilege('authenticated',p.oid,'EXECUTE')
  then 'PASS' else 'BLOCKED' end,
  jsonb_build_object('oid',p.oid,'security_definer',p.prosecdef,
   'proconfig',p.proconfig,'acl',p.proacl)::text
 from expected_rpcs r left join pg_catalog.pg_proc p on p.oid=to_regprocedure(r.signature)
 union all select 'private_evidence_bucket',
  case when exists(select 1 from storage.buckets b where b.id='cash-deposit-evidence'
   and not b.public and b.file_size_limit=5242880) then 'PASS' else 'BLOCKED' end,
  (select jsonb_build_object('public',b.public,'file_size_limit',b.file_size_limit,
   'allowed_mime_types',b.allowed_mime_types)::text from storage.buckets b
   where b.id='cash-deposit-evidence')
 union all select 'deposit_batch_count','OBSERVED',count(*)::text from public.cash_deposit_batches
 union all select 'deposit_allocation_count','OBSERVED',count(*)::text from public.cash_deposit_allocations
 union all select 'deposit_evidence_count','OBSERVED',count(*)::text from public.cash_deposit_evidence
 union all select 'deposit_audit_count','OBSERVED',count(*)::text from public.cash_deposit_audit_events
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
