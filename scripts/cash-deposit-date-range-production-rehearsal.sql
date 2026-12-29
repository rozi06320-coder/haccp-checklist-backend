-- Phase 5A: Cash Deposit Date-Range Reporting — Production Rehearsal (BEGIN ... ROLLBACK)
-- Safe for direct execution in Supabase Dashboard SQL Editor.
-- Contains ZERO COMMIT statements; all changes are rolled back at the end.

begin;

set local lock_timeout = '3s';
set local statement_timeout = '15s';

create temporary table _phase5a_baseline_fingerprints on commit drop as
select
  n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as signature,
  md5(pg_get_functiondef(p.oid)) as md5_fingerprint
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in (
    'preview_branch_cash_deposit',
    'submit_branch_cash_deposit',
    'list_branch_cash_deposits',
    'list_managed_cash_deposits',
    'get_branch_cash_deposit_monthly_summary',
    'get_managed_cash_deposit_monthly_summary',
    'get_cash_deposit_evidence'
  );

-- === INLINED EXACT MIGRATION: 20261230140000_cash_deposit_manager_date_range_report.sql ===
create or replace function private.cash_deposit_date_range_report(
  p_org uuid,
  p_branch uuid,
  p_from date,
  p_to date,
  p_status text,
  p_limit integer,
  p_offset integer
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with sources as (
    select
      c.id as case_id,
      c.organization_id,
      c.branch_id,
      br.name as branch_name,
      br.active as branch_active,
      c.business_date,
      case
        when r.state = 'submitted' and r.submitted_at is not null and r.currency_code = 'SAR'
          then coalesce((
            select sum(sr.actual_cash)
            from public.sales_tracking_sales_rows sr
            where sr.report_id = r.id
          ), 0::numeric)
        else null::numeric
      end as actual_cash,
      a.id as allocation_id,
      a.amount_sar as deposited_sar,
      b.id as batch_id,
      b.actual_deposit_date,
      b.submitted_at
    from public.sales_tracking_report_cases c
    join public.branches br
      on br.id = c.branch_id
     and br.organization_id = c.organization_id
    left join public.sales_tracking_reports r
      on r.id = c.authoritative_report_id
     and r.case_id = c.id
     and r.organization_id = c.organization_id
     and r.branch_id = c.branch_id
     and r.business_date = c.business_date
    left join public.cash_deposit_allocations a
      on a.case_id = c.id
    left join public.cash_deposit_batches b
      on b.id = a.batch_id
    where c.organization_id = p_org
      and (p_branch is null or c.branch_id = p_branch)
      and c.business_date >= p_from
      and c.business_date <= p_to
  ),
  classified as (
    select
      s.case_id,
      s.branch_id,
      s.branch_name,
      s.branch_active,
      s.business_date,
      s.actual_cash,
      coalesce(s.deposited_sar, 0::numeric) as deposited_sar_effective,
      s.deposited_sar,
      s.allocation_id,
      s.batch_id,
      s.actual_deposit_date,
      s.submitted_at,
      coalesce(greatest(s.actual_cash - coalesce(s.deposited_sar, 0::numeric), 0::numeric), 0::numeric) as outstanding_sar,
      coalesce(greatest(s.deposited_sar - s.actual_cash, 0::numeric), 0::numeric) as excess_sar,
      case
        when s.allocation_id is not null and s.actual_cash is not null
          then s.actual_cash - s.deposited_sar
        else 0::numeric
      end as discrepancy_sar,
      case
        when s.allocation_id is null and s.actual_cash is not null and s.actual_cash > 0 then 'unpaid'
        when s.allocation_id is null and s.actual_cash = 0 then 'zero_cash'
        when s.allocation_id is not null and s.actual_cash is null then 'source_unavailable'
        when s.allocation_id is not null and s.actual_cash > s.deposited_sar then 'under_deposited'
        when s.allocation_id is not null and s.deposited_sar > s.actual_cash then 'over_deposited'
        when s.allocation_id is not null then 'deposited'
        else null
      end as deposit_status
    from sources s
  ),
  sales_totals as (
    select
      coalesce(sum(s.actual_cash), 0::numeric) as required_sar,
      coalesce(sum(s.deposited_sar), 0::numeric) as deposited_sar,
      coalesce(sum(s.actual_cash - s.deposited_sar)
        filter (where s.allocation_id is not null and s.actual_cash is not null), 0::numeric) as discrepancy_sar,
      coalesce(sum(greatest(s.actual_cash - coalesce(s.deposited_sar, 0::numeric), 0::numeric)), 0::numeric) as outstanding_sar,
      coalesce(sum(greatest(s.deposited_sar - s.actual_cash, 0::numeric)), 0::numeric) as excess_sar,
      count(*) filter (where s.actual_cash is not null) as submitted_sales_dates,
      count(*) filter (where s.actual_cash is not null and greatest(s.actual_cash - coalesce(s.deposited_sar, 0::numeric), 0::numeric) > 0) as unpaid_sales_dates,
      count(*) filter (where s.allocation_id is not null and s.actual_cash is not null and s.actual_cash <> s.deposited_sar) as discrepancy_sales_dates
    from sources s
  ),
  deposit_totals as (
    select
      coalesce(sum(b.amount_sar), 0::numeric) as transaction_date_deposited_sar,
      count(*) as transaction_count
    from public.cash_deposit_batches b
    where b.organization_id = p_org
      and (p_branch is null or b.branch_id = p_branch)
      and b.actual_deposit_date >= p_from
      and b.actual_deposit_date <= p_to
  ),
  filtered_obligations as (
    select *
    from classified cl
    where cl.deposit_status is not null
      and (
        p_status = 'all'
        or (p_status = 'unpaid' and cl.outstanding_sar > 0)
        or (p_status = 'deposited' and cl.deposit_status = 'deposited')
        or (p_status = 'discrepancy' and cl.deposit_status in ('under_deposited', 'over_deposited', 'source_unavailable'))
      )
  ),
  paged_obligations as (
    select *
    from filtered_obligations fo
    order by fo.business_date desc, fo.branch_id asc, fo.case_id asc
    limit p_limit offset p_offset
  )
  select jsonb_build_object(
    'date_from', p_from,
    'date_to', p_to,
    'required_sar', st.required_sar,
    'deposited_sar', st.deposited_sar,
    'outstanding_sar', st.outstanding_sar,
    'excess_sar', st.excess_sar,
    'discrepancy_sar', st.discrepancy_sar,
    'submitted_sales_dates', st.submitted_sales_dates,
    'unpaid_sales_dates', st.unpaid_sales_dates,
    'discrepancy_sales_dates', st.discrepancy_sales_dates,
    'transaction_date_deposited_sar', dt.transaction_date_deposited_sar,
    'transaction_count', dt.transaction_count,
    'total_count', (select count(*) from filtered_obligations),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'case_id', po.case_id,
        'branch_id', po.branch_id,
        'branch_name', po.branch_name,
        'branch_active', po.branch_active,
        'business_date', po.business_date,
        'actual_cash_sar', po.actual_cash,
        'deposited_sar', po.deposited_sar_effective,
        'outstanding_sar', po.outstanding_sar,
        'excess_sar', po.excess_sar,
        'discrepancy_sar', po.discrepancy_sar,
        'deposit_status', po.deposit_status,
        'batch_id', po.batch_id,
        'actual_deposit_date', po.actual_deposit_date,
        'submitted_at', po.submitted_at
      ) order by po.business_date desc, po.branch_id asc, po.case_id asc)
      from paged_obligations po
    ), '[]'::jsonb)
  )
  from sales_totals st
  cross join deposit_totals dt
