import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createApp } from "./app";
import { loadBackendConfig } from "./config";
import type { BackendDependencies } from "./dependencies";
import { createCashDepositServiceFromClients, parseLosslessRpcJson } from "./cash-deposit";

const supervisorId = "10000000-0000-4000-8000-000000000001";
const managerId = "10000000-0000-4000-8000-000000000002";
const orgId = "20000000-0000-4000-8000-000000000001";
const otherOrgId = "20000000-0000-4000-8000-000000000002";
const branchId = "30000000-0000-4000-8000-000000000001";
const inactiveBranchId = "30000000-0000-4000-8000-000000000002";

function makeObligationRow(index: number) {
  return {
    case_id: `50000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    branch_id: index % 2 === 0 ? branchId : inactiveBranchId,
    branch_name: index % 2 === 0 ? "Active Branch" : "Closed Branch",
    branch_active: index % 2 === 0,
    business_date: "2026-12-15",
    actual_cash_sar: "1234567890123.45",
    deposited_sar: "1000000000000.00",
    outstanding_sar: "234567890123.45",
    excess_sar: "0.00",
    discrepancy_sar: "234567890123.45",
    deposit_status: "under_deposited",
    batch_id: `60000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    actual_deposit_date: "2026-12-16",
    submitted_at: "2026-12-16T08:00:00.000Z",
  };
}

