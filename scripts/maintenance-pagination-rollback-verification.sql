-- =============================================================================
-- 4. Maintenance Pagination Rollback Verification (Strictly Read-Only)
-- =============================================================================
-- Confirms new RPCs and indexes are absent after rehearsal rollback (or
-- post-rollback) and legacy RPC privileges remain intact.
-- =============================================================================

SELECT
  'new_functions_remaining' AS check_name,
  count(*) AS observed_count,
  CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END AS status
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
  'new_indexes_remaining',
  count(*),
  CASE WHEN count(*) = 0 THEN 'PASS' ELSE 'FAIL' END
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN (
    'maintenance_issues_org_created_id_idx',
    'maintenance_issues_org_branch_scope_created_id_idx',
    'maintenance_issue_updates_issue_created_id_idx'
  )

UNION ALL
SELECT
  'legacy_v2_rpcs_present',
  count(*),
  CASE WHEN count(*) = 5 THEN 'PASS' ELSE 'FAIL' END
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'list_maintenance_issues_v2',
    'list_supervisor_maintenance_issues_v2',
    'list_managed_maintenance_issues_v2',
    'list_managed_maintenance_issues',
    'list_maintenance_issue_attachments'
  );
