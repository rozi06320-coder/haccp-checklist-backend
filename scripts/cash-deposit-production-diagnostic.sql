-- Cash Deposit Phase 1B production diagnostic.
-- SELECT-only, bounded, and safe for the Supabase SQL Editor.  No business
-- payloads, employee names, evidence paths, or private URLs are returned.

with checks as (
  select 'schema_sales_tracking_cases'::text as check_name,
    case when to_regclass('public.sales_tracking_report_cases') is not null
           and to_regclass('public.sales_tracking_reports') is not null
           and to_regclass('public.sales_tracking_sales_rows') is not null
         then 'PASS' else 'BLOCKED' end as status,
    format('cases=%s reports=%s rows=%s',
      (select count(*) from public.sales_tracking_report_cases),
      (select count(*) from public.sales_tracking_reports),
      (select count(*) from public.sales_tracking_sales_rows)) as evidence
  union all
  select 'branch_day_off_schema',
    case when to_regclass('public.branch_weekly_day_off_schedules') is not null
           and to_regclass('public.branch_closures') is not null
         then 'PASS' else 'BLOCKED' end,
    format('weekly=%s closures=%s',
      (select count(*) from public.branch_weekly_day_off_schedules),
      (select count(*) from public.branch_closures))
  union all
  select 'canonical_case_key',
    case when exists (
      select 1 from pg_catalog.pg_constraint c
      join pg_catalog.pg_class t on t.oid=c.conrelid
      join pg_catalog.pg_namespace n on n.oid=t.relnamespace
      where n.nspname='public' and t.relname='sales_tracking_report_cases'
        and c.conname='sales_tracking_report_cases_branch_day_key'
    ) then 'PASS' else 'BLOCKED' end,
    'unique organization/branch/business_date case constraint present'
  union all
  select 'canonical_authority_integrity',
    case when not exists (
      select 1
      from public.sales_tracking_report_cases c
      left join public.sales_tracking_reports r on r.id=c.authoritative_report_id
      where c.authoritative_report_id is not null
        and (r.id is null or r.case_id is distinct from c.id
          or r.organization_id is distinct from c.organization_id
          or r.branch_id is distinct from c.branch_id
          or r.business_date is distinct from c.business_date
          or r.state <> 'submitted' or r.submitted_at is null)
    ) then 'PASS' else 'BLOCKED' end,
    format('invalid_authority_rows=%s', (
      select count(*) from public.sales_tracking_report_cases c
      left join public.sales_tracking_reports r on r.id=c.authoritative_report_id
      where c.authoritative_report_id is not null
        and (r.id is null or r.case_id is distinct from c.id
          or r.organization_id is distinct from c.organization_id
          or r.branch_id is distinct from c.branch_id
          or r.business_date is distinct from c.business_date
          or r.state <> 'submitted' or r.submitted_at is null)))
  union all
  select 'authority_pointer_not_duplicated',
    case when not exists (
      select 1 from public.sales_tracking_report_cases
      where authoritative_report_id is not null
      group by authoritative_report_id having count(*) > 1
    ) then 'PASS' else 'BLOCKED' end,
    'each authoritative report id belongs to at most one case'
  union all
  select 'actual_cash_source_only',
    case when not exists (
      select 1
      from public.sales_tracking_report_cases c
      join public.sales_tracking_reports r on r.id=c.authoritative_report_id
      join public.sales_tracking_sales_rows s on s.report_id=r.id
      where r.state='submitted' and r.submitted_at is not null
        and (s.entry_date is distinct from r.business_date or s.actual_cash < 0)
    ) then 'PASS' else 'BLOCKED' end,
    'authoritative submitted rows have non-negative actual_cash on report business_date'
  union all
  select 'authoritative_report_versions',
    case when not exists (
      select 1 from public.sales_tracking_report_cases c
      join public.sales_tracking_reports r on r.id=c.authoritative_report_id
      where r.version_number is null or r.version_number < 1
    ) then 'PASS' else 'BLOCKED' end,
    'authoritative pointer resolves to a versioned report'
  union all
  select 'correction_workflow_objects',
    case when to_regprocedure('public.start_sales_tracking_correction(uuid,uuid,uuid,bigint)') is not null
           and to_regprocedure('public.save_sales_tracking_correction(uuid,uuid,uuid,bigint,text,jsonb,jsonb)') is not null
           and to_regprocedure('public.submit_sales_tracking_correction(uuid,uuid,uuid,bigint,uuid,text)') is not null
         then 'PASS' else 'BLOCKED' end,
    'start/save/submit correction contracts present'
  union all
  select 'correction_pointer_rules',
    case when not exists (
      select 1 from public.sales_tracking_report_cases c
      join public.sales_tracking_reports d on d.id=c.open_correction_report_id
      where d.state <> 'draft' or d.version_number <= 1
        or d.supersedes_report_id is null
    ) then 'PASS' else 'BLOCKED' end,
    'open corrections are draft versions with supersession provenance'
  union all
  select 'needs_review_state_available',
    case when exists (
      select 1 from pg_catalog.pg_proc p
      where p.oid=to_regprocedure('public.set_managed_sales_tracking_review_status(uuid,uuid,uuid,bigint,text)')
        and case when p.prokind in ('f','p')
          then pg_catalog.pg_get_functiondef(p.oid) ilike '%needs_review%'
          else false end
    )
    then 'PASS' else 'BLOCKED' end,
    'manager review RPC explicitly supports needs_review'
  union all
  select 'four_am_business_day_authority',
    case when to_regprocedure('private.phase4a_business_date_at(text,timestamptz)') is not null
         then 'PASS' else 'BLOCKED' end,
    'branch-local business dates use phase4a_business_date_at'
  union all
  select 'branch_day_off_helpers',
    case when to_regprocedure('private.is_branch_day_off(uuid,date)') is not null
           and to_regprocedure('private.branch_day_off_reason(uuid,date)') is not null
           and to_regprocedure('public.get_supervisor_branch_day_off_status(uuid,uuid)') is not null
         then 'PASS' else 'BLOCKED' end,
    'closure/weekly schedule helpers and supervisor status RPC present'
  union all
  select 'branch_day_off_authorization',
    case when exists (
      select 1 from pg_catalog.pg_proc p
      where p.oid=to_regprocedure('public.get_supervisor_branch_day_off_status(uuid,uuid)')
        and p.prosecdef
        and exists (select 1 from unnest(p.proconfig) as config(setting)
          where config.setting in ('search_path=','search_path=""'))
    ) then 'PASS' else 'BLOCKED' end,
    'day-off status RPC is SECURITY DEFINER with empty search_path'
  union all
  select 'unsubmitted_dates_rpc',
    case when to_regprocedure('public.list_branch_unsubmitted_sales_tracking_dates(uuid,uuid,integer)') is not null
         then 'PASS' else 'BLOCKED' end,
    'bounded missing/draft date RPC present'
  union all
  select 'unsubmitted_dates_rpc_security',
    case when exists (
      select 1 from pg_catalog.pg_proc p
      where p.oid=to_regprocedure('public.list_branch_unsubmitted_sales_tracking_dates(uuid,uuid,integer)')
        and p.prosecdef and exists (select 1 from unnest(p.proconfig) as config(setting)
          where config.setting in ('search_path=','search_path=""'))
        and has_function_privilege('service_role',p.oid,'EXECUTE')
        and not has_function_privilege('anon',p.oid,'EXECUTE')
        and not has_function_privilege('authenticated',p.oid,'EXECUTE')
    ) then 'PASS' else 'BLOCKED' end,
    'service_role-only execution with empty search_path'
  union all
  select 'no_duplicate_case_identity',
    case when not exists (
      select 1 from public.sales_tracking_report_cases
      group by organization_id,branch_id,business_date having count(*) > 1
    ) then 'PASS' else 'BLOCKED' end,
    'case identity is unique by database constraint'
  union all
  select 'no_duplicate_authoritative_versions',
    case when not exists (
      select 1 from public.sales_tracking_reports
      where state='submitted'
      group by case_id,version_number having count(*) > 1
    ) then 'PASS' else 'BLOCKED' end,
    'submitted report versions are unique per case'
  union all
  select 'source_timestamps_present',
    case when not exists (
      select 1 from public.sales_tracking_report_cases c
      join public.sales_tracking_reports r on r.id=c.authoritative_report_id
      where r.submitted_at is null
    ) then 'PASS' else 'BLOCKED' end,
    'every authoritative report has a submission timestamp'
  union all
  select 'browser_direct_writes_denied',
    case when not exists (
      select 1 from (values
        ('public.sales_tracking_report_cases'::text),
        ('public.sales_tracking_reports'::text),
        ('public.sales_tracking_sales_rows'::text),
        ('public.branch_weekly_day_off_schedules'::text),
        ('public.branch_closures'::text)
      ) v(rel)
      cross join (values ('anon'::text),('authenticated'::text)) role_name(name)
      where has_table_privilege(role_name.name,v.rel,'INSERT')
         or has_table_privilege(role_name.name,v.rel,'UPDATE')
         or has_table_privilege(role_name.name,v.rel,'DELETE')
         or has_table_privilege(role_name.name,v.rel,'TRUNCATE')
         or has_any_column_privilege(role_name.name,v.rel,'INSERT')
         or has_any_column_privilege(role_name.name,v.rel,'UPDATE')
    ) then 'PASS' else 'BLOCKED' end,
    'anon/authenticated have no direct mutation privileges on authoritative tables'
  union all
  select 'rls_enabled_authoritative_tables',
    case when not exists (
      select 1 from (values
        ('sales_tracking_report_cases'::text),('sales_tracking_reports'::text),
        ('sales_tracking_sales_rows'::text),('branch_weekly_day_off_schedules'::text),('branch_closures'::text)
      ) v(rel)
      where not exists (
        select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
        where n.nspname='public' and c.relname=v.rel and c.relrowsecurity
      )
    ) then 'PASS' else 'BLOCKED' end,
    'RLS enabled on source and applicability tables'
  union all
  select 'deposit_schema_not_preinstalled',
    case when to_regclass('public.cash_deposit_allocations') is null
           and to_regclass('public.cash_deposit_batches') is null
         then 'PASS' else 'BLOCKED' end,
    'no Phase 2 deposit tables are present in this baseline'
  union all
  select 'actual_cash_not_derived_from_other_totals',
    case when not exists (
      select 1 from pg_catalog.pg_proc p
      where case when p.prokind in ('f','p') then
        pg_catalog.pg_get_functiondef(p.oid) ilike '%cash_deposit%'
        and (pg_catalog.pg_get_functiondef(p.oid) ilike '%remaining_cash%'
          or pg_catalog.pg_get_functiondef(p.oid) ilike '%cash_total%')
        else false end
    ) then 'PASS' else 'BLOCKED' end,
    'no deposit implementation derives obligation from remaining_cash/cash_total'
), summary as (
  select count(*) filter (where status='PASS') as pass_count,
         count(*) filter (where status='BLOCKED') as blocked_count,
         count(*) as check_count
  from checks
), final_results as (
  select check_name,status,evidence from checks
  union all
  select 'overall_readiness',
    case when blocked_count=0 then 'PASS' else 'BLOCKED' end,
    format('%s PASS, %s BLOCKED, %s checks',pass_count,blocked_count,check_count)
  from summary
)
select check_name,status,evidence
from final_results
order by case when check_name='overall_readiness' then 1 else 0 end, check_name;
