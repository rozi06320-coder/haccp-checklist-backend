-- Cold Storage (Chiller & Freezer) Photo Evidence
-- Additive migration: private 1 MiB bucket, attachment metadata table, and SECURITY DEFINER RPCs.
-- Preserves all existing Cold Storage submission, schedule, and report detail RPCs unchanged.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'cold-storage-evidence',
  'cold-storage-evidence',
  false,
  1048576,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create table if not exists public.cold_storage_reading_attachments (
  id uuid primary key,
  organization_id uuid not null,
  branch_id uuid not null,
  submission_id uuid not null references public.cold_storage_submissions(id) on delete cascade,
  equipment_id text not null,
  slot text not null,
  storage_path text not null,
  original_filename text not null,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 1048576),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create unique index if not exists cold_storage_reading_attachments_active_unique_idx
  on public.cold_storage_reading_attachments (submission_id, equipment_id, slot)
  where deleted_at is null;

create index if not exists cold_storage_reading_attachments_submission_idx
  on public.cold_storage_reading_attachments (submission_id, slot, equipment_id)
  where deleted_at is null;

alter table public.cold_storage_reading_attachments enable row level security;

revoke all on table public.cold_storage_reading_attachments from public, anon, authenticated;
grant select, insert, update, delete on table public.cold_storage_reading_attachments to service_role;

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
  team_name_val text;
  actor_name_val text;
  equipment_master_id uuid;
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
    select b.name into branch_name_val from public.branches b where b.id = c.branch_id;
    select t.name into team_name_val from public.operational_teams t where t.id = c.team_id;
    select coalesce(nullif(btrim(u.full_name), ''), u.email) into actor_name_val from public.users u where u.id = actor_user_id;

    insert into public.cold_storage_submissions (
      organization_id,
      branch_id,
      supervisor_team_id,
      supervisor_user_id,
      business_date,
      branch_name_snapshot,
      team_name_snapshot,
      supervisor_name_snapshot
    )
    values (
      c.organization_id,
      c.branch_id,
      c.team_id,
      actor_user_id,
      c.business_date,
      coalesce(branch_name_val, 'Branch'),
      coalesce(team_name_val, 'Team'),
      coalesce(actor_name_val, 'Supervisor')
    )
    returning * into s;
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

