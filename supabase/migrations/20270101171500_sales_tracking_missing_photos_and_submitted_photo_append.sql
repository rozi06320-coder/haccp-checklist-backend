-- Branch Supervisor Sales Tracking:
-- 1. Exclude Branch Day Off dates from unsubmitted-date reminders.
-- 2. Return missing_photo_dates (authoritative submitted reports with 0 active photos).
-- 3. Allow append-only evidence photo uploads (max 3, no replace/delete) on authoritative submitted reports.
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
      'current_business_date', c.current_business_date,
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
      and rc.business_date = c.current_business_date
      and r.state = 'submitted'
      and r.submitted_at is not null
  ) into today_submitted;

  end_date := c.current_business_date - 1;
  start_date := greatest(
    b.created_business_date,
    date '2026-10-27',
    c.current_business_date - clamped_lookback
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
      and rc.business_date <= c.current_business_date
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
    'current_business_date', c.current_business_date,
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

create or replace function public.prepare_sales_tracking_attachment_upload(
  actor_user_id uuid,
  target_branch_id uuid,
  target_business_date date,
  target_report_id uuid,
  expected_revision bigint,
  attachment_id uuid,
  attachment_mime_type text,
  replacement_attachment_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c record;
  s public.sales_tracking_reports%rowtype;
  replacement public.sales_tracking_attachments%rowtype;
  active_count integer;
begin
  select * into strict c from private.phase2_branch_context(actor_user_id, target_branch_id);
  if target_business_date is null or target_business_date > c.business_date then
    raise exception 'invalid sales tracking business date' using errcode = '22023';
  end if;
  if attachment_id is null or attachment_mime_type not in ('image/jpeg', 'image/png', 'image/webp') then
    raise exception 'invalid sales tracking attachment' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(c.organization_id::text || ':' || c.branch_id::text || ':' || target_business_date::text || ':sales_tracking', 0)
  );
  if target_report_id is null then
    select e.report_id into target_report_id
    from public.ensure_sales_tracking_draft_report(actor_user_id, target_branch_id, target_business_date) e;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(c.organization_id::text || ':' || c.branch_id::text || ':' || target_report_id::text || ':sales_tracking_photo', 0)
  );
  select r.* into s
  from public.sales_tracking_reports r
  where r.id = target_report_id
    and r.organization_id = c.organization_id
    and r.branch_id = c.branch_id
    and r.business_date = target_business_date
  for update;
  if not found then
    raise exception 'sales tracking report not found' using errcode = 'P0002';
  end if;

  if s.state = 'submitted' then
    if replacement_attachment_id is not null then
      raise exception 'sales tracking already submitted' using errcode = '23505';
    end if;
    if not exists(
      select 1
      from public.sales_tracking_report_cases rc
      where rc.id = s.case_id
        and rc.authoritative_report_id = s.id
    ) then
      raise exception 'sales tracking already submitted' using errcode = '23505';
    end if;
  elsif s.state <> 'draft' then
    raise exception 'sales tracking already submitted' using errcode = '23505';
  end if;

  if s.branch_revision <> expected_revision then
    raise sqlstate 'PT409' using message = 'sales tracking changed';
  end if;

  select count(*) into active_count
  from public.sales_tracking_attachments a
  where a.report_id = s.id and a.deleted_at is null;

  if replacement_attachment_id is not null then
    select a.* into replacement
    from public.sales_tracking_attachments a
    where a.id = replacement_attachment_id
      and a.report_id = s.id
      and a.deleted_at is null
    for update;
    if not found then
      raise exception 'sales tracking attachment not found' using errcode = 'P0002';
    end if;
  elsif active_count >= 3 then
    raise exception 'maximum sales tracking photos reached' using errcode = '23505';
  end if;

  return pg_catalog.jsonb_build_object(
    'report_id', s.id,
    'organization_id', s.organization_id,
    'branch_id', s.branch_id,
    'business_date', s.business_date,
    'revision', s.branch_revision,
    'attachment_id', attachment_id
  );
exception
  when no_data_found or too_many_rows then
    raise exception 'sales tracking photo denied' using errcode = '42501';
end;
$$;

