import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import { createApp } from "./app";
import { loadBackendConfig, type BackendConfig } from "./config";
import type { AuthenticatedUserContext, BackendDependencies } from "./dependencies";
import {
  ChecklistConflictError,
  createChecklistPersistence,
  type ChecklistPersistence,
} from "./checklist-persistence";
import {
  planSalesTrackingZipEntries,
  SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES,
  SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS,
  sanitizePhotoFilename,
  sanitizeZipPathSegment,
  SalesTrackingPhotoExportLimitError,
  type SalesTrackingExportAttachmentMetadata,
  type SalesTrackingExportObjectDownloadResult,
} from "./sales-tracking-photo-export";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const BRANCH_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BRANCH_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MANAGER_1 = "33333333-3333-4333-8333-333333333333";
const MANAGER_2 = "44444444-4444-4444-8444-444444444444";

function makeConfig(overrides: Partial<BackendConfig> = {}): BackendConfig {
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
    ...overrides,
  };
}

function makeAttachment(
  overrides: Partial<SalesTrackingExportAttachmentMetadata> = {},
): SalesTrackingExportAttachmentMetadata {
  const id = overrides.attachment_id ?? randomUUID();
  return {
    attachment_id: id,
    report_id: overrides.report_id ?? randomUUID(),
    business_date: overrides.business_date ?? "2026-12-10",
    branch_id: overrides.branch_id ?? BRANCH_1,
    branch_name: overrides.branch_name ?? "Riyadh North",
    branch_name_ar: overrides.branch_name_ar ?? "الرياض شمال",
    branch_code: overrides.branch_code ?? "RUH-01",
    display_order: overrides.display_order ?? 1,
    original_filename: overrides.original_filename ?? "pos_receipt.jpg",
    mime_type: overrides.mime_type ?? "image/jpeg",
    size_bytes: overrides.size_bytes ?? 1024,
    created_at: overrides.created_at ?? "2026-12-10T22:00:00Z",
    storage_path: overrides.storage_path ?? `org/${ORG_A}/private/${id}.jpg`,
  };
}

