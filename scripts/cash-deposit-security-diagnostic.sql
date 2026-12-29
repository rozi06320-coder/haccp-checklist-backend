-- Targeted, read-only production security diagnostic. Run in Supabase SQL Editor.
-- Each result set reports catalog values; no application rows are read.

-- 1. Exact RPC identity, definition hash, execution mode and raw settings.
select n.nspname as schema_name, p.proname as function_name,
  p.oid::pg_catalog.regprocedure::text as signature,
  p.prokind, case when p.prokind in ('f', 'p')
    then pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) end as definition_md5,
  p.prosecdef as security_definer, p.proconfig as raw_proconfig,
  (select config.setting from pg_catalog.unnest(p.proconfig) as config(setting)
   where config.setting like 'search_path=%' limit 1) as configured_search_path,
  pg_catalog.pg_get_userbyid(p.proowner) as owner_name,
  p.proacl::text as raw_proacl
from pg_catalog.pg_proc p
join pg_catalog.pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('get_supervisor_branch_day_off_status',
                    'list_branch_unsubmitted_sales_tracking_dates')
  and p.prokind in ('f', 'p')
order by n.nspname, p.proname, signature;

-- 2. Effective EXECUTE and direct, PUBLIC, inherited and default ACL sources.
with target as (
  select p.* from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname in ('get_supervisor_branch_day_off_status',
                      'list_branch_unsubmitted_sales_tracking_dates')
    and p.prokind in ('f', 'p')
), roles as (
  select r.oid, r.rolname from pg_catalog.pg_roles r
  where r.rolname in ('anon', 'authenticated', 'service_role')
), acl as (
  select p.oid, p.proacl is null as default_acl,
    a.grantee, a.grantor, a.is_grantable
  from target p
  cross join lateral pg_catalog.aclexplode(
    coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
  where a.privilege_type = 'EXECUTE'
)
select p.oid::pg_catalog.regprocedure::text as signature,
  r.rolname as role_name,
  pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE') as effective_execute,
  exists (select 1 from acl a where a.oid = p.oid and a.grantee = r.oid) as direct_execute_acl,
  exists (select 1 from acl a where a.oid = p.oid and a.grantee = 0) as public_execute_acl,
  exists (select 1 from acl a where a.oid = p.oid
    and case when a.grantee not in (0, r.oid)
      then pg_catalog.pg_has_role(r.oid, a.grantee, 'USAGE') else false end) as inherited_execute_acl,
  COALESCE((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'grantee', case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee) end,
    'grantor', pg_catalog.pg_get_userbyid(a.grantor),
    'grantable', a.is_grantable, 'default_acl', a.default_acl)
    order by a.grantee, a.grantor) from acl a
    where a.oid = p.oid and case when a.grantee in (0, r.oid) then true
      else pg_catalog.pg_has_role(r.oid, a.grantee, 'USAGE') end), '[]'::jsonb) as applicable_execute_acl
from target p cross join roles r
order by signature, role_name;

