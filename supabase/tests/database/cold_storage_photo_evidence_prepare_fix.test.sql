begin;
select plan(10);

do $$
declare
  v_org_id uuid := '99000000-0000-4000-8000-000000000001';
  v_other_org_id uuid := '99000000-0000-4000-8000-000000000002';
  v_branch_id uuid := '99000000-0000-4000-8000-000000000011';
  v_other_branch_id uuid := '99000000-0000-4000-8000-000000000012';
  v_sup1 uuid := '99000000-0000-4000-8000-000000000101';
  v_sup2 uuid := '99000000-0000-4000-8000-000000000102';
  v_other_sup uuid := '99000000-0000-4000-8000-000000000103';
  v_mgr uuid := '99000000-0000-4000-8000-000000000104';
  v_equip_id uuid := '99000000-0000-4000-8000-000000000201';
begin
  insert into auth.users (id, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  values
    (v_sup1, 'sup1-cs-fix@example.test', 'x', now(), now(), now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_sup2, 'sup2-cs-fix@example.test', 'x', now(), now(), now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_other_sup, 'other-sup-cs-fix@example.test', 'x', now(), now(), now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_mgr, 'mgr-cs-fix@example.test', 'x', now(), now(), now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

  insert into public.profiles (id, full_name, must_change_password)
  values
    (v_sup1, 'Supervisor One', false),
    (v_sup2, 'Supervisor Two', false),
    (v_other_sup, 'Other Supervisor', false),
    (v_mgr, 'Org Manager', false)
  on conflict (id) do update set full_name = excluded.full_name, must_change_password = false, disabled_at = null;

  insert into public.organizations (id, name, slug, active)
  values
    (v_org_id, 'Fix Test Org', 'fix-test-org', true),
    (v_other_org_id, 'Other Fix Org', 'other-fix-org', true);

  insert into public.organization_memberships (organization_id, user_id, role, active)
  values
    (v_org_id, v_mgr, 'organization_manager', true);

  insert into public.branches (id, organization_id, code, name, timezone, active)
  values
    (v_branch_id, v_org_id, 'FIX1', 'Fix Branch 1', 'Asia/Riyadh', true),
    (v_other_branch_id, v_other_org_id, 'FIX2', 'Other Branch 2', 'Asia/Riyadh', true);

  insert into public.branch_memberships (branch_id, user_id, role)
  values
    (v_branch_id, v_sup1, 'branch_manager'),
    (v_branch_id, v_sup2, 'branch_manager'),
    (v_other_branch_id, v_other_sup, 'branch_manager');

  insert into public.branch_cold_storage_equipment (id, organization_id, branch_id, equipment_code, name, equipment_type, active, created_by)
  values
    (v_equip_id, v_org_id, v_branch_id, 'CK1', 'Chiller for Beef', 'refrigerator', true, v_sup1);
end $$;

-- 1. First-slot prepare succeeds even when NO cold_storage_submissions row exists yet for today
select lives_ok(
  $$
  select public.prepare_cold_storage_attachment_upload(
    '99000000-0000-4000-8000-000000000101'::uuid,
    '99000000-0000-4000-8000-000000000011'::uuid,
    '06:00',
    '99000000-0000-4000-8000-000000000201',
    '99000000-0000-4000-8000-000000000301'::uuid,
    'image/webp'
  );
  $$,
  'prepare_cold_storage_attachment_upload succeeds on first slot with no prior submission row'
);

-- 2. Lazily created submission has branch_revision = 0 and state = draft
select is(
  (select branch_revision from public.cold_storage_submissions where branch_id = '99000000-0000-4000-8000-000000000011'::uuid limit 1),
  0::bigint,
  'lazily created cold_storage_submissions row starts at branch_revision = 0'
);

select is(
  (select state from public.cold_storage_submissions where branch_id = '99000000-0000-4000-8000-000000000011'::uuid limit 1),
  'draft',
  'lazily created cold_storage_submissions row starts in draft state'
);

-- 3. Finalize attachment succeeds on the lazily created submission
select lives_ok(
  $$
  select public.finalize_cold_storage_attachment(
    '99000000-0000-4000-8000-000000000101'::uuid,
    '99000000-0000-4000-8000-000000000011'::uuid,
    (select id from public.cold_storage_submissions where branch_id = '99000000-0000-4000-8000-000000000011'::uuid limit 1),
    '06:00',
    '99000000-0000-4000-8000-000000000201',
    '99000000-0000-4000-8000-000000000301'::uuid,
    jsonb_build_object(
      'storage_path', '99000000-0000-4000-8000-000000000001/99000000-0000-4000-8000-000000000011/cold-storage/sub/0600/att.webp',
      'original_filename', 'ck1.webp',
      'mime_type', 'image/webp',
      'size_bytes', 12345
    )
  );
  $$,
  'finalize_cold_storage_attachment succeeds on lazily created submission'
);

-- 4. Second supervisor in the SAME branch (without legacy team) can list and read the attachment
select is(
  jsonb_array_length(public.list_cold_storage_submission_attachments(
    '99000000-0000-4000-8000-000000000102'::uuid,
    (select id from public.cold_storage_submissions where branch_id = '99000000-0000-4000-8000-000000000011'::uuid limit 1),
    null
  )),
  1,
  'branch-shared second supervisor can list submission attachments'
);

select is(
  (public.get_cold_storage_attachment_for_read(
    '99000000-0000-4000-8000-000000000102'::uuid,
    '99000000-0000-4000-8000-000000000301'::uuid,
    null
  ) ->> 'id'),
  '99000000-0000-4000-8000-000000000301',
  'branch-shared second supervisor can read attachment metadata'
);

-- 5. Organization manager can read attachment metadata
select is(
  (public.get_cold_storage_attachment_for_read(
    '99000000-0000-4000-8000-000000000104'::uuid,
    '99000000-0000-4000-8000-000000000301'::uuid,
    '99000000-0000-4000-8000-000000000001'::uuid
  ) ->> 'id'),
  '99000000-0000-4000-8000-000000000301',
  'organization manager can read attachment metadata'
);

-- 6. Cross-branch supervisor is denied (42501)
select throws_ok(
  $$
  select public.get_cold_storage_attachment_for_read(
    '99000000-0000-4000-8000-000000000103'::uuid,
    '99000000-0000-4000-8000-000000000301'::uuid,
    null
  );
  $$,
  '42501',
  'cold storage attachment access denied',
  'cross-branch supervisor is denied attachment read'
);

-- 7. Service-role-only grants preserved
select is(
  has_function_privilege('authenticated', 'public.prepare_cold_storage_attachment_upload(uuid,uuid,text,text,uuid,text)', 'EXECUTE'),
  false,
  'authenticated cannot execute prepare_cold_storage_attachment_upload'
);

select is(
  has_function_privilege('service_role', 'public.prepare_cold_storage_attachment_upload(uuid,uuid,text,text,uuid,text)', 'EXECUTE'),
  true,
  'service_role can execute prepare_cold_storage_attachment_upload'
);

select * from finish();
rollback;
