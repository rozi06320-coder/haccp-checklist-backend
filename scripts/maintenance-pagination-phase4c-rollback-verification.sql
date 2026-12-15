-- =============================================================================
-- 4. Phase 4C Rollback Verification (Strictly Read-Only, SQL Editor Safe)
-- =============================================================================
-- Raises exception if any Phase 4C object remains or Phase 4A/legacy RPCs are missing.
-- =============================================================================

SET statement_timeout = '5000';
SET lock_timeout = '2000';

DO $$
DECLARE
  v_fn_rem integer;
  v_idx_rem integer;
  v_p4a integer;
  v_leg integer;
BEGIN
  SELECT count(*) INTO v_fn_rem
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname IN ('list_maintenance_issues_page_v2', 'list_managed_maintenance_issues_page_v2');
  IF v_fn_rem <> 0 THEN
    RAISE EXCEPTION 'Rollback verification failed: % Phase 4C functions still present', v_fn_rem;
  END IF;

  SELECT count(*) INTO v_idx_rem
  FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'maintenance_issues_org_scope_created_id_idx';
  IF v_idx_rem <> 0 THEN
    RAISE EXCEPTION 'Rollback verification failed: Phase 4C index still present';
  END IF;

  SELECT count(*) INTO v_p4a
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'list_maintenance_issues_page', 'list_supervisor_maintenance_issues_page', 'list_managed_maintenance_issues_page',
      'get_maintenance_issue_detail', 'get_supervisor_maintenance_issue_detail', 'get_managed_maintenance_issue_detail',
      'get_maintenance_issue_attachment_for_read', 'get_supervisor_maintenance_issue_attachment_for_read', 'get_managed_maintenance_issue_attachment_for_read'
    );
  IF v_p4a <> 9 THEN
    RAISE EXCEPTION 'Rollback verification failed: expected 9 Phase 4A RPCs, found %', v_p4a;
  END IF;

  SELECT count(*) INTO v_leg
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'list_maintenance_issues_v2', 'list_supervisor_maintenance_issues_v2',
      'list_managed_maintenance_issues_v2', 'list_managed_maintenance_issues', 'list_maintenance_issue_attachments'
    );
  IF v_leg <> 5 THEN
    RAISE EXCEPTION 'Rollback verification failed: expected 5 legacy RPCs, found %', v_leg;
  END IF;
END;
$$;

SELECT check_name, observed_count, status FROM (
  SELECT 'phase4c_functions_remaining' AS check_name, 0 AS observed_count, 'PASS' AS status
  UNION ALL SELECT 'phase4c_index_remaining', 0, 'PASS'
  UNION ALL SELECT 'phase4a_rpcs_intact', 9, 'PASS'
  UNION ALL SELECT 'legacy_rpcs_intact', 5, 'PASS'
) consolidated;
