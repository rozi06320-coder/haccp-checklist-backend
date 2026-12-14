import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createApp } from "./app";
import { loadBackendConfig } from "./config";
import type { BackendDependencies } from "./dependencies";
import {
  createOperationalAdmin,
  MAINTENANCE_ISSUE_PHOTO_SIGNING_BATCH_SIZE,
  MAINTENANCE_ISSUE_PHOTO_SIGNING_CONCURRENCY,
  type MaintenanceIssuesStageTiming,
} from "./operational";

const ids = {
  maintenanceUser: "10000000-0000-4000-8000-000000000001",
  supervisorUser: "10000000-0000-4000-8000-000000000002",
  managerUser: "10000000-0000-4000-8000-000000000003",
  otherUser: "10000000-0000-4000-8000-000000000004",
  organization: "20000000-0000-4000-8000-000000000001",
  otherOrganization: "20000000-0000-4000-8000-000000000099",
  branch: "30000000-0000-4000-8000-000000000001",
  otherBranch: "30000000-0000-4000-8000-000000000099",
} as const;

function buildIssueFixtures(issueCount: number, attachmentCount: number) {
  const issues = Array.from({ length: issueCount }, (_, idx) => ({
    id: `40000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    organization_id: ids.organization,
    branch_id: ids.branch,
    branch_name: "Main Branch",
    title: `Issue #${idx + 1}`,
    category: "equipment",
    priority: idx % 4 === 0 ? "urgent" : "normal",
    status: (["new", "in_progress", "waiting_parts", "resolved", "closed"] as const)[idx % 5],
    description: "Fixture description",
    location: "Kitchen",
    reported_by: ids.supervisorUser,
    reporter_name: "Supervisor",
    assigned_to: ids.maintenanceUser,
    responsible_person_name: "Tech",
    revision: 1,
    planned_repair_date: null,
    created_at: "2026-12-01T10:00:00.000Z",
    updated_at: "2026-12-01T10:00:00.000Z",
    updates: [],
  }));

  const attachments = Array.from({ length: attachmentCount }, (_, idx) => {
    const issueIdx = idx % issueCount;
    return {
      id: `50000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      maintenance_issue_id: issues[issueIdx].id,
      attachment_type: (idx % 3 === 0 ? "repair" : "issue") as "issue" | "repair",
      storage_path: `issues/${issues[issueIdx].id}/photo-${idx + 1}.jpg`,
      original_filename: `photo-${idx + 1}.jpg`,
      mime_type: "image/jpeg" as const,
      size_bytes: 120_000,
      attachment_position: Math.floor(idx / issueCount) + 1,
      created_at: "2026-12-01T10:05:00.000Z",
    };
  });

  return { issues, attachments };
}

describe("Phase 3 Maintenance batch signing benchmark, security & edge cases", () => {
  it("benchmarks simulated Storage batch signing across 25, 100, 244 (648 att), 500, and 1000 issues", async () => {
    const scenarios = [
      { issues: 25, attachments: 66 },
      { issues: 100, attachments: 266 },
      { issues: 244, attachments: 648 },
      { issues: 500, attachments: 1328 },
      { issues: 1000, attachments: 2656 },
    ];
    const SIMULATED_SIGN_RTT_MS = 25;
    const rows: Array<Record<string, number | string>> = [];

    for (const scenario of scenarios) {
      const { issues, attachments } = buildIssueFixtures(scenario.issues, scenario.attachments);
      let batchRequests = 0;
      let singleFallbackRequests = 0;
      let active = 0;
      let maxConcurrency = 0;

      const mockSupabase = createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;

        if (req.url === "/rest/v1/rpc/list_maintenance_issues_v2") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(issues));
          return;
        }
        if (req.url === "/rest/v1/rpc/list_maintenance_issue_attachments") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(attachments));
          return;
        }
        if (req.url === "/storage/v1/object/sign/maintenance-issue-photos") {
          batchRequests++;
          active++;
          if (active > maxConcurrency) maxConcurrency = active;
          await new Promise((r) => setTimeout(r, SIMULATED_SIGN_RTT_MS));
          active--;
          const body = JSON.parse(raw) as { paths?: string[] };
          const paths = body.paths ?? [];
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(paths.map((p) => ({
            error: null,
            path: p,
            signedURL: `/object/sign/maintenance-issue-photos/${p}?token=sim-secret`,
          }))));
          return;
        }
        if (req.url?.startsWith("/storage/v1/object/sign/maintenance-issue-photos/")) {
          singleFallbackRequests++;
          res.statusCode = 500;
          res.end();
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      await new Promise<void>((resolve) => mockSupabase.listen(0, "127.0.0.1", resolve));
      const port = (mockSupabase.address() as AddressInfo).port;
      const admin = createOperationalAdmin(`http://127.0.0.1:${port}`, "mock-key");

      try {
        const timing: MaintenanceIssuesStageTiming = {
          listIssuesRpcMs: 0,
          issueCount: 0,
          attachmentsRpcMs: 0,
          attachmentCount: 0,
          attachmentSigningMs: 0,
          normalizationMs: 0,
        };
        const heapBefore = process.memoryUsage().heapUsed;
        const t0 = performance.now();
        const result = await admin.listMaintenanceIssues({
          actorUserId: ids.maintenanceUser,
          contract: "phase1",
          timingCollector: timing,
        }) as { maintenance_issues: unknown[] };
        const totalMs = Math.round((performance.now() - t0) * 100) / 100;
        const heapDeltaMb = Math.round(((process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024)) * 100) / 100;
        const jsonBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
        const expectedBatches = Math.ceil(scenario.attachments / MAINTENANCE_ISSUE_PHOTO_SIGNING_BATCH_SIZE);

        assert.equal(result.maintenance_issues.length, scenario.issues);
        assert.equal(singleFallbackRequests, 0, "Must never fall back to per-object signing");
        assert.equal(batchRequests, expectedBatches);
        assert.ok(maxConcurrency <= MAINTENANCE_ISSUE_PHOTO_SIGNING_CONCURRENCY);

        rows.push({
          issues: scenario.issues,
          attachments: scenario.attachments,
          baselineHttpCalls: scenario.attachments,
          batchHttpCalls: batchRequests,
          reductionPct: Number((((scenario.attachments - batchRequests) / scenario.attachments) * 100).toFixed(2)),
          maxConcurrency,
          signingMs: timing.attachmentSigningMs,
          totalMs,
          jsonBytes,
          heapDeltaMb,
        });

        if (scenario.issues === 244 && scenario.attachments === 648) {
          const reduction = (scenario.attachments - batchRequests) / scenario.attachments;
          assert.ok(reduction >= 0.95, `Expected >=95% reduction, got ${(reduction * 100).toFixed(2)}%`);
        }
      } finally {
        await new Promise<void>((resolve, reject) => mockSupabase.close((e) => (e ? reject(e) : resolve())));
      }
    }

    console.info("PHASE3_BENCHMARK_TABLE", JSON.stringify(rows));
  });

  it("deduplicates paths, preserves attachments on partial/full batch errors, and enforces role isolation across all 3 issue list routes", async () => {
    const { issues, attachments } = buildIssueFixtures(2, 3);
    // Inject duplicate storage path + blank path edge case
    attachments[1] = { ...attachments[1], storage_path: attachments[0].storage_path };
    const requestedBatchPaths: string[][] = [];
    let singleFallbackCalls = 0;
    let failWholeBatch = false;

    const mockSupabase = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;

      if (
        req.url === "/rest/v1/rpc/list_maintenance_issues_v2" ||
        req.url === "/rest/v1/rpc/list_supervisor_maintenance_issues_v2" ||
        req.url === "/rest/v1/rpc/list_managed_maintenance_issues_v2"
      ) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(issues));
        return;
      }
      if (req.url === "/rest/v1/rpc/list_maintenance_issue_attachments") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(attachments));
        return;
      }
      if (req.url === "/storage/v1/object/sign/maintenance-issue-photos") {
        const parsed = JSON.parse(raw) as { paths?: string[] };
        const paths = parsed.paths ?? [];
        requestedBatchPaths.push(paths);
        if (failWholeBatch) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "storage_down" }));
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(paths.map((p, idx) =>
          idx === 1
            ? { error: "not_found", path: p, signedURL: null }
            : { error: null, path: p, signedURL: `/object/sign/maintenance-issue-photos/${p}?token=secret-tok` },
        )));
        return;
      }
      if (req.url?.startsWith("/storage/v1/object/sign/maintenance-issue-photos/")) {
        singleFallbackCalls++;
        res.statusCode = 500;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => mockSupabase.listen(0, "127.0.0.1", resolve));
    const mockPort = (mockSupabase.address() as AddressInfo).port;
    const admin = createOperationalAdmin(`http://127.0.0.1:${mockPort}`, "mock-service-key");
    const config = loadBackendConfig({
      NODE_ENV: "test",
      SUPABASE_URL: `http://127.0.0.1:${mockPort}`,
      SUPABASE_PUBLISHABLE_KEY: "test-pub",
      DAILY_AUDIT_GRANT_SECRET: "test-daily-audit-grant-secret-placeholder-32-bytes",
    });

    const app = createApp(config, {
      authVerifier: {
        async verify(token: string) {
          if (token === "maint") return { userId: ids.maintenanceUser };
          if (token === "sup") return { userId: ids.supervisorUser };
          if (token === "mgr") return { userId: ids.managerUser };
          if (token === "other") return { userId: ids.otherUser };
          return null;
        },
      },
      createUserContext: () => ({
        async getUserContext(userId: string) {
          if (userId === ids.supervisorUser) {
            return {
              id: ids.supervisorUser,
              full_name: "Sup",
              must_change_password: false,
              disabled: false,
              branches: [{ id: ids.branch, organization_id: ids.organization, name: "Main", code: "M", timezone: "Asia/Riyadh" }],
              managed_organizations: [],
            };
          }
          if (userId === ids.managerUser) {
            return {
              id: ids.managerUser,
              full_name: "Mgr",
              must_change_password: false,
              disabled: false,
              branches: [],
              managed_organizations: [{ id: ids.organization, name: "Org" }],
            };
          }
          return {
            id: userId,
            full_name: "User",
            must_change_password: false,
            disabled: false,
            branches: [],
            managed_organizations: [],
          };
        },
      }),
      operationalAdmin: admin,
      maintenanceAccessAdmin: {} as any,
      maintenancePush: null,
    } as unknown as BackendDependencies);

    const apiServer = createServer(app);
    await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
    const appPort = (apiServer.address() as AddressInfo).port;

    try {
      // 1. Maintenance route: deduplicates 3 attachments (1 duplicate) -> 2 unique paths in 1 batch
      const rMaint = await fetch(`http://127.0.0.1:${appPort}/api/v1/maintenance/issues`, {
        headers: { authorization: "Bearer maint", "x-maintenance-contract": "phase1" },
      });
      assert.equal(rMaint.status, 200);
      const maintBody = await rMaint.json() as any;
      assert.equal(requestedBatchPaths[0].length, 2, "Duplicate storage_path must be deduplicated");
      // Issue 1 received attachment[0] (repair -> after_photos[0], signed) and attachment[2] (issue -> before_photos[0], failed -> url null, metadata preserved)
      assert.ok(maintBody.maintenance_issues[0].after_photos[0].url?.includes("token=secret-tok"));
      assert.equal(maintBody.maintenance_issues[0].before_photos[0].url, null);
      assert.equal(maintBody.maintenance_issues[0].before_photos[0].original_filename, "photo-3.jpg");
      // Issue 2 received duplicate of attachment[0] -> also signed!
      assert.ok(maintBody.maintenance_issues[1].before_photos[0].url?.includes("token=secret-tok"));

      // 2. Supervisor route works & denies manager-org or other-org user
      const rSup = await fetch(`http://127.0.0.1:${appPort}/api/v1/supervisor/branches/${ids.branch}/maintenance-issues`, {
        headers: { authorization: "Bearer sup", "x-maintenance-contract": "phase1" },
      });
      assert.equal(rSup.status, 200);
      const rSupDenied = await fetch(`http://127.0.0.1:${appPort}/api/v1/supervisor/branches/${ids.branch}/maintenance-issues`, {
        headers: { authorization: "Bearer mgr", "x-maintenance-contract": "phase1" },
      });
      assert.equal(rSupDenied.status, 403);

      // 3. Manager route works & denies cross-organization access
      const rMgr = await fetch(`http://127.0.0.1:${appPort}/api/v1/management/organizations/${ids.organization}/maintenance-issues`, {
        headers: { authorization: "Bearer mgr", "x-maintenance-contract": "phase1" },
      });
      assert.equal(rMgr.status, 200);
      const rMgrCrossOrg = await fetch(`http://127.0.0.1:${appPort}/api/v1/management/organizations/${ids.otherOrganization}/maintenance-issues`, {
        headers: { authorization: "Bearer mgr", "x-maintenance-contract": "phase1" },
      });
      assert.equal(rMgrCrossOrg.status, 403);

      // 4. Whole-batch HTTP 500 failure: preserves all attachment metadata with url=null and zero individual fallback calls
      failWholeBatch = true;
      const rFail = await fetch(`http://127.0.0.1:${appPort}/api/v1/maintenance/issues`, {
        headers: { authorization: "Bearer maint", "x-maintenance-contract": "phase1" },
      });
      assert.equal(rFail.status, 200);
      const failBody = await rFail.json() as any;
      assert.equal(failBody.maintenance_issues[0].after_photos[0].url, null);
      assert.equal(failBody.maintenance_issues[0].after_photos[0].original_filename, "photo-1.jpg");
      assert.equal(singleFallbackCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => apiServer.close((e) => (e ? reject(e) : resolve())));
      await new Promise<void>((resolve, reject) => mockSupabase.close((e) => (e ? reject(e) : resolve())));
    }
  });

  it("handles reversed response order, missing items, storage timeouts, empty attachments, and >6 batch concurrency cap", async () => {
    const { issues, attachments } = buildIssueFixtures(3, 3);
    let mode: "reversed_missing" | "timeout" | "empty" | "large_cap" = "reversed_missing";
    let batchCalls = 0;
    let singleCalls = 0;
    let active = 0;
    let maxConcurrency = 0;

    const largeFixtures = buildIssueFixtures(250, 750); // 8 batches -> tests concurrency cap = 6

    const mockSupabase = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;

      if (req.url === "/rest/v1/rpc/list_maintenance_issues_v2") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(mode === "large_cap" ? largeFixtures.issues : issues));
        return;
      }
      if (req.url === "/rest/v1/rpc/list_maintenance_issue_attachments") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(mode === "empty" ? [] : mode === "large_cap" ? largeFixtures.attachments : attachments));
        return;
      }
      if (req.url === "/storage/v1/object/sign/maintenance-issue-photos") {
        batchCalls++;
        if (mode === "timeout") {
          // Destroy socket immediately to simulate network/upstream timeout/abort
          req.socket.destroy();
          return;
        }
        active++;
        if (active > maxConcurrency) maxConcurrency = active;
        await new Promise((r) => setTimeout(r, 15));
        active--;

        const parsed = JSON.parse(raw) as { paths?: string[] };
        const paths = parsed.paths ?? [];
        res.setHeader("content-type", "application/json");
        if (mode === "reversed_missing") {
          // Omit paths[1], and return remaining items in reverse order
          const subset = paths.filter((_, i) => i !== 1).reverse();
          res.end(JSON.stringify(subset.map((p) => ({
            error: null,
            path: p,
            signedURL: `/object/sign/maintenance-issue-photos/${p}?token=rev`,
          }))));
          return;
        }
        res.end(JSON.stringify(paths.map((p) => ({
          error: null,
          path: p,
          signedURL: `/object/sign/maintenance-issue-photos/${p}?token=cap`,
        }))));
        return;
      }
      if (req.url?.startsWith("/storage/v1/object/sign/maintenance-issue-photos/")) {
        singleCalls++;
        res.statusCode = 500;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => mockSupabase.listen(0, "127.0.0.1", resolve));
    const port = (mockSupabase.address() as AddressInfo).port;
    const admin = createOperationalAdmin(`http://127.0.0.1:${port}`, "mock-key");

    try {
      // 1. Reversed response order + missing item
      const resRev = await admin.listMaintenanceIssues({ actorUserId: ids.maintenanceUser, contract: "phase1" }) as any;
      assert.ok(resRev.maintenance_issues[0].after_photos[0].url?.includes("photo-1.jpg"));
      assert.equal(resRev.maintenance_issues[1].before_photos[0].url, null); // omitted paths[1]
      assert.ok(resRev.maintenance_issues[2].before_photos[0].url?.includes("photo-3.jpg"));

      // 2. Empty attachments -> 0 batch calls
      mode = "empty";
      const prevCalls = batchCalls;
      const resEmpty = await admin.listMaintenanceIssues({ actorUserId: ids.maintenanceUser, contract: "phase1" }) as any;
      assert.equal(batchCalls, prevCalls);
      assert.deepEqual(resEmpty.maintenance_issues[0].before_photos, []);
      assert.deepEqual(resEmpty.maintenance_issues[0].after_photos, []);

      // 3. Storage socket timeout/abort -> url null, no throw, no single fallback
      mode = "timeout";
      const resTimeout = await admin.listMaintenanceIssues({ actorUserId: ids.maintenanceUser, contract: "phase1" }) as any;
      assert.equal(resTimeout.maintenance_issues[0].after_photos[0].url, null);
      assert.equal(singleCalls, 0);

      // 4. 750 paths -> 8 batches, maxConcurrency strictly 6
      mode = "large_cap";
      batchCalls = 0;
      maxConcurrency = 0;
      const resCap = await admin.listMaintenanceIssues({ actorUserId: ids.maintenanceUser, contract: "phase1" }) as any;
      assert.equal(resCap.maintenance_issues.length, 250);
      assert.equal(batchCalls, 8);
      assert.equal(maxConcurrency, MAINTENANCE_ISSUE_PHOTO_SIGNING_CONCURRENCY);
      assert.equal(singleCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => mockSupabase.close((e) => (e ? reject(e) : resolve())));
    }
  });
});
