-- Read-only verification after rehearsal ROLLBACK. Compare ACLs and counts with preflight.
with table_rows as (
select c.oid::regclass::text as table_name,r.rolname as role_name,c.relacl::text as raw_acl,
  has_table_privilege(r.oid,c.oid,'SELECT') as can_select,
  has_table_privilege(r.oid,c.oid,'INSERT') as can_insert,
  has_table_privilege(r.oid,c.oid,'UPDATE') as can_update,
  has_table_privilege(r.oid,c.oid,'DELETE') as can_delete,
  has_table_privilege(r.oid,c.oid,'TRUNCATE') as can_truncate,
  has_any_column_privilege(r.oid,c.oid,'INSERT') as column_insert,
  has_any_column_privilege(r.oid,c.oid,'UPDATE') as column_update
from pg_catalog.pg_class c cross join pg_catalog.pg_roles r
where c.oid in ('public.sales_tracking_reports'::regclass,
                'public.sales_tracking_sales_rows'::regclass)
  and r.rolname in ('anon','authenticated','service_role')
order by table_name,rolname
),
row_counts as (
select 'public.sales_tracking_reports'::text as table_name,count(*) as row_count
from public.sales_tracking_reports
union all
select 'public.sales_tracking_sales_rows',count(*)
from public.sales_tracking_sales_rows
),
checks as (
select 'table:' || table_name || ':' || role_name as check_name, 'OBSERVED'::text as status,
  to_jsonb(table_rows)::text as detail from table_rows
union all
select 'row_count:' || table_name as check_name, 'OBSERVED'::text as status,
  to_jsonb(row_counts)::text as detail from row_counts
),
final_results as (
  select check_name,status,detail from checks
  union all
  select 'overall_verdict', 'COMPARE_WITH_PREFLIGHT'::text,
    format('%s checks, %s blocked',count(*),count(*) filter (where status='BLOCKED'))
  from checks
)
select check_name,status,detail from final_results
order by case when check_name='overall_verdict' then 1 else 0 end,check_name;
