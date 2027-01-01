import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "./app";
import { createChecklistPersistence } from "./checklist-persistence";
import type { BackendConfig } from "./config";

const BRANCH_ID = "22222222-2222-4222-8222-222222222221";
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
  };
}

test("unsubmitted-dates endpoint enforces branch supervisor authorization and forwards lookback_days", async () => {
  let capturedLookback: number | undefined;
  const app = createApp(testConfig(), {
    checkReadiness: async () => true,
    authVerifier: {
      verify: async () => ({ userId: USER_ID }),
    },
    createUserContext: () => ({
      getUserContext: async () => ({
        id: USER_ID,
        email: "sup@example.com",
        full_name: "Supervisor",
        full_name_ar: null,
        disabled: false,
        must_change_password: false,
        managed_organizations: [],
        branches: [{ id: BRANCH_ID, role: "branch_manager" }],
      }),
    } as never),
    checklistPersistence: {
      getSalesTrackingUnsubmittedDates: async (_actorUserId, _branchId, lookbackDays) => {
        capturedLookback = lookbackDays;
        return {
          applicable: true,
          current_business_date: "2026-12-28",
          today_submitted: false,
          lookback_days: lookbackDays ?? 30,
          missing_dates: [
            { business_date: "2026-12-27", has_draft: true },
            { business_date: "2026-12-26", has_draft: false },
          ],
        };
      },
    } as never,
  });

  const server = app.listen(0);
  try {
    const port = (server.address() as { port: number }).port;
    const headers = { Authorization: "Bearer test-token" };

    const okRes = await fetch(
      `http://127.0.0.1:${port}/api/v1/supervisor/branches/${BRANCH_ID}/checklists/sales_tracking/unsubmitted-dates?lookback_days=14`,
      { headers },
    );
    assert.equal(okRes.status, 200);
    assert.equal(capturedLookback, 14);
    const body = (await okRes.json()) as { missing_dates: Array<{ business_date: string; has_draft: boolean }> };
    assert.equal(body.missing_dates.length, 2);

    const forbidden = await fetch(
      `http://127.0.0.1:${port}/api/v1/supervisor/branches/${OTHER_BRANCH}/checklists/sales_tracking/unsubmitted-dates`,
      { headers },
    );
    assert.equal(forbidden.status, 403);

    const badQuery = await fetch(
      `http://127.0.0.1:${port}/api/v1/supervisor/branches/${BRANCH_ID}/checklists/sales_tracking/unsubmitted-dates?lookback_days=999`,
      { headers },
    );
    assert.equal(badQuery.status, 400);
  } finally {
    server.close();
  }
});

test("checklistPersistence.getSalesTrackingUnsubmittedDates calls list_branch_unsubmitted_sales_tracking_dates", async () => {
  let calledFn = "";
  let calledParams: Record<string, unknown> = {};
  const persistence = createChecklistPersistence("https://example.supabase.co", "secret", {
    storageFetch: (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calledFn = url.split("/rpc/")[1]?.split("?")[0] ?? "";
      calledParams = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      return new Response(
        JSON.stringify({
          applicable: true,
          current_business_date: "2026-12-28",
          today_submitted: true,
          lookback_days: 30,
          missing_dates: [{ business_date: "2026-12-27", has_draft: false }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch,
  });

  const result = await persistence.getSalesTrackingUnsubmittedDates!(USER_ID, BRANCH_ID, 30);
  assert.equal(calledFn, "list_branch_unsubmitted_sales_tracking_dates");
  assert.deepEqual(calledParams, {
    actor_user_id: USER_ID,
    target_branch_id: BRANCH_ID,
    lookback_days: 30,
  });
  assert.deepEqual(result, {
    applicable: true,
    current_business_date: "2026-12-28",
    today_submitted: true,
    lookback_days: 30,
    missing_dates: [{ business_date: "2026-12-27", has_draft: false }],
    missing_photo_dates: [],
  });
});
