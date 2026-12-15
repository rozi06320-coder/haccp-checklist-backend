-- =============================================================================
-- 1. Maintenance Pagination Production Diagnostic (Strictly Read-Only)
-- =============================================================================
-- No writes, no EXPLAIN ANALYZE, no stats reset, no PII or private storage paths.
-- =============================================================================

-- Table sizes, estimated live rows, dead tuples, sequential vs index scans
SELECT
  s.schemaname,
  s.relname AS table_name,
  s.n_live_tup AS estimated_live_rows,
  s.n_dead_tup AS dead_tuples,
  pg_size_pretty(pg_relation_size(s.relid)) AS heap_size,
  pg_size_pretty(pg_indexes_size(s.relid)) AS indexes_size,
  pg_size_pretty(pg_total_relation_size(s.relid)) AS total_size,
  s.seq_scan,
  s.seq_tup_read,
  s.idx_scan,
  s.idx_tup_fetch,
  s.last_autovacuum,
  s.last_autoanalyze
FROM pg_stat_user_tables s
WHERE s.schemaname = 'public'
  AND s.relname IN (
    'maintenance_issues',
    'maintenance_issue_updates',
    'maintenance_issue_attachments',
    'maintenance_purchase_logs',
    'maintenance_purchase_attachments',
    'maintenance_memberships',
    'maintenance_access_users'
  )
ORDER BY pg_total_relation_size(s.relid) DESC;

-- Existing index definitions and scan counts
SELECT
  ui.relname AS table_name,
  ui.indexrelname AS index_name,
  pg_size_pretty(pg_relation_size(ui.indexrelid)) AS index_size,
  ui.idx_scan,
  idx.indisvalid AS is_valid,
  pg_get_indexdef(ui.indexrelid) AS index_definition
FROM pg_stat_user_indexes ui
JOIN pg_index idx ON idx.indexrelid = ui.indexrelid
WHERE ui.schemaname = 'public'
  AND ui.relname IN ('maintenance_issues', 'maintenance_issue_updates', 'maintenance_issue_attachments')
ORDER BY ui.relname, ui.indexrelname;

-- Legacy Maintenance RPC definition hashes and EXECUTE grants
SELECT
  n.nspname AS schema_name,
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  p.prosecdef AS security_definer,
  md5(pg_get_functiondef(p.oid)) AS definition_md5,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'private')
  AND p.proname IN (
    'list_maintenance_issues_v2',
    'list_supervisor_maintenance_issues_v2',
    'list_managed_maintenance_issues_v2',
    'list_managed_maintenance_issues',
    'list_maintenance_issue_attachments',
    'maintenance_issue_json',
    'maintenance_issue_updates_json',
    'actor_can_maintain_organization',
    'require_supervisor_maintenance_branch',
    'actor_manages_active_organization'
  )
ORDER BY n.nspname, p.proname, identity_args;

-- Active lock and wait diagnostics on Maintenance relations
SELECT
  a.pid,
  a.state,
  a.wait_event_type,
  a.wait_event,
  now() - a.query_start AS query_duration,
  c.relname AS locked_relation,
  l.mode AS lock_mode,
  l.granted
FROM pg_locks l
JOIN pg_class c ON c.oid = l.relation
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_stat_activity a ON a.pid = l.pid
WHERE n.nspname = 'public'
  AND c.relname LIKE 'maintenance_%'
ORDER BY l.granted ASC, query_duration DESC NULLS LAST;