async function withTestApi(
  enabled: boolean,
  rpcHandler: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>,
  run: (base: string) => Promise<void>,
) {
  const service = createCashDepositServiceFromClients(
    { rpc: rpcHandler },
    {
      upload: async () => ({ error: null }),
      remove: async () => ({ error: null }),
      info: async () => ({ data: null, error: { status: 404 } }),
      createSignedUrl: async () => ({ data: { signedUrl: "https://example.invalid/signed" }, error: null }),
    },
    "test-secret",
  );
  const config = loadBackendConfig({
    NODE_ENV: "test",
    SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_PUBLISHABLE_KEY: "placeholder",
    DAILY_AUDIT_GRANT_SECRET: "test-daily-audit-grant-secret-placeholder-32-bytes",
    ...(enabled ? { CASH_DEPOSIT_ENABLED: "true" } : {}),
  });
  const deps = {
    checkReadiness: async () => true,
    authVerifier: {
      async verify(token: string) {
        if (token === "supervisor") return { userId: supervisorId, email: "sup@example.invalid" };
        if (token === "manager") return { userId: managerId, email: "mgr@example.invalid" };
        return null;
      },
    },
    createUserContext: () => ({
      async getUserContext(userId: string) {
        return {
          id: userId,
          full_name: "Test User",
          disabled: false,
          must_change_password: false,
          branches: userId === supervisorId ? [{ id: branchId, name: "Active Branch", code: "B1", role: "branch_manager" }] : [],
          managed_organizations: userId === managerId ? [{ id: orgId, name: "Org 1", role: "organization_manager" }] : [],
        };
      },
      async hasOrganizationManagerAccess(userId: string, target: string) {
        return userId === managerId && target === orgId;
      },
    }),
    cashDepositService: service,
  } as unknown as BackendDependencies;
  const server = createServer(createApp(config, deps));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

describe("Phase 5A Manager Cash Deposit Date-Range Reporting API", () => {
  it("defaults CASH_DEPOSIT_ENABLED=false and returns 503 when disabled", async () => {
    const defaultCfg = loadBackendConfig({
      NODE_ENV: "test",
      SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_PUBLISHABLE_KEY: "placeholder",
      DAILY_AUDIT_GRANT_SECRET: "test-daily-audit-grant-secret-placeholder-32-bytes",
    });
    assert.equal(defaultCfg.cashDepositEnabled, false);

    await withTestApi(false, async () => { throw new Error("RPC should not be called when disabled"); }, async (base) => {
      const res = await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-12-01&to_date=2026-12-31`, {
        headers: { authorization: "Bearer manager" },
      });
      assert.equal(res.status, 503);
    });
  });

  it("enforces manager authorization, bounded query validation, lossless SAR precision, and multi-page Excel export pagination", async () => {
    const allItems = Array.from({ length: 650 }, (_, i) => makeObligationRow(i));
    let lastArgs: Record<string, unknown> | null = null;

    await withTestApi(
      true,
      async (name, args) => {
        assert.equal(name, "get_managed_cash_deposit_date_range_report");
        lastArgs = args;
        const limit = Number(args.page_limit);
        const offset = Number(args.page_offset);
        const rawJson = JSON.stringify({
          date_from: args.date_from,
          date_to: args.date_to,
          required_sar: "1234567890123.45",
          deposited_sar: "1000000000000.00",
          outstanding_sar: "234567890123.45",
          excess_sar: "49.25",
          discrepancy_sar: "-19.00",
          submitted_sales_dates: 650,
          unpaid_sales_dates: 650,
          discrepancy_sales_dates: 650,
          transaction_date_deposited_sar: "1000000000000.00",
          transaction_count: 10,
          total_count: allItems.length,
          items: allItems.slice(offset, offset + limit),
        });
        return { data: parseLosslessRpcJson(rawJson), error: null };
      },
      async (base) => {
        const mgr = { authorization: "Bearer manager" };
        const sup = { authorization: "Bearer supervisor" };

        // Auth checks
        assert.equal((await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-12-01&to_date=2026-12-31`)).status, 401);
        assert.equal((await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-12-01&to_date=2026-12-31`, { headers: sup })).status, 403);
        assert.equal((await fetch(`${base}/api/v1/management/organizations/${otherOrgId}/cash-deposits/date-range-report?from_date=2026-12-01&to_date=2026-12-31`, { headers: mgr })).status, 403);

        // Query validation checks
        assert.equal((await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-12-10&to_date=2026-12-01`, { headers: mgr })).status, 400);
        assert.equal((await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2025-01-01&to_date=2026-12-31`, { headers: mgr })).status, 400);
        assert.equal((await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-12-01&to_date=2026-12-31&limit=501`, { headers: mgr })).status, 400);
        assert.equal((await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-12-01&to_date=2026-12-31&status=bogus`, { headers: mgr })).status, 400);
        assert.equal((await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-12-01&to_date=2026-12-31&unknown=1`, { headers: mgr })).status, 400);

        // Complete multi-page Excel export traversal (limit=500)
        const p1 = await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-12-01&to_date=2026-12-31&status=unpaid&limit=500&offset=0`, { headers: mgr });
        assert.equal(p1.status, 200);
        assert.equal(p1.headers.get("cache-control"), "private, no-store");
        const body1 = await p1.json() as { total_count: string; required_sar: string; excess_sar: string; items: Array<{ case_id: string; branch_active: boolean }> };
        assert.equal(body1.total_count, "650");
        assert.equal(body1.required_sar, "1234567890123.45");
        assert.equal(body1.excess_sar, "49.25");
        assert.equal(body1.items.length, 500);
        assert.equal(body1.items.some((r) => r.branch_active === false), true);
        assert.equal(lastArgs?.status_filter, "unpaid");

        const p2 = await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-12-01&to_date=2026-12-31&status=unpaid&limit=500&offset=500`, { headers: mgr });
        assert.equal(p2.status, 200);
        const body2 = await p2.json() as { items: Array<{ case_id: string }> };
        assert.equal(body2.items.length, 150);
        const uniqueIds = new Set([...body1.items, ...body2.items].map((r) => r.case_id));
        assert.equal(uniqueIds.size, 650);
      },
    );
  });

  it("benchmarks isolated simulated API latency and payload sizes for 50, 200, and 500 items per page", async () => {
    for (const pageSize of [50, 200, 500]) {
      const items = Array.from({ length: pageSize }, (_, i) => makeObligationRow(i));
      await withTestApi(
        true,
        async () => ({
          data: parseLosslessRpcJson(JSON.stringify({
            date_from: "2026-01-01",
            date_to: "2026-12-31",
            required_sar: "500000.00",
            deposited_sar: "450000.00",
            outstanding_sar: "60000.00",
            excess_sar: "10000.00",
            discrepancy_sar: "50000.00",
            submitted_sales_dates: 2000,
            unpaid_sales_dates: 250,
            discrepancy_sales_dates: 40,
            transaction_date_deposited_sar: "450000.00",
            transaction_count: 180,
            total_count: 2000,
            items,
          })),
          error: null,
        }),
        async (base) => {
          const t0 = performance.now();
          const res = await fetch(`${base}/api/v1/management/organizations/${orgId}/cash-deposits/date-range-report?from_date=2026-01-01&to_date=2026-12-31&limit=${pageSize}&offset=0`, {
            headers: { authorization: "Bearer manager" },
          });
          const text = await res.text();
          const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
          assert.equal(res.status, 200);
          console.info(`PHASE5A_BENCHMARK pageSize=${pageSize} elapsedMs=${elapsedMs} payloadBytes=${Buffer.byteLength(text, "utf8")}`);
        },
      );
    }
  });
});
