-- Read-only verification after Phase 1C deployment. Compare row counts and RPC MD5s with preflight.
with table_rows as (
select c.oid::regclass::text as table_name,r.rolname as role_name,
  c.relacl::text as raw_acl,c.relrowsecurity as rls_enabled,
  c.relforcerowsecurity as rls_forced,
  has_table_privilege(r.oid,c.oid,'SELECT') as can_select,
  has_table_privilege(r.oid,c.oid,'INSERT') as can_insert,
  has_table_privilege(r.oid,c.oid,'UPDATE') as can_update,
  has_table_privilege(r.oid,c.oid,'DELETE') as can_delete,
  has_table_privilege(r.oid,c.oid,'TRUNCATE') as can_truncate,
  has_table_privilege(r.oid,c.oid,'REFERENCES') as can_reference,
  has_table_privilege(r.oid,c.oid,'TRIGGER') as can_trigger,
  has_any_column_privilege(r.oid,c.oid,'INSERT') as column_insert,
  has_any_column_privilege(r.oid,c.oid,'UPDATE') as column_update,
  has_any_column_privilege(r.oid,c.oid,'REFERENCES') as column_reference
from pg_catalog.pg_class c cross join pg_catalog.pg_roles r
where c.oid in ('public.sales_tracking_reports'::regclass,
                'public.sales_tracking_sales_rows'::regclass)
  and r.rolname in ('anon','authenticated','service_role')
order by table_name,rolname
),
rpc_rows as (
select p.oid::regprocedure::text as signature,
  md5(pg_get_functiondef(p.oid)) as definition_md5,
  p.prosecdef as security_definer,p.proconfig as raw_proconfig,
  has_function_privilege('service_role',p.oid,'EXECUTE') as service_role_execute
from pg_catalog.pg_proc p
where p.oid in (
  to_regprocedure('public.get_supervisor_branch_day_off_status(uuid,uuid)'),
  to_regprocedure('public.list_branch_unsubmitted_sales_tracking_dates(uuid,uuid,integer)'))
  and p.prokind in ('f','p')
order by signature
),
row_counts as (
select 'public.sales_tracking_reports'::text as table_name,count(*) as row_count
from public.sales_tracking_reports
union all
select 'public.sales_tracking_sales_rows',count(*)
from public.sales_tracking_sales_rows
),
checks as (
select 'table:' || table_name || ':' || role_name as check_name, case when role_name='service_role' or not (can_select or can_insert or can_update or can_delete or can_truncate or can_reference or can_trigger or column_insert or column_update or column_reference) then 'PASS' else 'BLOCKED' end as status,
  to_jsonb(table_rows)::text as detail from table_rows
union all
select 'rpc:' || signature as check_name, case when security_definer and service_role_execute then 'PASS' else 'BLOCKED' end as status,
  to_jsonb(rpc_rows)::text as detail from rpc_rows
union all
select 'row_count:' || table_name as check_name, 'OBSERVED'::text as status,
  to_jsonb(row_counts)::text as detail from row_counts
),
final_results as (
  select check_name,status,detail from checks
  union all
  select 'overall_verdict', case when count(*)=10 and count(*) filter (where status='BLOCKED')=0 then 'PASS' else 'BLOCKED' end,
    format('%s checks, %s blocked',count(*),count(*) filter (where status='BLOCKED'))
  from checks
)
select check_name,status,detail from final_results
order by case when check_name='overall_verdict' then 1 else 0 end,check_name;
