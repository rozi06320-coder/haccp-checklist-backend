-- Phase 1C disposable-PostgreSQL rehearsal. Run as migration owner.
-- ROLLBACK is unconditional; no table data is mutated.
begin;
revoke all privileges on table public.sales_tracking_reports,
  public.sales_tracking_sales_rows from public, anon, authenticated;
do $$
declare source_table text; source_column text;
begin
  for source_table, source_column in
    select c.relname,a.attname from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    join pg_catalog.pg_attribute a on a.attrelid=c.oid
    where n.nspname='public'
      and c.relname in ('sales_tracking_reports','sales_tracking_sales_rows')
      and c.relkind in ('r','p') and a.attnum>0 and not a.attisdropped
  loop
    execute format('revoke all (%I) on table public.%I from public, anon, authenticated',
      source_column,source_table);
  end loop;
end;
$$;
-- Consolidated in-transaction result. Run rollback verification separately afterward.
with table_rows as (
select c.oid::regclass::text as table_name,r.rolname as role_name,
  has_table_privilege(r.oid,c.oid,'INSERT') as insert_allowed,
  has_table_privilege(r.oid,c.oid,'UPDATE') as update_allowed,
  has_table_privilege(r.oid,c.oid,'DELETE') as delete_allowed,
  has_table_privilege(r.oid,c.oid,'TRUNCATE') as truncate_allowed,
  has_any_column_privilege(r.oid,c.oid,'INSERT') as column_insert_allowed,
  has_any_column_privilege(r.oid,c.oid,'UPDATE') as column_update_allowed
from pg_catalog.pg_class c cross join pg_catalog.pg_roles r
where c.oid in ('public.sales_tracking_reports'::regclass,
                'public.sales_tracking_sales_rows'::regclass)
  and r.rolname in ('anon','authenticated','service_role')
order by table_name,role_name
),
row_counts as (
select 'public.sales_tracking_reports'::text as table_name,count(*) as row_count
from public.sales_tracking_reports
union all
select 'public.sales_tracking_sales_rows',count(*)
from public.sales_tracking_sales_rows
),
checks as (
select 'table:' || table_name || ':' || role_name as check_name, case when role_name='service_role' or not (insert_allowed or update_allowed or delete_allowed or truncate_allowed or column_insert_allowed or column_update_allowed) then 'PASS' else 'BLOCKED' end as status,
  to_jsonb(table_rows)::text as detail from table_rows
union all
select 'row_count:' || table_name as check_name, 'OBSERVED'::text as status,
  to_jsonb(row_counts)::text as detail from row_counts
),
final_results as (
  select check_name,status,detail from checks
  union all
  select 'overall_verdict', case when count(*)=8 and count(*) filter (where status='BLOCKED')=0 then 'PASS' else 'BLOCKED' end,
    format('%s checks, %s blocked',count(*),count(*) filter (where status='BLOCKED'))
  from checks
)
select check_name,status,detail from final_results
order by case when check_name='overall_verdict' then 1 else 0 end,check_name;
rollback;
