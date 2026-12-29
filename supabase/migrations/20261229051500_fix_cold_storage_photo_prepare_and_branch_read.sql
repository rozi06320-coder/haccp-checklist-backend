-- Fix Cold Storage (Chiller & Freezer) photo evidence upload preparation on first slot of the day
-- and align Supervisor photo read authorization with branch-shared Cold Storage access.
--
-- Root cause fixed:
--   public.prepare_cold_storage_attachment_upload referenced nonexistent c.team_id,
--   public.operational_teams, and public.users when lazily creating today's cold_storage_submissions row.
--   private.phase2_branch_context returns legacy_team_id, branch_name, and actor_name directly.
--   Using branch_revision = 0 preserves optimistic concurrency alignment with expected_revision = 0
--   for the subsequent draft save or slot submit on the first slot of the business day.

create or replace function public.prepare_cold_storage_attachment_upload(
  actor_user_id uuid,
  target_branch_id uuid,
  target_slot text,
  target_equipment_id text,
  attachment_id uuid,
  attachment_mime_type text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c record;
  s public.cold_storage_submissions%rowtype;
  cleaned_equipment_id text := nullif(btrim(target_equipment_id), '');
  cleaned_slot text := nullif(btrim(target_slot), '');
  branch_name_val text;
  actor_name_val text;
  team_name_val text;
begin
  select * into strict c from private.phase2_branch_context(actor_user_id, target_branch_id);

  if cleaned_equipment_id is null
    or cleaned_slot is null
    or cleaned_slot !~ '^(?:[01]\d|2[0-3]):[0-5]\d$'
    or attachment_id is null
    or attachment_mime_type not in ('image/jpeg', 'image/png', 'image/webp') then
    raise exception 'invalid cold storage attachment upload request' using errcode = '22023';
  end if;

  if not exists (
    select 1
    from public.branch_cold_storage_equipment master
    where master.organization_id = c.organization_id
      and master.branch_id = c.branch_id
      and master.id::text = cleaned_equipment_id
      and master.active
  ) and not exists (
    select 1
    from public.cold_storage_submissions existing_sub
    join public.cold_storage_equipment snap on snap.submission_id = existing_sub.id
    where existing_sub.organization_id = c.organization_id
      and existing_sub.branch_id = c.branch_id
      and existing_sub.business_date = c.business_date
      and snap.equipment_id = cleaned_equipment_id
      and snap.active
  ) then
    raise exception 'cold storage equipment not eligible' using errcode = '22023';
  end if;

  select * into s
  from public.cold_storage_submissions x
  where x.organization_id = c.organization_id
    and x.branch_id = c.branch_id
    and x.business_date = c.business_date
  for update;

  if not found then
    branch_name_val := coalesce(nullif(btrim(c.branch_name), ''), 'Branch');
    actor_name_val := coalesce(nullif(btrim(c.actor_name), ''), 'Supervisor');
    team_name_val := actor_name_val || ' Team';

    insert into public.cold_storage_submissions (
      organization_id,
      branch_id,
      supervisor_team_id,
      supervisor_user_id,
      business_date,
      state,
      branch_name_snapshot,
      team_name_snapshot,
      supervisor_name_snapshot,
      branch_revision,
      updated_by_user_id
    )
    values (
      c.organization_id,
      c.branch_id,
      c.legacy_team_id,
      actor_user_id,
      c.business_date,
      'draft',
      branch_name_val,
      team_name_val,
      actor_name_val,
      0,
      actor_user_id
    )
    on conflict (organization_id, branch_id, business_date) do nothing
    returning * into s;

    if s.id is null then
      select * into strict s
      from public.cold_storage_submissions x
      where x.organization_id = c.organization_id
        and x.branch_id = c.branch_id
        and x.business_date = c.business_date
      for update;
    end if;
  end if;

  if exists (
    select 1
    from public.cold_storage_readings r
    where r.submission_id = s.id
      and r.slot = cleaned_slot
      and r.submitted_at is not null
  ) then
    raise exception 'cold storage slot already submitted' using errcode = '55000';
  end if;

  return pg_catalog.jsonb_build_object(
    'submission_id', s.id,
    'organization_id', s.organization_id,
    'branch_id', s.branch_id,
    'business_date', s.business_date,
    'slot', cleaned_slot,
    'equipment_id', cleaned_equipment_id
  );
exception
  when no_data_found or too_many_rows then
    raise exception 'cold storage attachment access denied' using errcode = '42501';
end;
$$;

create or replace function public.list_cold_storage_submission_attachments(
  actor_user_id uuid,
  target_submission_id uuid,
  target_organization_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.cold_storage_submissions%rowtype;
begin
  select * into strict s
  from public.cold_storage_submissions x
  where x.id = target_submission_id;

  if target_organization_id is not null then
    if s.organization_id <> target_organization_id
      or not private.actor_manages_active_organization(actor_user_id, target_organization_id) then
      raise exception 'cold storage attachment access denied' using errcode = '42501';
    end if;
  else
    if not exists (
      select 1
      from private.phase2_branch_context(actor_user_id, s.branch_id) ctx
      where ctx.organization_id = s.organization_id
    ) then
      raise exception 'cold storage attachment access denied' using errcode = '42501';
    end if;
  end if;

  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', a.id,
      'submission_id', a.submission_id,
      'equipment_id', a.equipment_id,
      'slot', a.slot,
      'storage_path', a.storage_path,
      'original_filename', a.original_filename,
      'mime_type', a.mime_type,
      'size_bytes', a.size_bytes,
      'created_at', a.created_at
    ) order by a.slot, a.equipment_id)
    from public.cold_storage_reading_attachments a
    where a.submission_id = s.id
      and a.deleted_at is null
  ), '[]'::jsonb);