create or replace function public.finalize_cold_storage_attachment(
  actor_user_id uuid,
  target_branch_id uuid,
  target_submission_id uuid,
  target_slot text,
  target_equipment_id text,
  attachment_id uuid,
  attachment_metadata jsonb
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
  v_storage_path text := nullif(btrim(attachment_metadata ->> 'storage_path'), '');
  v_original_filename text := coalesce(nullif(btrim(attachment_metadata ->> 'original_filename'), ''), 'photo.webp');
  v_mime_type text := nullif(btrim(attachment_metadata ->> 'mime_type'), '');
  v_size_bytes integer := (attachment_metadata ->> 'size_bytes')::integer;
  v_old_path text;
  inserted_row public.cold_storage_reading_attachments%rowtype;
begin
  select * into strict c from private.phase2_branch_context(actor_user_id, target_branch_id);

  select * into strict s
  from public.cold_storage_submissions x
  where x.id = target_submission_id
    and x.organization_id = c.organization_id
    and x.branch_id = c.branch_id
  for update;

  if cleaned_equipment_id is null
    or cleaned_slot is null
    or cleaned_slot !~ '^(?:[01]\d|2[0-3]):[0-5]\d$'
    or attachment_id is null
    or v_storage_path is null
    or v_mime_type not in ('image/jpeg', 'image/png', 'image/webp')
    or v_size_bytes is null
    or v_size_bytes <= 0
    or v_size_bytes > 1048576 then
    raise exception 'invalid cold storage attachment metadata' using errcode = '22023';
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

  select a.storage_path into v_old_path
  from public.cold_storage_reading_attachments a
  where a.submission_id = s.id
    and a.equipment_id = cleaned_equipment_id
    and a.slot = cleaned_slot
    and a.deleted_at is null
  for update;

  if found then
    update public.cold_storage_reading_attachments
    set deleted_at = now()
    where submission_id = s.id
      and equipment_id = cleaned_equipment_id
      and slot = cleaned_slot
      and deleted_at is null;
  end if;

  insert into public.cold_storage_reading_attachments (
    id,
    organization_id,
    branch_id,
    submission_id,
    equipment_id,
    slot,
    storage_path,
    original_filename,
    mime_type,
    size_bytes,
    created_by
  )
  values (
    attachment_id,
    s.organization_id,
    s.branch_id,
    s.id,
    cleaned_equipment_id,
    cleaned_slot,
    v_storage_path,
    left(v_original_filename, 180),
    v_mime_type,
    v_size_bytes,
    actor_user_id
  )
  returning * into inserted_row;

  return pg_catalog.jsonb_build_object(
    'old_storage_path', v_old_path,
    'attachment', pg_catalog.jsonb_build_object(
      'id', inserted_row.id,
      'submission_id', inserted_row.submission_id,
      'equipment_id', inserted_row.equipment_id,
      'slot', inserted_row.slot,
      'original_filename', inserted_row.original_filename,
      'mime_type', inserted_row.mime_type,
      'size_bytes', inserted_row.size_bytes,
      'created_at', inserted_row.created_at
    )
  );
exception
  when no_data_found or too_many_rows then
    raise exception 'cold storage attachment access denied' using errcode = '42501';
end;
$$;

create or replace function public.remove_cold_storage_attachment(
  actor_user_id uuid,
  target_branch_id uuid,
  target_submission_id uuid,
  target_slot text,
  target_equipment_id text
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
  v_old_path text;
begin
  select * into strict c from private.phase2_branch_context(actor_user_id, target_branch_id);

  select * into strict s
  from public.cold_storage_submissions x
  where x.id = target_submission_id
    and x.organization_id = c.organization_id
    and x.branch_id = c.branch_id
  for update;

  if cleaned_equipment_id is null or cleaned_slot is null then
    raise exception 'invalid cold storage attachment removal' using errcode = '22023';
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

  update public.cold_storage_reading_attachments a
  set deleted_at = now()
  where a.submission_id = s.id
    and a.equipment_id = cleaned_equipment_id
    and a.slot = cleaned_slot
    and a.deleted_at is null
  returning a.storage_path into v_old_path;

  return pg_catalog.jsonb_build_object(
    'old_storage_path', v_old_path,
    'removed', v_old_path is not null
  );
exception
  when no_data_found or too_many_rows then
    raise exception 'cold storage attachment access denied' using errcode = '42501';
end;
$$;

create or replace function public.list_cold_storage_current_attachments(
  actor_user_id uuid,
  target_branch_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c record;
  s_id uuid;
begin
  select * into strict c from private.phase2_branch_context(actor_user_id, target_branch_id);

  select x.id into s_id
  from public.cold_storage_submissions x
  where x.organization_id = c.organization_id
    and x.branch_id = c.branch_id
    and x.business_date = c.business_date;

  if s_id is null then
    return '[]'::jsonb;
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
    where a.submission_id = s_id
      and a.deleted_at is null
  ), '[]'::jsonb);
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
    if not (
      s.supervisor_user_id = actor_user_id
      and private.actor_owns_operational_team(actor_user_id, s.branch_id, s.supervisor_team_id)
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
    if not (
      s.supervisor_user_id = actor_user_id
      and private.actor_owns_operational_team(actor_user_id, s.branch_id, s.supervisor_team_id)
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

revoke all on function public.finalize_cold_storage_attachment(uuid, uuid, uuid, text, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.finalize_cold_storage_attachment(uuid, uuid, uuid, text, text, uuid, jsonb) to service_role;

revoke all on function public.remove_cold_storage_attachment(uuid, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.remove_cold_storage_attachment(uuid, uuid, uuid, text, text) to service_role;

revoke all on function public.list_cold_storage_current_attachments(uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_cold_storage_current_attachments(uuid, uuid) to service_role;

revoke all on function public.list_cold_storage_submission_attachments(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_cold_storage_submission_attachments(uuid, uuid, uuid) to service_role;

revoke all on function public.get_cold_storage_attachment_for_read(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_cold_storage_attachment_for_read(uuid, uuid, uuid) to service_role;
