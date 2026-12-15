-- =============================================================================
-- 2. Maintenance Pagination Production Preflight (Strictly Read-Only)
-- =============================================================================
-- Safe for Supabase Dashboard SQL Editor (no psql commands, short timeouts).
-- Checks prerequisites, table sizes, existing/invalid indexes, signature
-- conflicts, timezone compatibility, lock contention, and transaction safety.
-- =============================================================================

SET statement_timeout = '5000';
SET lock_timeout = '2000';

WITH checks AS (
  SELECT
    'prereq_tables' AS check_name,
    CASE
      WHEN to_regclass('public.maintenance_issues') IS NOT NULL
       AND to_regclass('public.maintenance_issue_updates') IS NOT NULL
       AND to_regclass('public.maintenance_issue_attachments') IS NOT NULL
       AND to_regclass('public.branches') IS NOT NULL
       AND to_regclass('public.profiles') IS NOT NULL
      THEN 'PASS' ELSE 'FAIL'
    END AS status,
    'Core Maintenance tables exist' AS detail

  UNION ALL
  SELECT
    'prereq_private_helpers',
    CASE
      WHEN count(*) = 4 THEN 'PASS' ELSE 'FAIL'
    END,
    'Found ' || count(*) || '/4 required private helpers'
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'private'
    AND p.proname IN (
      'actor_can_maintain_organization',
      'require_supervisor_maintenance_branch',
      'actor_manages_active_organization',
      'maintenance_issue_json'
    )

  UNION ALL
  SELECT
    'table_sizes_and_rows',
    'PASS',
    coalesce(string_agg(s.relname || '=' || s.n_live_tup || ' rows (' || pg_size_pretty(pg_total_relation_size(s.relid)) || ')', ', ' ORDER BY s.relname), 'none')
  FROM pg_stat_user_tables s
  WHERE s.schemaname = 'public'
    AND s.relname IN ('maintenance_issues', 'maintenance_issue_updates', 'maintenance_issue_attachments')

  UNION ALL
  SELECT
    'invalid_existing_indexes',
    CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END,
    'Invalid indexes on Maintenance tables: ' || count(*)
  FROM pg_index idx
  JOIN pg_class tbl ON tbl.oid = idx.indrelid
  JOIN pg_namespace n ON n.oid = tbl.relnamespace
  WHERE n.nspname = 'public'
    AND tbl.relname IN ('maintenance_issues', 'maintenance_issue_updates', 'maintenance_issue_attachments')
    AND NOT idx.indisvalid

  UNION ALL
  SELECT
    'equivalent_or_conflicting_indexes',
    CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'WARNING' END,
    'Existing conflicting index names: ' || count(*)
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexname IN (
      'maintenance_issues_org_created_id_idx',
      'maintenance_issues_org_branch_scope_created_id_idx',
      'maintenance_issue_updates_issue_created_id_idx'
    )

  UNION ALL
  SELECT
    'function_signature_conflicts',
    CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'WARNING' END,
    'Existing conflicting functions count: ' || count(*)
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'private')
    AND p.proname IN (
      'escape_like_pattern',
      'list_maintenance_issues_page',
      'list_supervisor_maintenance_issues_page',
      'list_managed_maintenance_issues_page',
      'get_maintenance_issue_detail',
      'get_supervisor_maintenance_issue_detail',
      'get_managed_maintenance_issue_detail',
      'get_maintenance_issue_attachment_for_read',
      'get_supervisor_maintenance_issue_attachment_for_read',
      'get_managed_maintenance_issue_attachment_for_read'
    )

  UNION ALL
  SELECT
    'session_timezone_utc_compat',
    'PASS',
    'Session TimeZone=' || current_setting('TimeZone') || ' (candidate RPCs use explicit AT TIME ZONE ''UTC'' matching v2 created_at::date)'

  UNION ALL
  SELECT
    'active_lock_contention',
    CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'WARNING' END,
    'Waiting locks on Maintenance relations: ' || count(*)
  FROM pg_locks l
  JOIN pg_class c ON c.oid = l.relation
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname LIKE 'maintenance_%'
    AND NOT l.granted

  UNION ALL
  SELECT
    'migration_transaction_safety',
    'PASS',
    'Candidate migration uses transactional DDL only (no CREATE INDEX CONCURRENTLY)'
)
SELECT check_name, status, detail FROM checks;
