-- Fix list_branch_unsubmitted_sales_tracking_dates:
-- private.phase2_branch_context returns column "business_date" (not "current_business_date").
-- Also preserves Day Off exclusion and missing_photo_dates detection.
begin;

create or replace function public.list_branch_unsubmitted_sales_tracking_dates(
  actor_user_id uuid,
  target_branch_id uuid,
  lookback_days integer default 30
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c record;
  b record;
  clamped_lookback integer := greatest(1, least(coalesce(lookback_days, 30), 60));
  start_date date;
  end_date date;
  today_submitted boolean := false;
  missing_rows jsonb := '[]'::jsonb;
  missing_photo_rows jsonb := '[]'::jsonb;
begin
  select * into strict c from private.phase2_branch_context(actor_user_id, target_branch_id);

  select
    br.active,
    coalesce(br.sales_tracking_percentage_included, true) as sales_applicable,
    (br.created_at at time zone br.timezone)::date as created_business_date
  into strict b
  from public.branches br
  where br.id = c.branch_id
    and br.organization_id = c.organization_id;

  if not b.active or not b.sales_applicable then
    return pg_catalog.jsonb_build_object(
      'applicable', false,
      'current_business_date', c.business_date,
      'today_submitted', false,
      'lookback_days', clamped_lookback,
      'missing_dates', '[]'::jsonb,
      'missing_photo_dates', '[]'::jsonb
    );
  end if;

  select exists(
    select 1
    from public.sales_tracking_report_cases rc
    join public.sales_tracking_reports r
      on r.id = rc.authoritative_report_id
      and r.case_id = rc.id
      and r.organization_id = rc.organization_id
      and r.branch_id = rc.branch_id
      and r.business_date = rc.business_date
    where rc.organization_id = c.organization_id
      and rc.branch_id = c.branch_id
      and rc.business_date = c.business_date
      and r.state = 'submitted'
      and r.submitted_at is not null
  ) into today_submitted;

  end_date := c.business_date - 1;
  start_date := greatest(
    b.created_business_date,
    date '2026-10-27',
    c.business_date - clamped_lookback
  );

  if start_date <= end_date then
    select coalesce(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'business_date', d.business_date,
          'has_draft', d.has_draft
        )
        order by d.business_date desc
      ),
      '[]'::jsonb
    )
    into missing_rows
    from (
      select
        gs::date as business_date,
        exists(
          select 1
          from public.sales_tracking_reports dr
          where dr.organization_id = c.organization_id
            and dr.branch_id = c.branch_id
            and dr.business_date = gs::date
            and dr.state = 'draft'
        ) as has_draft
      from pg_catalog.generate_series(start_date::timestamp, end_date::timestamp, interval '1 day') as gs
      where not private.is_branch_day_off(c.branch_id, gs::date)
        and not exists(
          select 1
          from public.sales_tracking_report_cases rc
          join public.sales_tracking_reports r
            on r.id = rc.authoritative_report_id
            and r.case_id = rc.id
            and r.organization_id = rc.organization_id
            and r.branch_id = rc.branch_id
            and r.business_date = rc.business_date
          where rc.organization_id = c.organization_id
            and rc.branch_id = c.branch_id
            and rc.business_date = gs::date
            and r.state = 'submitted'
            and r.submitted_at is not null
        )
    ) as d;
  end if;

  select coalesce(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'business_date', mp.business_date,
        'report_id', mp.report_id,
        'state', mp.state,
        'photo_count', mp.photo_count
      )
      order by mp.business_date desc
    ),
    '[]'::jsonb
  )
  into missing_photo_rows
  from (
    select
      rc.business_date,
      r.id as report_id,
      r.state,
      0::integer as photo_count
    from public.sales_tracking_report_cases rc
    join public.sales_tracking_reports r
      on r.id = rc.authoritative_report_id
      and r.case_id = rc.id
      and r.organization_id = rc.organization_id
      and r.branch_id = rc.branch_id
      and r.business_date = rc.business_date
    where rc.organization_id = c.organization_id
      and rc.branch_id = c.branch_id
      and rc.business_date >= start_date
      and rc.business_date <= c.business_date
      and r.state = 'submitted'
      and r.submitted_at is not null
      and not exists(
        select 1
        from public.sales_tracking_attachments a
        where a.report_id = r.id
          and a.deleted_at is null
      )
  ) as mp;

  return pg_catalog.jsonb_build_object(
    'applicable', true,
    'current_business_date', c.business_date,
    'today_submitted', today_submitted,
    'lookback_days', clamped_lookback,
    'missing_dates', missing_rows,
    'missing_photo_dates', missing_photo_rows
  );
exception
  when no_data_found or too_many_rows then
    raise exception 'sales tracking unsubmitted dates access denied' using errcode = '42501';
end;
$$;

revoke all on function public.list_branch_unsubmitted_sales_tracking_dates(uuid, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.list_branch_unsubmitted_sales_tracking_dates(uuid, uuid, integer)
  to service_role;

commit;
