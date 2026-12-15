-- =============================================================================
-- 2. Phase 4C Production Preflight (Strictly Read-Only, SQL Editor Safe)
-- =============================================================================
-- Raises exception if any prerequisite fails; ends with consolidated SELECT.
-- =============================================================================

SET statement_timeout = '5000';
SET lock_timeout = '2000';

DO $$
DECLARE
  v_phase4a_count integer;
  v_legacy_count integer;
  v_escape_count integer;
  v_invalid_idx integer;
  v_phase4c_conflict integer;
BEGIN
  SELECT count(*) INTO v_phase4a_count
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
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
    );
  IF v_phase4a_count <> 9 THEN
    RAISE EXCEPTION 'Preflight failed: expected 9 Phase 4A RPCs, found %', v_phase4a_count;
  END IF;

  SELECT count(*) INTO v_legacy_count
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'list_maintenance_issues_v2',
      'list_supervisor_maintenance_issues_v2',
      'list_managed_maintenance_issues_v2',
      'list_managed_maintenance_issues',
      'list_maintenance_issue_attachments'
    );
  IF v_legacy_count <> 5 THEN
    RAISE EXCEPTION 'Preflight failed: expected 5 legacy RPCs, found %', v_legacy_count;
  END IF;

  SELECT count(*) INTO v_escape_count
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'private' AND p.proname = 'escape_like_pattern';
  IF v_escape_count <> 1 THEN
    RAISE EXCEPTION 'Preflight failed: private.escape_like_pattern missing';
  END IF;

  SELECT count(*) INTO v_invalid_idx
  FROM pg_index idx JOIN pg_class tbl ON tbl.oid = idx.indrelid JOIN pg_namespace n ON n.oid = tbl.relnamespace
  WHERE n.nspname = 'public' AND tbl.relname = 'maintenance_issues' AND NOT idx.indisvalid;
  IF v_invalid_idx <> 0 THEN
    RAISE EXCEPTION 'Preflight failed: % invalid indexes on maintenance_issues', v_invalid_idx;
  END IF;

  SELECT count(*) INTO v_phase4c_conflict
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname IN ('list_maintenance_issues_page_v2', 'list_managed_maintenance_issues_page_v2');
  IF v_phase4c_conflict <> 0 THEN
    RAISE EXCEPTION 'Preflight failed: Phase 4C v2 RPCs already exist (count=%)', v_phase4c_conflict;
  END IF;
END;
$$;

SELECT check_name, status, detail FROM (
  SELECT 'phase4a_rpcs_present' AS check_name, 'PASS' AS status, '9/9 Phase 4A RPCs verified' AS detail
  UNION ALL SELECT 'legacy_rpcs_present', 'PASS', '5/5 legacy RPCs verified'
  UNION ALL SELECT 'escape_like_helper_present', 'PASS', 'private.escape_like_pattern present'
  UNION ALL SELECT 'invalid_existing_indexes', 'PASS', '0 invalid indexes on maintenance_issues'
  UNION ALL SELECT 'phase4c_v2_name_conflict', 'PASS', '0 conflicting Phase 4C v2 RPCs'
) consolidated;