-- PUBLIC is a pseudo-role; its effective EXECUTE comes from grantee 0.
select p.oid::pg_catalog.regprocedure::text as signature, 'PUBLIC'::text as role_name,
  exists (select 1 from pg_catalog.aclexplode(
    coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
    where a.grantee = 0 and a.privilege_type = 'EXECUTE') as effective_execute,
  p.proacl is null as default_acl
from pg_catalog.pg_proc p
join pg_catalog.pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('get_supervisor_branch_day_off_status',
                    'list_branch_unsubmitted_sales_tracking_dates')
  and p.prokind in ('f', 'p')
order by signature;

-- 3. Table identity, raw ACL, RLS and effective table mutation privileges.
with target as (
  select n.nspname, c.relname, c.oid, c.relacl, c.relrowsecurity, c.relforcerowsecurity
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p')
    and c.relname in ('sales_tracking_report_cases', 'sales_tracking_reports',
      'sales_tracking_sales_rows', 'branch_weekly_day_off_schedules', 'branch_closures')
)
select t.nspname as schema_name, t.relname as table_name, r.rolname as role_name,
  t.relacl::text as raw_relacl,
  t.relrowsecurity as rls_enabled, t.relforcerowsecurity as rls_forced,
  pg_catalog.has_table_privilege(r.oid, t.oid, 'INSERT') as can_insert,
  pg_catalog.has_table_privilege(r.oid, t.oid, 'UPDATE') as can_update,
  pg_catalog.has_table_privilege(r.oid, t.oid, 'DELETE') as can_delete,
  pg_catalog.has_table_privilege(r.oid, t.oid, 'TRUNCATE') as can_truncate
from target t
cross join pg_catalog.pg_roles r
where r.rolname in ('anon', 'authenticated')
order by t.nspname, t.relname, r.rolname;

-- Table ACL provenance for each mutation operation.
with target as (
  select n.nspname, c.relname, c.oid, c.relacl, c.relowner
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p')
    and c.relname in ('sales_tracking_report_cases', 'sales_tracking_reports',
      'sales_tracking_sales_rows', 'branch_weekly_day_off_schedules', 'branch_closures')
), acl as (
  select t.oid, t.relacl is null as default_acl,
    a.grantee, a.grantor, a.privilege_type, a.is_grantable
  from target t cross join lateral pg_catalog.aclexplode(
    coalesce(t.relacl, pg_catalog.acldefault('r', t.relowner))) a
)
select t.nspname as schema_name, t.relname as table_name,
  r.rolname as role_name, op.privilege_type,
  pg_catalog.has_table_privilege(r.oid, t.oid, op.privilege_type) as effective_privilege,
  exists (select 1 from acl a where a.oid = t.oid
    and a.privilege_type = op.privilege_type and a.grantee = r.oid) as direct_acl,
  exists (select 1 from acl a where a.oid = t.oid
    and a.privilege_type = op.privilege_type and a.grantee = 0) as public_acl,
  exists (select 1 from acl a where a.oid = t.oid
    and a.privilege_type = op.privilege_type
    and case when a.grantee not in (0, r.oid)
      then pg_catalog.pg_has_role(r.oid, a.grantee, 'USAGE') else false end) as inherited_acl,
  coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'grantee', case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee) end,
    'grantor', pg_catalog.pg_get_userbyid(a.grantor),
    'grantable', a.is_grantable, 'default_acl', a.default_acl)
    order by a.grantee, a.grantor) from acl a
    where a.oid = t.oid and a.privilege_type = op.privilege_type
      and case when a.grantee in (0, r.oid) then true
        else pg_catalog.pg_has_role(r.oid, a.grantee, 'USAGE') end), '[]'::jsonb) as applicable_acl
from target t cross join pg_catalog.pg_roles r
cross join (values ('INSERT'::text), ('UPDATE'), ('DELETE'), ('TRUNCATE')) op(privilege_type)
where r.rolname in ('anon', 'authenticated')
order by t.nspname, t.relname, r.rolname, op.privilege_type;

-- 4. Per-column mutation privileges, including grants narrower than a table grant.
select n.nspname as schema_name, c.relname as table_name,
  a.attname as column_name, r.rolname as role_name,
  a.attacl::text as raw_attacl,
  pg_catalog.has_column_privilege(r.oid, c.oid, a.attnum, 'INSERT') as can_insert,
  pg_catalog.has_column_privilege(r.oid, c.oid, a.attnum, 'UPDATE') as can_update
from pg_catalog.pg_class c
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
join pg_catalog.pg_attribute a on a.attrelid = c.oid
cross join pg_catalog.pg_roles r
where n.nspname = 'public' and c.relkind in ('r', 'p')
  and c.relname in ('sales_tracking_report_cases', 'sales_tracking_reports',
    'sales_tracking_sales_rows', 'branch_weekly_day_off_schedules', 'branch_closures')
  and a.attnum > 0 and not a.attisdropped
  and r.rolname in ('anon', 'authenticated')
order by n.nspname, c.relname, a.attnum, r.rolname;

-- 5. Existing policies and their exact role, command and predicate definitions.
select n.nspname as schema_name, c.relname as table_name,
  p.polname as policy_name, p.polpermissive as permissive,
  p.polcmd as command_code,
  array(select case when policy_role.role_oid = 0 then 'PUBLIC'
    else pg_catalog.pg_get_userbyid(policy_role.role_oid) end
    from pg_catalog.unnest(p.polroles) as policy_role(role_oid) order by 1) as applicable_roles,
  pg_catalog.pg_get_expr(p.polqual, p.polrelid) as using_expression,
  pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) as check_expression
from pg_catalog.pg_policy p
join pg_catalog.pg_class c on c.oid = p.polrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in ('sales_tracking_report_cases', 'sales_tracking_reports',
    'sales_tracking_sales_rows', 'branch_weekly_day_off_schedules', 'branch_closures')
order by n.nspname, c.relname, p.polname;