exception
  when no_data_found or too_many_rows then
    raise exception 'cold storage attachment access denied' using errcode = '42501';
end;
$$;

create or replace function public.get_cold_storage_attachment_for_read(
  actor_user_id uuid,
  target_attachment_id uuid,
  target_organization_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.cold_storage_reading_attachments%rowtype;
  s public.cold_storage_submissions%rowtype;
begin
  if actor_user_id is null or target_attachment_id is null then
    raise exception 'invalid cold storage attachment read' using errcode = '22023';
  end if;

  select * into strict a
  from public.cold_storage_reading_attachments x
  where x.id = target_attachment_id
    and x.deleted_at is null;

  select * into strict s
  from public.cold_storage_submissions sub
  where sub.id = a.submission_id;

  if target_organization_id is not null then
    if s.organization_id <> target_organization_id
      or not private.actor_manages_active_organization(actor_user_id, target_organization_id) then
      raise exception 'cold storage attachment access denied' using errcode = '42501';
    end if;
  else
    if not exists (
      select 1
      from private.phase2_branch_context(actor_user_id, s.branch_id) ctx
      where ctx.organization_id = s.organization_id
    ) then
      raise exception 'cold storage attachment access denied' using errcode = '42501';
    end if;
  end if;

  return pg_catalog.jsonb_build_object(
    'id', a.id,
    'submission_id', a.submission_id,
    'equipment_id', a.equipment_id,
    'slot', a.slot,
    'storage_path', a.storage_path,
    'original_filename', a.original_filename,
    'mime_type', a.mime_type,
    'size_bytes', a.size_bytes
  );
exception
  when no_data_found or too_many_rows then
    raise exception 'cold storage attachment access denied' using errcode = '42501';
end;
$$;

revoke all on function public.prepare_cold_storage_attachment_upload(uuid, uuid, text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.prepare_cold_storage_attachment_upload(uuid, uuid, text, text, uuid, text) to service_role;

revoke all on function public.list_cold_storage_submission_attachments(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_cold_storage_submission_attachments(uuid, uuid, uuid) to service_role;

revoke all on function public.get_cold_storage_attachment_for_read(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_cold_storage_attachment_for_read(uuid, uuid, uuid) to service_role;
