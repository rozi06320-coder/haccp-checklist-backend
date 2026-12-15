-- =============================================================================
-- 1. Phase 4C Production Diagnostic (Strictly Read-Only, SQL Editor Safe)
-- =============================================================================
-- No writes, no EXPLAIN ANALYZE, no stats reset, no PII or private storage paths.
-- Consolidated final SELECT ensures all checks are visible in Supabase SQL Editor.
-- =============================================================================

SET statement_timeout = '5000';
SET lock_timeout = '2000';

WITH table_stats AS (
  SELECT
    'table:' || s.relname AS item_name,
    'rows=' || s.n_live_tup || ', dead=' || s.n_dead_tup || ', size=' || pg_size_pretty(pg_total_relation_size(s.relid)) || ', seq_scan=' || s.seq_scan || ', idx_scan=' || s.idx_scan AS detail,
    true AS ok
  FROM pg_stat_user_tables s
  WHERE s.schemaname = 'public'
    AND s.relname IN ('maintenance_issues', 'maintenance_issue_updates', 'maintenance_issue_attachments')
),
rpc_stats AS (
  SELECT
    'rpc:' || p.proname AS item_name,
    'md5=' || md5(pg_get_functiondef(p.oid)) || ', anon=' || has_function_privilege('anon', p.oid, 'EXECUTE') || ', auth=' || has_function_privilege('authenticated', p.oid, 'EXECUTE') || ', service_role=' || has_function_privilege('service_role', p.oid, 'EXECUTE') AS detail,
    (NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE') AND has_function_privilege('service_role', p.oid, 'EXECUTE')) AS ok
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'list_maintenance_issues_v2',
      'list_supervisor_maintenance_issues_v2',
      'list_managed_maintenance_issues_v2',
      'list_managed_maintenance_issues',
      'list_maintenance_issue_attachments',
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
)
SELECT item_name, CASE WHEN ok THEN 'OK' ELSE 'WARN' END AS status, detail
FROM (
  SELECT * FROM table_stats
  UNION ALL
  SELECT * FROM rpc_stats
) combined
ORDER BY item_name;
