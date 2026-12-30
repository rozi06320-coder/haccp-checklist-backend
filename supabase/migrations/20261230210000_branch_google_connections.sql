-- Branch-level Google Workspace (Gmail + Drive/Sheets) OAuth connection storage.
-- Stores one active Google connection per branch with encrypted refresh token.
begin;

create table if not exists public.branch_google_connections (
  branch_id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete restrict,
  google_email text not null check (
    google_email = lower(btrim(google_email))
    and length(google_email) between 5 and 320
    and position('@' in google_email) > 1
  ),
  google_subject text not null check (length(btrim(google_subject)) between 1 and 255),
  scopes text[] not null default array[]::text[],
  refresh_token_ciphertext text not null check (length(refresh_token_ciphertext) >= 32),
  drive_folder_id text check (drive_folder_id is null or drive_folder_id ~ '^[A-Za-z0-9_-]{10,128}$'),
  drive_sheet_id text check (drive_sheet_id is null or drive_sheet_id ~ '^[A-Za-z0-9_-]{10,128}$'),
  connected_by_user_id uuid not null references public.profiles(id) on delete restrict,
  connected_at timestamptz not null default pg_catalog.statement_timestamp(),
  updated_at timestamptz not null default pg_catalog.statement_timestamp(),
  constraint branch_google_connections_branch_scope_fkey
    foreign key (branch_id, organization_id)
    references public.branches(id, organization_id) on delete cascade
);

create index if not exists branch_google_connections_org_idx
  on public.branch_google_connections (organization_id, google_email);

alter table public.branch_google_connections enable row level security;

revoke all on table public.branch_google_connections from public, anon, authenticated;
grant select, insert, update, delete on table public.branch_google_connections to service_role;

commit;