revoke all on function public.prepare_sales_tracking_attachment_upload(uuid, uuid, date, uuid, bigint, uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.prepare_sales_tracking_attachment_upload(uuid, uuid, date, uuid, bigint, uuid, text, uuid)
  to service_role;

create or replace function public.finalize_sales_tracking_attachment_v2(
  actor_user_id uuid,
  target_branch_id uuid,
  target_report_id uuid,
  expected_revision bigint,
  attachment_id uuid,
  attachment_metadata jsonb,
  replacement_attachment_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c record;
  s public.sales_tracking_reports%rowtype;
  replacement public.sales_tracking_attachments%rowtype;
  created public.sales_tracking_attachments%rowtype;
  active_count integer;
  selected_order smallint;
begin
  select * into strict c from private.phase2_branch_context(actor_user_id, target_branch_id);
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(c.organization_id::text || ':' || c.branch_id::text || ':' || target_report_id::text || ':sales_tracking_photo', 0)
  );
  select * into s
  from public.sales_tracking_reports r
  where r.id = target_report_id
    and r.organization_id = c.organization_id
    and r.branch_id = c.branch_id
  for update;
  if not found then
    raise exception 'sales tracking report not found' using errcode = 'P0002';
  end if;

  if s.state = 'submitted' then
    if replacement_attachment_id is not null then
      raise exception 'sales tracking already submitted' using errcode = '23505';
    end if;
    if not exists(
      select 1
      from public.sales_tracking_report_cases rc
      where rc.id = s.case_id
        and rc.authoritative_report_id = s.id
    ) then
      raise exception 'sales tracking already submitted' using errcode = '23505';
    end if;
  elsif s.state <> 'draft' then
    raise exception 'sales tracking already submitted' using errcode = '23505';
  end if;

  if s.branch_revision <> expected_revision then
    raise sqlstate 'PT409' using message = 'sales tracking changed';
  end if;

  if attachment_metadata->>'storage_path' <> c.organization_id::text || '/' || c.branch_id::text || '/sales-tracking/' || s.id::text || '/' || attachment_id::text || (
    case attachment_metadata->>'mime_type'
      when 'image/jpeg' then '.jpg'
      when 'image/png' then '.png'
      when 'image/webp' then '.webp'
      else ''
    end
  ) then
    raise exception 'invalid sales tracking attachment path' using errcode = '22023';
  end if;

  perform 1 from public.sales_tracking_attachments a where a.report_id = s.id and a.deleted_at is null for update;
  select count(*) into active_count from public.sales_tracking_attachments a where a.report_id = s.id and a.deleted_at is null;

  if replacement_attachment_id is not null then
    select * into replacement
    from public.sales_tracking_attachments a
    where a.id = replacement_attachment_id
      and a.report_id = s.id
      and a.deleted_at is null
    for update;
    if not found then
      raise exception 'sales tracking attachment not found' using errcode = 'P0002';
    end if;
    selected_order := replacement.display_order;
    update public.sales_tracking_attachments
    set deleted_at = now(), deleted_by_user_id = actor_user_id
    where id = replacement.id;
  else
    if active_count >= 3 then
      raise exception 'maximum sales tracking photos reached' using errcode = '23505';
    end if;
    select candidate into selected_order
    from pg_catalog.generate_series(1, 3) candidate
    where not exists(
      select 1 from public.sales_tracking_attachments a
      where a.report_id = s.id and a.deleted_at is null and a.display_order = candidate
    )
    order by candidate
    limit 1;
  end if;

  insert into public.sales_tracking_attachments(
    id, organization_id, branch_id, report_id, storage_path, original_filename, mime_type, size_bytes, uploaded_by_user_id, display_order
  )
  values(
    attachment_id, c.organization_id, c.branch_id, s.id,
    attachment_metadata->>'storage_path',
    attachment_metadata->>'original_filename',
    attachment_metadata->>'mime_type',
    (attachment_metadata->>'size_bytes')::bigint,
    actor_user_id,
    selected_order
  )
  returning * into created;

  return pg_catalog.jsonb_build_object(
    'attachments', private.sales_tracking_attachments_json(s.id),
    'old_storage_path', replacement.storage_path
  );
exception
  when no_data_found or too_many_rows then
    raise exception 'sales tracking photo denied' using errcode = '42501';
end;
$$;

revoke all on function public.finalize_sales_tracking_attachment_v2(uuid, uuid, uuid, bigint, uuid, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.finalize_sales_tracking_attachment_v2(uuid, uuid, uuid, bigint, uuid, jsonb, uuid)
  to service_role;

notify pgrst, 'reload schema';

commit;
