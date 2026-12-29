-- Phase 1C: restore backend-only access to Sales Tracking source tables.
-- Keep service_role, RPCs, RLS, triggers, and data unchanged.
revoke all privileges on table public.sales_tracking_reports,
  public.sales_tracking_sales_rows from public, anon, authenticated;

-- Table-level REVOKE does not clear column-level grants.
do $$
declare
  source_table text;
  source_column text;
begin
  for source_table, source_column in
    select c.relname, a.attname
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_attribute a on a.attrelid = c.oid
    where n.nspname = 'public'
      and c.relname in ('sales_tracking_reports', 'sales_tracking_sales_rows')
      and c.relkind in ('r', 'p')
      and a.attnum > 0 and not a.attisdropped
  loop
    execute format('revoke all (%I) on table public.%I from public, anon, authenticated',
      source_column, source_table);
  end loop;
end;
$$;
