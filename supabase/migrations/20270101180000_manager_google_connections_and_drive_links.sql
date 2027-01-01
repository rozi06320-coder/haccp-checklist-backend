-- Manager Google Workspace OAuth connections + Branch Cash Control / Cash Deposit Google Sheet links.
begin;

create table if not exists public.manager_google_connections (
  user_id uuid not null references public.profiles(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  google_email text not null check (
    google_email = lower(btrim(google_email))
    and length(google_email) between 5 and 320
    and position('@' in google_email) > 1
  ),
  google_subject text not null check (length(btrim(google_subject)) between 1 and 255),
  scopes text[] not null default array[]::text[],
  refresh_token_ciphertext text not null check (length(refresh_token_ciphertext) >= 32),
  connected_at timestamptz not null default pg_catalog.statement_timestamp(),
  updated_at timestamptz not null default pg_catalog.statement_timestamp(),
  primary key (user_id, organization_id)
);

alter table public.manager_google_connections enable row level security;
revoke all on table public.manager_google_connections from public, anon, authenticated;
grant select, insert, update, delete on table public.manager_google_connections to service_role;

create table if not exists public.branch_cash_control_drive_links (
  branch_id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  drive_folder_id text check (drive_folder_id is null or drive_folder_id ~ '^[A-Za-z0-9_-]{10,128}$'),
  drive_sheet_id text not null check (drive_sheet_id ~ '^[A-Za-z0-9_-]{10,128}$'),
  drive_sheet_name text not null check (length(btrim(drive_sheet_name)) between 1 and 255),
  credential_scope text not null check (credential_scope in ('branch', 'manager')),
  credential_user_id uuid references public.profiles(id) on delete set null,
  linked_by_user_id uuid not null references public.profiles(id) on delete restrict,
  last_synced_at timestamptz,
  updated_at timestamptz not null default pg_catalog.statement_timestamp(),
  constraint branch_cash_control_drive_links_branch_scope_fkey
    foreign key (branch_id, organization_id)
    references public.branches(id, organization_id) on delete cascade
);

create index if not exists branch_cash_control_drive_links_org_idx
  on public.branch_cash_control_drive_links (organization_id);

alter table public.branch_cash_control_drive_links enable row level security;
revoke all on table public.branch_cash_control_drive_links from public, anon, authenticated;
grant select, insert, update, delete on table public.branch_cash_control_drive_links to service_role;

commit;
