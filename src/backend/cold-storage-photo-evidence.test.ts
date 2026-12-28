import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createApp } from "./app";
import { loadBackendConfig, type BackendConfig } from "./config";
import type { AuthenticatedUserContext, BackendDependencies } from "./dependencies";
import { MAX_COLD_STORAGE_PHOTO_BYTES, type ChecklistPersistence } from "./checklist-persistence";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const BRANCH_ID = "22222222-2222-4222-8222-222222222222";
const SUB_ID = "33333333-3333-4333-8333-333333333333";
const ATT_ID = "44444444-4444-4444-8444-444444444444";
const SUP_ID = "55555555-5555-4555-8555-555555555555";
const MGR_ID = "66666666-6666-4666-8666-666666666666";

function makeConfig(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 0,
    trustProxy: false,
    supabase: {
      url: "https://example.supabase.co",
      publishableKey: "test-pub-key",
    },
    dailyAuditGrantSecret: "test-daily-audit-grant-secret-placeholder-32bytes",
    coldStoragePhotoEvidenceEnabled: true,
    ...overrides,
  };
}

async function startTestServer(options: {
  config?: Partial<BackendConfig>;
  persistence?: Partial<ChecklistPersistence>;
} = {}) {
  const makeCtx = (role: "sup" | "mgr"): AuthenticatedUserContext => ({
    getUserContext: async () => ({
      id: role === "sup" ? SUP_ID : MGR_ID,
      email: `${role}@example.com`,
      full_name: role.toUpperCase(),
      full_name_ar: null,
      disabled: false,
      must_change_password: false,
      managed_organizations: role === "mgr" ? [{ id: ORG_ID, name: "Org", slug: "org" }] : [],
    }),
    hasOrganizationManagerAccess: async (_u, orgId) => role === "mgr" && orgId === ORG_ID,
    validateActiveBranches: async () => true,
  } as unknown as AuthenticatedUserContext);

  const deps = {
    checkReadiness: async () => true,
    authVerifier: {
      verify: async (token: string) => {
        if (token === "sup") return { userId: SUP_ID };
        if (token === "mgr") return { userId: MGR_ID };
        return null;
      },
    },
    createUserContext: (token: string) => makeCtx(token === "mgr" ? "mgr" : "sup"),
    checklistPersistence: options.persistence as ChecklistPersistence,
  } as unknown as BackendDependencies;

  const app = createApp(makeConfig(options.config), deps);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("COLD_STORAGE_PHOTO_EVIDENCE_ENABLED defaults to false and fails closed with 503", async () => {
  const defaultCfg = loadBackendConfig({
    NODE_ENV: "test",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "test-pub-key",
    DAILY_AUDIT_GRANT_SECRET: "test-daily-audit-grant-secret-placeholder-32bytes",
  });
  assert.equal(defaultCfg.coldStoragePhotoEvidenceEnabled, false);

  const srv = await startTestServer({ config: { coldStoragePhotoEvidenceEnabled: false } });
  try {
    const res1 = await fetch(`${srv.baseUrl}/api/v1/supervisor/branches/${BRANCH_ID}/checklists/cold_storage/photos`, {
      headers: { Authorization: "Bearer sup" },
    });
    assert.equal(res1.status, 503);

    const res2 = await fetch(`${srv.baseUrl}/api/v1/management/organizations/${ORG_ID}/reports/${SUB_ID}/cold-storage-photos/${ATT_ID}/read-url`, {
      headers: { Authorization: "Bearer mgr" },
    });
    assert.equal(res2.status, 503);
  } finally {
    await srv.close();
  }
});

test("enforces role boundaries, 1 MiB max size, and enriches cold_storage report detail with photos", async () => {
  const srv = await startTestServer({
    persistence: {
      prepareColdStoragePhotoUpload: async () => ({
        submission_id: SUB_ID,
        attachment_id: ATT_ID,
        signed_upload_url: "https://storage.example.test/upload",
        original_filename: "chiller.webp",
      }),
      finalizeColdStoragePhotoUpload: async () => ({
        attachment: {
          id: ATT_ID,
          submission_id: SUB_ID,
          equipment_id: "eq-1",
          slot: "12:00",
          original_filename: "chiller.webp",
          mime_type: "image/webp",
          size_bytes: 112_000,
          created_at: "2026-12-28T10:00:00.000Z",
          availability: "available",
          url: "https://storage.example.test/signed-chiller.webp",
        },
      }),
      listColdStorageCurrentPhotos: async () => [],
      getReport: async () => {
        const { ChecklistAccessError } = await import("./checklist-persistence");
        throw new ChecklistAccessError();
      },
      getManagedOilTrackingReport: async () => {
        const { ChecklistAccessError } = await import("./checklist-persistence");
        throw new ChecklistAccessError();
      },
      getManagedColdStorageReport: async () => ({
        id: SUB_ID,
        branch_id: BRANCH_ID,
        branch_name: "Riyadh Central",
        business_date: "2026-12-28",
        checklist_type: "cold_storage",
        definition_id: "cold_storage_v1",
        submitted_at: "2026-12-28T10:05:00.000Z",
        submitted_by: "Supervisor One",
        completion: 100,
        issue_count: 0,
        status: "compliant",
        rows: [
          {
            equipment_id: "eq-1",
            equipment_code: "CH-01",
            equipment_name: "Main Chiller",
            equipment_type: "refrigerator",
            active: true,
            slot: "12:00",
            temperature_c: 2.5,
            status: "pass",
            corrective_action: "",
            submitted_at: "2026-12-28T10:05:00.000Z",
          },
        ],
      }),
      listColdStorageSubmissionPhotos: async () => [
        {
          id: ATT_ID,
          submission_id: SUB_ID,
          equipment_id: "eq-1",
          slot: "12:00",
          original_filename: "chiller.webp",
          mime_type: "image/webp",
          size_bytes: 112_000,
          created_at: "2026-12-28T10:00:00.000Z",
          availability: "available",
          url: "https://storage.example.test/signed-chiller.webp",
        },
      ],
      createColdStoragePhotoReadUrl: async () => ({
        signed_url: "https://storage.example.test/renewed.webp",
        expires_in: 300,
        original_name: "chiller.webp",
      }),
    },
  });

  try {
    // Reject > 1 MiB photo prepare
    const tooBig = await fetch(`${srv.baseUrl}/api/v1/supervisor/branches/${BRANCH_ID}/checklists/cold_storage/slots/12%3A00/photos/prepare`, {
      method: "POST",
      headers: { Authorization: "Bearer sup", "Content-Type": "application/json" },
      body: JSON.stringify({
        equipment_id: "eq-1",
        mime_type: "image/webp",
        size_bytes: MAX_COLD_STORAGE_PHOTO_BYTES + 1,
        original_filename: "huge.webp",
      }),
    });
    assert.equal(tooBig.status, 400);

    // Manager denied Supervisor upload
    const mgrUpload = await fetch(`${srv.baseUrl}/api/v1/supervisor/branches/${BRANCH_ID}/checklists/cold_storage/slots/12%3A00/photos/prepare`, {
      method: "POST",
      headers: { Authorization: "Bearer mgr", "Content-Type": "application/json" },
      body: JSON.stringify({
        equipment_id: "eq-1",
        mime_type: "image/webp",
        size_bytes: 90_000,
        original_filename: "chiller.webp",
      }),
    });
    assert.equal(mgrUpload.status, 403);

    // Supervisor valid prepare + finalize
    const prepOk = await fetch(`${srv.baseUrl}/api/v1/supervisor/branches/${BRANCH_ID}/checklists/cold_storage/slots/12%3A00/photos/prepare`, {
      method: "POST",
      headers: { Authorization: "Bearer sup", "Content-Type": "application/json" },
      body: JSON.stringify({
        equipment_id: "eq-1",
        mime_type: "image/webp",
        size_bytes: 112_000,
        original_filename: "chiller.webp",
      }),
    });
    assert.equal(prepOk.status, 200);
    const prepJson = (await prepOk.json()) as { submission_id: string; attachment_id: string };
    assert.equal(prepJson.submission_id, SUB_ID);

    const finOk = await fetch(`${srv.baseUrl}/api/v1/supervisor/branches/${BRANCH_ID}/checklists/cold_storage/slots/12%3A00/photos/finalize`, {
      method: "POST",
      headers: { Authorization: "Bearer sup", "Content-Type": "application/json" },
      body: JSON.stringify({
        submission_id: SUB_ID,
        attachment_id: randomUUID(),
        equipment_id: "eq-1",
        mime_type: "image/webp",
        size_bytes: 112_000,
        original_filename: "chiller.webp",
      }),
    });
    assert.equal(finOk.status, 200);

    // Manager opens 1 Cold Storage submission -> receives rows enriched with signed photo
    const mgrDetail = await fetch(`${srv.baseUrl}/api/v1/management/organizations/${ORG_ID}/reports/${SUB_ID}`, {
      headers: { Authorization: "Bearer mgr" },
    });
    assert.equal(mgrDetail.status, 200);
    const detailJson = (await mgrDetail.json()) as {
      rows: Array<{ equipment_id: string; photo?: { id: string; url: string; size_bytes: number } | null }>;
    };
    assert.equal(detailJson.rows[0]?.photo?.id, ATT_ID);
    assert.equal(detailJson.rows[0]?.photo?.size_bytes, 112_000);
    assert.equal(detailJson.rows[0]?.photo?.url, "https://storage.example.test/signed-chiller.webp");

    // On-demand read-url renewal for Manager
    const readUrl = await fetch(`${srv.baseUrl}/api/v1/management/organizations/${ORG_ID}/reports/${SUB_ID}/cold-storage-photos/${ATT_ID}/read-url`, {
      headers: { Authorization: "Bearer mgr" },
    });
    assert.equal(readUrl.status, 200);
    assert.equal(readUrl.headers.get("x-content-type-options"), "nosniff");
  } finally {
    await srv.close();
  }
});