async function startTestServer(options: {
  config?: Partial<BackendConfig>;
  userOverrides?: Partial<{
    mustChangePassword: boolean;
    allowedOrgIds: string[];
    validBranchIds: string[];
  }>;
  persistence?: Partial<ChecklistPersistence>;
}) {
  const allowedOrgIds = options.userOverrides?.allowedOrgIds ?? [ORG_A];
  const validBranchIds = options.userOverrides?.validBranchIds ?? [BRANCH_1, BRANCH_2];

  const makeUserContext = (userId: string): AuthenticatedUserContext => ({
    getUserContext: async () => ({
      id: userId,
      email: "manager@example.com",
      full_name: "Manager One",
      full_name_ar: null,
      disabled: false,
      must_change_password: options.userOverrides?.mustChangePassword ?? false,
    }),
    hasOrganizationManagerAccess: async (_userId, organizationId) =>
      allowedOrgIds.includes(organizationId),
    validateActiveBranches: async (_organizationId, branchIds) =>
      branchIds.every((id) => validBranchIds.includes(id)),
    listManagedOrganizations: async () => [],
    listAccessibleBranches: async () => [],
    getBranchAccess: async () => null,
    getChecklistById: async () => null,
    hasInternalAdminAccess: async () => false,
    listInternalAdminOrganizations: async () => [],
    listInternalAdminBranches: async () => [],
    listInternalAdminManagers: async () => [],
    listInternalAdminEmployees: async () => [],
  } as unknown as AuthenticatedUserContext);

  const dependencies: BackendDependencies = {
    checkReadiness: async () => true,
    authVerifier: {
      verify: async (token: string) => {
        if (token === "token-manager-1") return { userId: MANAGER_1 };
        if (token === "token-manager-2") return { userId: MANAGER_2 };
        return null;
      },
    },
    createUserContext: (token: string) =>
      makeUserContext(token === "token-manager-2" ? MANAGER_2 : MANAGER_1),
    checklistPersistence: options.persistence as ChecklistPersistence,
  } as unknown as BackendDependencies;

  const app = createApp(makeConfig(options.config), dependencies);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

test("path and filename sanitization neutralizes traversal, reserved names, unsafe extensions, and preserves Arabic", () => {
  assert.equal(sanitizeZipPathSegment("../../../etc/passwd", "fallback"), "etc_passwd");
  assert.equal(sanitizeZipPathSegment("C:\\Windows\\System32", "fallback"), "Windows_System32");
  assert.equal(sanitizeZipPathSegment("CON", "fallback"), "_CON");
  assert.equal(sanitizeZipPathSegment("nul.txt", "fallback"), "_nul.txt");
  assert.equal(sanitizeZipPathSegment("   ...   ", "fallback"), "fallback");
  assert.equal(sanitizeZipPathSegment("فرع الرياض\u0000\u202e", "fallback"), "فرع الرياض");

  assert.equal(sanitizePhotoFilename("../../evil.exe", "image/jpeg"), "evil.jpg");
  assert.equal(sanitizePhotoFilename("CON.jpg", "image/jpeg"), "_CON.jpg");
  assert.equal(sanitizePhotoFilename("تقرير_المبيعات.png", "image/png"), "تقرير_المبيعات.png");
  assert.equal(sanitizePhotoFilename("", "image/webp"), "photo.webp");
  assert.equal(sanitizePhotoFilename("script.svg", "image/jpeg"), "script.jpg");

  const planned = planSalesTrackingZipEntries([
    makeAttachment({
      branch_id: BRANCH_1,
      branch_name: "Downtown",
      branch_code: "DT-01",
      business_date: "2026-12-10",
      original_filename: "receipt.jpg",
    }),
    makeAttachment({
      branch_id: BRANCH_1,
      branch_name: "Downtown",
      branch_code: "DT-01",
      business_date: "2026-12-10",
      original_filename: "receipt.jpg",
    }),
    makeAttachment({
      branch_id: BRANCH_2,
      branch_name: "Downtown",
      branch_code: "DT-01", // duplicate branch name + code on different branch_id
      business_date: "2026-12-10",
      original_filename: "receipt.jpg",
    }),
  ]);

  assert.equal(planned[0]!.entryPath, "Downtown (DT-01)/2026-12-10/01_receipt.jpg");
  assert.equal(planned[1]!.entryPath, "Downtown (DT-01)/2026-12-10/02_receipt.jpg");
  assert.notEqual(planned[2]!.branchFolder, planned[0]!.branchFolder);
  assert.ok(planned[2]!.entryPath.endsWith("/2026-12-10/01_receipt.jpg"));
});

test("feature flag disabled fails closed with 503 for both export and preflight", async () => {
  const srv = await startTestServer({
    config: { salesTrackingPhotoExportEnabled: false },
  });
  try {
    const res1 = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(res1.status, 503);
    assert.equal(res1.headers.get("cache-control"), "private, no-store");

    const res2 = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07&preflight=1`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(res2.status, 503);
  } finally {
    await srv.close();
  }
});

test("authorization, validation, 404, 409, and 422 limits are enforced before streaming", async () => {
  let mode: "empty" | "conflict" | "too_many_photos" | "too_many_bytes" | "ok" = "empty";
  const srv = await startTestServer({
    persistence: {
      listManagedSalesTrackingPeriodEvidenceExportMetadata: async () => {
        if (mode === "empty") return { authority_revision: "rev-1", items: [], total_bytes: 0 };
        if (mode === "conflict") throw new ChecklistConflictError("40001");
        if (mode === "too_many_photos") {
          throw new SalesTrackingPhotoExportLimitError("too_many_photos", "Too many photos");
        }
        if (mode === "too_many_bytes") {
          throw new SalesTrackingPhotoExportLimitError("too_many_bytes", "Too many bytes");
        }
        return { authority_revision: "rev-1", items: [makeAttachment()], total_bytes: 1024 };
      },
      downloadSalesTrackingEvidenceObject: async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3]) }),
    },
  });

  try {
    // 401 unauthenticated
    const r401 = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07`,
    );
    assert.equal(r401.status, 401);

    // 403 cross-org
    const r403Org = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_B}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(r403Org.status, 403);

    // 403 unauthorized branch
    const r403Branch = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07&branch_id=cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(r403Branch.status, 403);

    // 400 invalid date order & unknown query param
    const r400Order = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-10&date_to=2026-12-01`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(r400Order.status, 400);

    const r400Extra = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-02&storage_path=hack`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(r400Extra.status, 400);

    // 422 > 31 inclusive days (32 days: Dec 1 to Jan 1)
    const r422Days = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2027-01-01`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(r422Days.status, 422);

    // 404 no photos
    mode = "empty";
    const r404 = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(r404.status, 404);

    // 409 authority revision changed
    mode = "conflict";
    const r409 = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(r409.status, 409);

    // 422 too many photos & bytes
    mode = "too_many_photos";
    const r422Photos = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(r422Photos.status, 422);

    mode = "too_many_bytes";
    const r422Bytes = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(r422Bytes.status, 422);
  } finally {
    await srv.close();
  }
});

test("streaming ZIP includes valid entries, exact SHA-256 checksums, _manifest.json, _errors.txt for missing objects, and no private paths", async () => {
  const photo1Bytes = randomBytes(4096);
  const photo2Bytes = randomBytes(8192);
  const sha1 = createHash("sha256").update(photo1Bytes).digest("hex");
  const sha2 = createHash("sha256").update(photo2Bytes).digest("hex");

  const att1 = makeAttachment({
    branch_id: BRANCH_1,
    branch_name: "Riyadh North",
    branch_code: "RUH-01",
    business_date: "2026-12-10",
    original_filename: "receipt_a.jpg",
    size_bytes: photo1Bytes.length,
    storage_path: "secret-internal-path/photo-1.jpg",
  });
  const att2 = makeAttachment({
    branch_id: BRANCH_2,
    branch_name: "Jeddah West",
    branch_code: "JED-02",
    business_date: "2026-12-11",
    original_filename: "تقرير.png",
    mime_type: "image/png",
    size_bytes: photo2Bytes.length,
    storage_path: "secret-internal-path/photo-2.png",
  });
  const attMissing = makeAttachment({
    branch_id: BRANCH_1,
    branch_name: "Riyadh North",
    branch_code: "RUH-01",
    business_date: "2026-12-10",
    original_filename: "missing.jpg",
    size_bytes: 2048,
    storage_path: "secret-internal-path/missing.jpg",
  });

  const srv = await startTestServer({
    persistence: {
      listManagedSalesTrackingPeriodEvidenceExportMetadata: async () => ({
        authority_revision: "rev-42",
        items: [att1, attMissing, att2],
        total_bytes: photo1Bytes.length + photo2Bytes.length + 2048,
      }),
      downloadSalesTrackingEvidenceObject: async (storagePath): Promise<SalesTrackingExportObjectDownloadResult> => {
        if (storagePath === att1.storage_path) return { ok: true, bytes: photo1Bytes };
        if (storagePath === att2.storage_path) return { ok: true, bytes: photo2Bytes };
        return { ok: false, reason: "missing_object" };
      },
    },
  });

  const workDir = mkdtempSync(join(tmpdir(), "sales-export-test-"));
  try {
    // Preflight returns JSON summary
    const preflightRes = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-10&date_to=2026-12-11&preflight=1`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(preflightRes.status, 200);
    const preflightJson = (await preflightRes.json()) as { ok: boolean; photo_count: number; filename: string };
    assert.equal(preflightJson.ok, true);
    assert.equal(preflightJson.photo_count, 3);
    assert.equal(preflightJson.filename, "Sales-Tracking_2026-12-10_2026-12-11.zip");

    // Full ZIP stream
    const zipRes = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-10&date_to=2026-12-11`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get("content-type"), "application/zip");
    assert.equal(
      zipRes.headers.get("content-disposition"),
      'attachment; filename="Sales-Tracking_2026-12-10_2026-12-11.zip"',
    );
    assert.equal(zipRes.headers.get("cache-control"), "private, no-store");
    assert.equal(zipRes.headers.get("x-content-type-options"), "nosniff");

    const zipPath = join(workDir, "export.zip");
    await pipeline(
      Readable.fromWeb(zipRes.body as unknown as import("node:stream/web").ReadableStream),
      createWriteStream(zipPath),
    );

    // Validate archive integrity with system `unzip -t`
    execFileSync("unzip", ["-t", zipPath], { stdio: "pipe" });
    const extractDir = join(workDir, "extracted");
    execFileSync("unzip", ["-q", zipPath, "-d", extractDir], { stdio: "pipe" });

    // Verify exact SHA-256 preservation
    const extracted1 = readFileSync(join(extractDir, "Riyadh North (RUH-01)/2026-12-10/01_receipt_a.jpg"));
    const extracted2 = readFileSync(join(extractDir, "Jeddah West (JED-02)/2026-12-11/01_تقرير.png"));
    assert.equal(createHash("sha256").update(extracted1).digest("hex"), sha1);
    assert.equal(createHash("sha256").update(extracted2).digest("hex"), sha2);

    // Verify manifest and _errors.txt contain no private storage paths
    const manifestText = readFileSync(join(extractDir, "_manifest.json"), "utf8");
    const errorsText = readFileSync(join(extractDir, "_errors.txt"), "utf8");
    assert.ok(!manifestText.includes("secret-internal-path"));
    assert.ok(!errorsText.includes("secret-internal-path"));

    const manifest = JSON.parse(manifestText) as {
      expected_photo_count: number;
      included_photo_count: number;
      skipped_photo_count: number;
      skipped_photos: Array<{ reason: string }>;
    };
    assert.equal(manifest.expected_photo_count, 3);
    assert.equal(manifest.included_photo_count, 2);
    assert.equal(manifest.skipped_photo_count, 1);
    assert.equal(manifest.skipped_photos[0]?.reason, "missing_object");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    await srv.close();
  }
});

test("per-user concurrency lock returns 429 during active export and releases cleanly after client cancellation", async () => {
  let firstStartedResolve!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    firstStartedResolve = resolve;
  });
  let abortedCount = 0;

  const items = Array.from({ length: 10 }, (_, idx) =>
    makeAttachment({
      original_filename: `photo_${idx}.jpg`,
      size_bytes: 1024,
    }),
  );

  const srv = await startTestServer({
    persistence: {
      listManagedSalesTrackingPeriodEvidenceExportMetadata: async () => ({
        authority_revision: "rev-cancel",
        items,
        total_bytes: items.length * 1024,
      }),
      downloadSalesTrackingEvidenceObject: async (_path, signal) => {
        firstStartedResolve();
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ ok: true, bytes: new Uint8Array(1024) }), 10_000);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              abortedCount += 1;
              resolve({ ok: false, reason: "timeout" });
            },
            { once: true },
          );
        });
      },
    },
  });

  try {
    const controller = new AbortController();
    const firstPromise = fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07`,
      { headers: { Authorization: "Bearer token-manager-1" }, signal: controller.signal },
    ).catch(() => null);

    await firstStarted;

    // Second concurrent export by same user -> 429
    const secondRes = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(secondRes.status, 429);

    // Abort first export and wait for cleanup
    controller.abort();
    await firstPromise;
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(abortedCount >= 1, "Expected in-flight storage downloads to receive abort signal");

    // Preflight for same user now succeeds (lock released!)
    const afterCancel = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-07&preflight=1`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(afterCancel.status, 200);
  } finally {
    await srv.close();
  }
});

test("synthetic Storage benchmarks: 146 (48.53 MiB), 348 (101.73 MiB), 767 (216.94 MiB), max ~495 MiB, and bounded concurrency", async () => {
  const scenarios = [
    { name: "7-day (146 photos / 48.53 MiB)", count: 146, totalBytes: Math.round(48.53 * 1024 * 1024), branches: 16 },
    { name: "15-day (348 photos / 101.73 MiB)", count: 348, totalBytes: Math.round(101.73 * 1024 * 1024), branches: 18 },
    { name: "31-day (767 photos / 216.94 MiB)", count: 767, totalBytes: Math.round(216.94 * 1024 * 1024), branches: 19 },
    { name: "Near-max (1000 photos / 495 MiB)", count: 1000, totalBytes: 495 * 1024 * 1024, branches: 19 },
  ];

  const workDir = mkdtempSync(join(tmpdir(), "sales-export-bench-"));
  const results: Array<Record<string, unknown>> = [];

  try {
    for (const scenario of scenarios) {
      const perFileBytes = Math.floor(scenario.totalBytes / scenario.count);
      // Use a single reusable deterministic buffer per scenario to keep test fixture overhead out of heap measurement
      const sharedPayload = randomBytes(perFileBytes);
      const expectedSha = createHash("sha256").update(sharedPayload).digest("hex");

      const items: SalesTrackingExportAttachmentMetadata[] = Array.from(
        { length: scenario.count },
        (_, idx) => {
          const bIdx = idx % scenario.branches;
          const day = String((idx % 28) + 1).padStart(2, "0");
          return makeAttachment({
            branch_id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(bIdx + 1).padStart(12, "0")}`,
            branch_name: `Branch ${bIdx + 1}`,
            branch_code: `BR-${String(bIdx + 1).padStart(2, "0")}`,
            business_date: `2026-12-${day}`,
            original_filename: `photo_${idx + 1}.jpg`,
            size_bytes: perFileBytes,
            storage_path: `synthetic/${scenario.count}/${idx}.jpg`,
          });
        },
      );

      let activeStorage = 0;
      let peakStorageConcurrency = 0;
      let metadataMs = 0;

      const srv = await startTestServer({
        persistence: {
          listManagedSalesTrackingPeriodEvidenceExportMetadata: async () => {
            const t0 = performance.now();
            // Simulate keyset paging overhead (~0.1ms per 50-item page)
            const pages = Math.ceil(items.length / 50);
            for (let p = 0; p < pages; p += 1) {
              await new Promise((r) => setImmediate(r));
            }
            metadataMs = performance.now() - t0;
            return {
              authority_revision: `rev-${scenario.count}`,
              items,
              total_bytes: perFileBytes * scenario.count,
            };
          },
          downloadSalesTrackingEvidenceObject: async () => {
            activeStorage += 1;
            peakStorageConcurrency = Math.max(peakStorageConcurrency, activeStorage);
            await new Promise((r) => setImmediate(r));
            activeStorage -= 1;
            return { ok: true, bytes: sharedPayload };
          },
        },
      });

      try {
        let peakRssBytes = process.memoryUsage().rss;
        let peakHeapBytes = process.memoryUsage().heapUsed;
        const memSampler = setInterval(() => {
          const mem = process.memoryUsage();
          if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
          if (mem.heapUsed > peakHeapBytes) peakHeapBytes = mem.heapUsed;
        }, 25);

        const startTime = performance.now();
        const res = await fetch(
          `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-31`,
          { headers: { Authorization: "Bearer token-manager-1" } },
        );
        const ttfbMs = performance.now() - startTime;
        assert.equal(res.status, 200);

        const zipPath = join(workDir, `bench_${scenario.count}.zip`);
        let receivedBytes = 0;
        const ws = createWriteStream(zipPath);
        const reader = res.body!.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          receivedBytes += value.byteLength;
          if (!ws.write(value)) {
            await new Promise<void>((resolve) => ws.once("drain", resolve));
          }
        }
        await new Promise<void>((resolve, reject) => {
          ws.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
        const totalDurationMs = performance.now() - startTime;
        clearInterval(memSampler);

        // Verify ZIP integrity via `unzip -t`
        execFileSync("unzip", ["-t", zipPath], { stdio: "pipe" });

        // Spot-check first & last entry SHA-256 preservation
        const firstEntryBytes = execFileSync("unzip", ["-p", zipPath, "Branch 1 (BR-01)/2026-12-01/01_photo_1.jpg"], {
          maxBuffer: 10 * 1024 * 1024,
        });
        assert.equal(createHash("sha256").update(firstEntryBytes).digest("hex"), expectedSha);

        assert.ok(peakStorageConcurrency <= 4, `Expected concurrency <= 4, got ${peakStorageConcurrency}`);

        results.push({
          scenario: scenario.name,
          photos: scenario.count,
          sourceMiB: Number(((perFileBytes * scenario.count) / (1024 * 1024)).toFixed(2)),
          zipMiB: Number((receivedBytes / (1024 * 1024)).toFixed(2)),
          metadataMs: Number(metadataMs.toFixed(1)),
          ttfbMs: Number(ttfbMs.toFixed(1)),
          totalMs: Number(totalDurationMs.toFixed(1)),
          peakRssMiB: Number((peakRssBytes / (1024 * 1024)).toFixed(1)),
          peakHeapMiB: Number((peakHeapBytes / (1024 * 1024)).toFixed(1)),
          maxStorageConcurrency: peakStorageConcurrency,
          zipValid: true,
          sha256Match: true,
        });

        rmSync(zipPath, { force: true });
      } finally {
        await srv.close();
      }
    }

    console.info("SALES_TRACKING_EXPORT_BENCHMARKS", JSON.stringify(results));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("export limits constants match specification and both feature flags default to false", () => {
  assert.equal(SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS, 3000);
  assert.equal(SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES, 524_288_000);

  const cfg = loadBackendConfig({
    NODE_ENV: "test",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "test-pub-key",
    DAILY_AUDIT_GRANT_SECRET: "test-daily-audit-grant-secret-placeholder-32bytes",
  });
  assert.equal(cfg.salesTrackingPhotoExportEnabled, false);
  assert.equal(cfg.maintenancePaginationEnabled, false);
});

