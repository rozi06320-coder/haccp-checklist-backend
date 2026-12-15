-- =============================================================================
-- 5. Phase 4C Post-Deploy Verification (Strictly Read-Only, SQL Editor Safe)
-- =============================================================================
-- Raises exception if Phase 4C RPCs, grants, index, Phase 4A, or legacy RPCs fail.
-- Ends with a single consolidated SELECT for Supabase SQL Editor visibility.
-- =============================================================================

SET statement_timeout = '5000';
SET lock_timeout = '2000';

DO $$
DECLARE
  v_bad_grants integer;
  v_p4c_count integer;
  v_p4a_count integer;
  v_leg_count integer;
  v_idx_valid boolean;
BEGIN
  SELECT count(*) INTO v_p4c_count
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN ('list_maintenance_issues_page_v2', 'list_managed_maintenance_issues_page_v2')
    AND p.prosecdef = true
    AND array_to_string(p.proconfig, ',') = 'search_path=""';
  IF v_p4c_count <> 2 THEN
    RAISE EXCEPTION 'Postdeploy failed: expected 2 hardened Phase 4C RPCs, found %', v_p4c_count;
  END IF;

  SELECT count(*) INTO v_bad_grants
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'list_maintenance_issues_page_v2', 'list_managed_maintenance_issues_page_v2',
      'list_maintenance_issues_page', 'list_supervisor_maintenance_issues_page', 'list_managed_maintenance_issues_page',
      'get_maintenance_issue_detail', 'get_supervisor_maintenance_issue_detail', 'get_managed_maintenance_issue_detail',
      'get_maintenance_issue_attachment_for_read', 'get_supervisor_maintenance_issue_attachment_for_read', 'get_managed_maintenance_issue_attachment_for_read',
      'list_maintenance_issues_v2', 'list_supervisor_maintenance_issues_v2', 'list_managed_maintenance_issues_v2',
      'list_managed_maintenance_issues', 'list_maintenance_issue_attachments'
    )
    AND (
      has_function_privilege('anon', p.oid, 'EXECUTE')
      OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
      OR NOT has_function_privilege('service_role', p.oid, 'EXECUTE')
    );
  IF v_bad_grants <> 0 THEN
    RAISE EXCEPTION 'Postdeploy failed: % RPCs have invalid EXECUTE privileges', v_bad_grants;
  END IF;

  SELECT count(*) INTO v_p4a_count
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'list_maintenance_issues_page', 'list_supervisor_maintenance_issues_page', 'list_managed_maintenance_issues_page',
      'get_maintenance_issue_detail', 'get_supervisor_maintenance_issue_detail', 'get_managed_maintenance_issue_detail',
      'get_maintenance_issue_attachment_for_read', 'get_supervisor_maintenance_issue_attachment_for_read', 'get_managed_maintenance_issue_attachment_for_read'
    );
  IF v_p4a_count <> 9 THEN
    RAISE EXCEPTION 'Postdeploy failed: expected 9 Phase 4A RPCs, found %', v_p4a_count;
  END IF;

  SELECT count(*) INTO v_leg_count
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'list_maintenance_issues_v2', 'list_supervisor_maintenance_issues_v2',
      'list_managed_maintenance_issues_v2', 'list_managed_maintenance_issues', 'list_maintenance_issue_attachments'
    );
  IF v_leg_count <> 5 THEN
    RAISE EXCEPTION 'Postdeploy failed: expected 5 legacy RPCs, found %', v_leg_count;
  END IF;

  SELECT (idx.indisvalid AND idx.indisready) INTO v_idx_valid
  FROM pg_index idx
  JOIN pg_class c ON c.oid = idx.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'maintenance_issues_org_scope_created_id_idx';
  IF coalesce(v_idx_valid, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Postdeploy failed: maintenance_issues_org_scope_created_id_idx missing or invalid';
  END IF;
END;
$$;

SELECT
  object_type,
  object_name,
  status,
  detail
FROM (
  SELECT
    'rpc' AS object_type,
    p.proname AS object_name,
    'PASS' AS status,
    'args=(' || pg_get_function_identity_arguments(p.oid) || '), md5=' || md5(pg_get_functiondef(p.oid)) || ', secdef=' || p.prosecdef || ', service_role_only=true' AS detail
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'list_maintenance_issues_page_v2', 'list_managed_maintenance_issues_page_v2',
      'list_maintenance_issues_page', 'list_supervisor_maintenance_issues_page', 'list_managed_maintenance_issues_page',
      'get_maintenance_issue_detail', 'get_supervisor_maintenance_issue_detail', 'get_managed_maintenance_issue_detail',
      'get_maintenance_issue_attachment_for_read', 'get_supervisor_maintenance_issue_attachment_for_read', 'get_managed_maintenance_issue_attachment_for_read',
      'list_maintenance_issues_v2', 'list_supervisor_maintenance_issues_v2', 'list_managed_maintenance_issues_v2',
      'list_managed_maintenance_issues', 'list_maintenance_issue_attachments'
    )
  UNION ALL
  SELECT
    'index' AS object_type,
    c.relname AS object_name,
    CASE WHEN idx.indisvalid AND idx.indisready THEN 'PASS' ELSE 'FAIL' END AS status,
    pg_get_indexdef(idx.indexrelid) AS detail
  FROM pg_index idx
  JOIN pg_class c ON c.oid = idx.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'maintenance_issues_org_scope_created_id_idx'
) consolidated
ORDER BY object_type, object_name;