$$;

create or replace function public.get_managed_cash_deposit_date_range_report(
  actor_user_id uuid,
  target_organization_id uuid,
  date_from date,
  date_to date,
  branch_filter uuid default null,
  status_filter text default 'all',
  page_limit integer default 50,
  page_offset integer default 0
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  cleaned_status text := coalesce(nullif(btrim(status_filter), ''), 'all');
begin
  if not private.cash_deposit_can_manage(actor_user_id, target_organization_id)
    or (branch_filter is not null and not exists (
      select 1
      from public.branches b
      where b.id = branch_filter
        and b.organization_id = target_organization_id
    )) then
    raise exception 'cash deposit access denied' using errcode = '42501';
  end if;

  if date_from is null
    or date_to is null
    or date_to < date_from
    or (date_to - date_from) > 366
    or cleaned_status not in ('all', 'unpaid', 'deposited', 'discrepancy')
    or page_limit is null
    or page_limit not between 1 and 500
    or page_offset is null
    or page_offset not between 0 and 50000 then
    raise exception 'invalid cash deposit date range report filter' using errcode = '22023';
  end if;

  return private.cash_deposit_date_range_report(
    target_organization_id,
    branch_filter,
    date_from,
    date_to,
    cleaned_status,
    page_limit,
    page_offset
  );
end;
$$;

revoke all on function private.cash_deposit_date_range_report(uuid, uuid, date, date, text, integer, integer) from public, anon, authenticated;
grant execute on function private.cash_deposit_date_range_report(uuid, uuid, date, date, text, integer, integer) to service_role;

revoke all on function public.get_managed_cash_deposit_date_range_report(uuid, uuid, date, date, uuid, text, integer, integer) from public, anon, authenticated;
grant execute on function public.get_managed_cash_deposit_date_range_report(uuid, uuid, date, date, uuid, text, integer, integer) to service_role;
-- === END INLINED MIGRATION ===

-- Assertions inside rehearsal transaction (fail loudly if anything is wrong)
do $$
declare
  v_drift integer;
begin
  if to_regprocedure('public.get_managed_cash_deposit_date_range_report(uuid,uuid,date,date,uuid,text,integer,integer)') is null then
    raise exception 'Rehearsal FAIL: public RPC missing';
  end if;
  if has_function_privilege('authenticated', 'public.get_managed_cash_deposit_date_range_report(uuid,uuid,date,date,uuid,text,integer,integer)', 'EXECUTE')
    or has_function_privilege('anon', 'public.get_managed_cash_deposit_date_range_report(uuid,uuid,date,date,uuid,text,integer,integer)', 'EXECUTE')
    or not has_function_privilege('service_role', 'public.get_managed_cash_deposit_date_range_report(uuid,uuid,date,date,uuid,text,integer,integer)', 'EXECUTE') then
    raise exception 'Rehearsal FAIL: invalid EXECUTE grants on public RPC';
  end if;
  select count(*) into v_drift
  from _phase5a_baseline_fingerprints b
  join pg_proc p on (select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' from pg_namespace n where n.oid = p.pronamespace) = b.signature
  where md5(pg_get_functiondef(p.oid)) <> b.md5_fingerprint;
  if v_drift > 0 then
    raise exception 'Rehearsal FAIL: % existing Phase 2 RPC fingerprints changed', v_drift;
  end if;
end $$;

select 'REHEARSAL_PASSED_WILL_ROLLBACK' as result;

rollback;
