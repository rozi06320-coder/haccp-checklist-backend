import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "./app";
import { createChecklistPersistence } from "./checklist-persistence";
import type { BackendConfig } from "./config";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const BRANCH_A = "22222222-2222-4222-8222-222222222221";
const BRANCH_B = "22222222-2222-4222-8222-222222222222";
const OTHER_BRANCH = "33333333-3333-4333-8333-333333333333";
const USER_ID = "44444444-4444-4444-8444-444444444444";

function testConfig(): BackendConfig {
  return {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 0,
    trustProxy: false,
    supabase: {
      url: "https://example.supabase.co",
      publishableKey: "test-publishable-key",
    },
    dailyAuditGrantSecret: "test-daily-audit-grant-secret-placeholder-32bytes",
    salesTrackingPhotoExportEnabled: true,
  };
}

test("backend Sales Tracking endpoints validate and forward branch_ids across all routes", async () => {
  const captured: Array<{ op: string; branchIds: unknown; branchId: unknown }> = [];
  const app = createApp(testConfig(), {
    checkReadiness: async () => true,
    authVerifier: {
      verify: async () => ({ userId: USER_ID }),
    },
    createUserContext: () => ({
      getUserContext: async () => ({
        id: USER_ID,
        email: "manager@example.com",
        full_name: "Manager",
        full_name_ar: null,
        disabled: false,
        must_change_password: false,
      }),
      hasOrganizationManagerAccess: async (_u: string, orgId: string) => orgId === ORG_ID,
      validateActiveBranches: async (_orgId: string, branchIds: string[]) =>
        branchIds.every((id) => id === BRANCH_A || id === BRANCH_B),
    } as never),
    checklistPersistence: {
      listManagedSalesTrackingReports: async (input) => {
        captured.push({ op: "list", branchIds: input.branchIds, branchId: input.branchId });
        return { sales_rows: [], cash_rows: [] };
      },
      getManagedSalesTrackingPeriodSummary: async (input) => {
        captured.push({ op: "period_summary", branchIds: input.branchIds, branchId: input.branchId });
        return {
          generated_at: "2026-12-28T00:00:00.000Z",
          state: "empty",
          scope: { organization_id: ORG_ID, branch_id: null, date_from: "2026-12-01", date_to: "2026-12-28" },
          currency_summaries: [],
          branches: [],
        };
      },
      listManagedSalesTrackingPeriodEvidence: async (input) => {
        captured.push({ op: "period_evidence", branchIds: input.branchIds, branchId: input.branchId });
        return {
          generated_at: "2026-12-28T00:00:00.000Z",
          state: "empty",
          empty_reason: "no_authoritative_photos",
          scope: { organization_id: ORG_ID, branch_id: null, date_from: "2026-12-01", date_to: "2026-12-28" },
          groups: [],
          page: { page_size: 24, returned_items: 0, has_more: false, next_cursor: null },
          issues: { missing_object_count: 0, signing_unavailable_count: 0 },
        };
      },
      getManagedSalesTrackingMonthlySummary: async (input) => {
        captured.push({ op: "monthly_summary", branchIds: input.branchIds, branchId: input.branchId });
        return {
          generated_at: "2026-12-28T00:00:00.000Z",
          scope: { organization_id: ORG_ID, branch_id: null, month: "2026-12", date_from: "2026-12-01", date_to: "2026-12-31" },
          currency_totals: [],
          branches: [],
        };
      },
    } as never,
  });

  const server = app.listen(0);
  try {
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}/api/v1/management/organizations/${ORG_ID}/sales-tracking`;
    const headers = { Authorization: "Bearer test-token" };

    // Valid multi-branch queries
    const r1 = await fetch(`${base}?date_from=2026-12-01&date_to=2026-12-28&branch_ids=${BRANCH_A},${BRANCH_B}`, { headers });
    assert.equal(r1.status, 200);
    const r2 = await fetch(`${base}/period-summary?date_from=2026-12-01&date_to=2026-12-28&branch_ids=${BRANCH_A},${BRANCH_B}`, { headers });
    assert.equal(r2.status, 200);
    const r3 = await fetch(`${base}/period-evidence?date_from=2026-12-01&date_to=2026-12-28&branch_ids=${BRANCH_A},${BRANCH_B}`, { headers });
    assert.equal(r3.status, 200);
    const r4 = await fetch(`${base}/monthly-summary?month=2026-12&branch_ids=${BRANCH_A},${BRANCH_B}`, { headers });
    assert.equal(r4.status, 200);

    assert.deepEqual(captured, [
      { op: "list", branchIds: [BRANCH_A, BRANCH_B], branchId: null },
      { op: "period_summary", branchIds: [BRANCH_A, BRANCH_B], branchId: null },
      { op: "period_evidence", branchIds: [BRANCH_A, BRANCH_B], branchId: null },
      { op: "monthly_summary", branchIds: [BRANCH_A, BRANCH_B], branchId: null },
    ]);

    // Invalid UUID -> 400
    const bad = await fetch(`${base}/period-summary?date_from=2026-12-01&date_to=2026-12-28&branch_ids=not-a-uuid`, { headers });
    assert.equal(bad.status, 400);

    // Cross-org branch -> 403
    const forbidden = await fetch(`${base}/period-summary?date_from=2026-12-01&date_to=2026-12-28&branch_ids=${BRANCH_A},${OTHER_BRANCH}`, { headers });
    assert.equal(forbidden.status, 403);
  } finally {
    server.close();
  }
});

test("checklistPersistence routes branchIds to v2 RPCs and preserves v1 when omitted", async () => {
  const calls: Array<{ fn: string; params: Record<string, unknown> }> = [];
  const persistence = createChecklistPersistence("https://example.supabase.co", "secret", {
    storageFetch: (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const fn = url.split("/rpc/")[1]?.split("?")[0] ?? "";
      const params = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ fn, params });
      const body = fn.includes("period_summary")
        ? {
            generated_at: "2026-12-28T00:00:00.000Z",
            state: "empty",
            scope: { organization_id: ORG_ID, branch_id: null, date_from: "2026-12-01", date_to: "2026-12-28" },
            currency_summaries: [],
            branches: [],
          }
        : fn.includes("monthly_summary")
          ? {
              generated_at: "2026-12-28T00:00:00.000Z",
              scope: { organization_id: ORG_ID, branch_id: null, month: "2026-12", date_from: "2026-12-01", date_to: "2026-12-31" },
              currency_totals: [],
              branches: [],
            }
          : { authority_revision: "rev1", items: [] };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
  });

  await persistence.getManagedSalesTrackingPeriodSummary!({
    actorUserId: USER_ID,
    organizationId: ORG_ID,
    dateFrom: "2026-12-01",
    dateTo: "2026-12-28",
  });
  await persistence.getManagedSalesTrackingPeriodSummary!({
    actorUserId: USER_ID,
    organizationId: ORG_ID,
    dateFrom: "2026-12-01",
    dateTo: "2026-12-28",
    branchIds: [BRANCH_A, BRANCH_B],
  });
  await persistence.getManagedSalesTrackingMonthlySummary!({
    actorUserId: USER_ID,
    organizationId: ORG_ID,
    month: "2026-12",
    branchIds: [BRANCH_A],
  });

  assert.equal(calls[0]!.fn, "get_managed_sales_tracking_period_summary");
  assert.equal(calls[1]!.fn, "get_managed_sales_tracking_period_summary_v2");
  assert.deepEqual(calls[1]!.params.branch_ids_filter, [BRANCH_A, BRANCH_B]);
  assert.equal(calls[2]!.fn, "get_managed_sales_tracking_monthly_summary_v2");
  assert.deepEqual(calls[2]!.params.branch_ids_filter, [BRANCH_A]);
});
