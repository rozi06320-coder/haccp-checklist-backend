-- =============================================================================
-- 5. Maintenance Pagination Post-Deploy Verification (Strictly Read-Only)
-- =============================================================================
-- Verifies all 9 new public RPCs, SECURITY DEFINER, empty search_path,
-- service_role-only grants, 3 valid indexes, and preserved legacy contracts.
-- =============================================================================

-- 1. Verify all 9 new public RPCs, security attributes, and definition MD5s
SELECT
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  p.prosecdef AS security_definer,
  coalesce(array_to_string(p.proconfig, ','), '') AS config,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_exec,
  md5(pg_get_functiondef(p.oid)) AS definition_md5
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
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
ORDER BY p.proname;

-- 2. Verify all 3 new indexes exist and are valid
SELECT
  c.relname AS index_name,
  idx.indisvalid AS is_valid,
  idx.indisready AS is_ready,
  pg_get_indexdef(idx.indexrelid) AS index_definition
FROM pg_index idx
JOIN pg_class c ON c.oid = idx.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
    'maintenance_issues_org_created_id_idx',
    'maintenance_issues_org_branch_scope_created_id_idx',
    'maintenance_issue_updates_issue_created_id_idx'
  )
ORDER BY c.relname;

-- 3. Verify legacy RPCs remain present and service_role-only
SELECT
  p.proname AS legacy_function_name,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_exec,
  md5(pg_get_functiondef(p.oid)) AS definition_md5
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'list_maintenance_issues_v2',
    'list_supervisor_maintenance_issues_v2',
    'list_managed_maintenance_issues_v2',
    'list_managed_maintenance_issues',
    'list_maintenance_issue_attachments'
  )
ORDER BY p.proname;