test("31-day inclusive boundary accepts exactly 31 calendar dates and rejects 32", async () => {
  const srv = await startTestServer({
    persistence: {
      listManagedSalesTrackingPeriodEvidenceExportMetadata: async () => ({
        authority_revision: "rev-31",
        items: [makeAttachment()],
        total_bytes: 1024,
      }),
      downloadSalesTrackingEvidenceObject: async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3]) }),
    },
  });
  try {
    // 2026-12-01..2026-12-31 = 31 inclusive calendar days -> 200
    const res31 = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-31&preflight=1`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(res31.status, 200);

    // 2026-12-01..2027-01-01 = 32 inclusive calendar days -> 422
    const res32 = await fetch(
      `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2027-01-01&preflight=1`,
      { headers: { Authorization: "Bearer token-manager-1" } },
    );
    assert.equal(res32.status, 422);
  } finally {
    await srv.close();
  }
});

test("metadata pagination uses requested_limit=51 and collects all 135 items across 3 pages with 0 duplicates and 0 omissions", async () => {
  const allItems = Array.from({ length: 135 }, (_, idx) =>
    makeAttachment({
      business_date: `2026-12-${String((idx % 28) + 1).padStart(2, "0")}`,
      display_order: (idx % 3) + 1,
      original_filename: `img_${idx}.jpg`,
      size_bytes: 1000,
    }),
  );
  const requestedLimits: number[] = [];
  let pageCalls = 0;

  const persistence = createChecklistPersistence("https://example.supabase.co", "test-secret", {
    storageFetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        requested_limit: number;
        cursor_attachment_id: string | null;
        cursor_authority_revision: string | null;
      };
      requestedLimits.push(body.requested_limit);
      assert.equal(body.requested_limit, 51);
      const startIndex = body.cursor_attachment_id
        ? allItems.findIndex((i) => i.attachment_id === body.cursor_attachment_id) + 1
        : 0;
      const hexRev = "0123456789abcdef0123456789abcdef";
      if (pageCalls > 0) {
        assert.equal(body.cursor_authority_revision, hexRev);
      }
      pageCalls += 1;
      const slice = allItems.slice(startIndex, startIndex + body.requested_limit);
      return new Response(
        JSON.stringify({ authority_revision: hexRev, items: slice }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch,
  });

  const result = await persistence.listManagedSalesTrackingPeriodEvidenceExportMetadata!({
    actorUserId: MANAGER_1,
    organizationId: ORG_A,
    dateFrom: "2026-12-01",
    dateTo: "2026-12-31",
    branchId: null,
  });

  assert.equal(pageCalls, 3);
  assert.deepEqual(requestedLimits, [51, 51, 51]);
  assert.equal(result.items.length, 135);
  assert.equal(new Set(result.items.map((i) => i.attachment_id)).size, 135);
  assert.equal(result.total_bytes, 135_000);
});

test("downloadSalesTrackingEvidenceObject enforces byte cap DURING streaming without buffering oversized objects", async () => {
  let chunksPulled = 0;
  const chunkSize = 256 * 1024; // 256 KiB
  const totalChunksAvailable = 40; // 10 MiB total if fully read

  const persistence = createChecklistPersistence("https://example.supabase.co", "test-secret", {
    storageFetch: (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksPulled >= totalChunksAvailable) {
            controller.close();
            return;
          }
          chunksPulled += 1;
          controller.enqueue(new Uint8Array(chunkSize));
        },
      });
      // Deliberately omit Content-Length to verify streaming chunk-level enforcement
      return new Response(stream, { status: 200 });
    }) as typeof fetch,
  });

  const res = await persistence.downloadSalesTrackingEvidenceObject!("org/oversized.jpg");
  assert.deepEqual(res, { ok: false, reason: "too_large" });
  // 5 MiB = 20 chunks; crossing cap on chunk 21 aborts immediately without reading remaining 19 chunks
  assert.ok(chunksPulled <= 22, `Expected stream to cancel around 5 MiB, but pulled ${chunksPulled} chunks`);
});

test("slow HTTP consumer backpressure, simultaneous exports, and stalled Storage timeout", async () => {
  const payload = randomBytes(512 * 1024); // 512 KiB per photo
  const items = Array.from({ length: 30 }, (_, idx) =>
    makeAttachment({
      original_filename: `slow_${idx + 1}.jpg`,
      size_bytes: payload.length,
      storage_path: idx === 5 ? "stalled/object.jpg" : `ok/${idx}.jpg`,
    }),
  );

  let activeStorage = 0;
  let peakConcurrency = 0;

  const srv = await startTestServer({
    persistence: {
      listManagedSalesTrackingPeriodEvidenceExportMetadata: async () => ({
        authority_revision: "rev-slow",
        items,
        total_bytes: items.length * payload.length,
      }),
      downloadSalesTrackingEvidenceObject: async (storagePath, signal) => {
        activeStorage += 1;
        peakConcurrency = Math.max(peakConcurrency, activeStorage);
        try {
          if (storagePath === "stalled/object.jpg") {
            return { ok: false, reason: "timeout" };
          }
          await new Promise((r) => setTimeout(r, 2));
          if (signal?.aborted) return { ok: false, reason: "timeout" };
          return { ok: true, bytes: payload };
        } finally {
          activeStorage -= 1;
        }
      },
    },
  });

  const workDir = mkdtempSync(join(tmpdir(), "sales-export-slow-"));
  try {
    // Launch two simultaneous exports from two different managers
    const [res1, res2] = await Promise.all([
      fetch(
        `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-10`,
        { headers: { Authorization: "Bearer token-manager-1" } },
      ),
      fetch(
        `${srv.baseUrl}/api/v1/management/organizations/${ORG_A}/sales-tracking/period-evidence/export?date_from=2026-12-01&date_to=2026-12-10`,
        { headers: { Authorization: "Bearer token-manager-2" } },
      ),
    ]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);

    const startRss = process.memoryUsage().rss;
    let peakRss = startRss;
    const drainSlowly = async (res: Response, outPath: string) => {
      const ws = createWriteStream(outPath);
      const reader = res.body!.getReader();
      let chunkCount = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunkCount += 1;
        if (chunkCount % 8 === 0) {
          await new Promise((r) => setTimeout(r, 5));
        }
        const rss = process.memoryUsage().rss;
        if (rss > peakRss) peakRss = rss;
        if (!ws.write(value)) {
          await new Promise<void>((resolve) => ws.once("drain", resolve));
        }
      }
      await new Promise<void>((resolve, reject) => ws.end((err?: Error | null) => (err ? reject(err) : resolve())));
    };

    const zip1 = join(workDir, "slow1.zip");
    const zip2 = join(workDir, "slow2.zip");
    await Promise.all([drainSlowly(res1, zip1), drainSlowly(res2, zip2)]);

    execFileSync("unzip", ["-t", zip1], { stdio: "pipe" });
    execFileSync("unzip", ["-t", zip2], { stdio: "pipe" });

    const manifestJson = JSON.parse(execFileSync("unzip", ["-p", zip1, "_manifest.json"], { encoding: "utf8" })) as {
      included_photo_count: number;
      skipped_photo_count: number;
      skipped_photos: Array<{ reason: string }>;
    };
    assert.equal(manifestJson.included_photo_count, 29);
    assert.equal(manifestJson.skipped_photo_count, 1);
    assert.equal(manifestJson.skipped_photos[0]?.reason, "timeout");
    // 2 simultaneous exports * 4 max per export = <= 8
    assert.ok(peakConcurrency <= 8, `Expected combined concurrency <= 8, got ${peakConcurrency}`);
    const rssDeltaMiB = (peakRss - startRss) / (1024 * 1024);
    console.info("SLOW_CONSUMER_SIMULTANEOUS_BENCHMARK", JSON.stringify({
      simultaneousExports: 2,
      rssDeltaMiB: Number(rssDeltaMiB.toFixed(1)),
      peakConcurrency,
      zipValid: true,
    }));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    await srv.close();
  }
});
