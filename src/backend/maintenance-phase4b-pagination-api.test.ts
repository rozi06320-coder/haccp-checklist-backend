import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createApp, type BackendDependencies } from "./app.ts";
import { loadBackendConfig, type BackendConfig } from "./config.ts";
import { createOperationalAdmin, OperationalAccessError, OperationalAttachmentNotFoundError } from "./operational.ts";

const ids = {
  orgA: "11111111-1111-4111-8111-111111111111",
  orgB: "11111111-1111-4111-8111-111111111112",
  branchA: "22222222-2222-4222-8222-222222222221",
  branchB: "22222222-2222-4222-8222-222222222222",
  maintUser: "33333333-3333-4333-8333-333333333330",
  supervisor: "33333333-3333-4333-8333-333333333331",
  manager: "33333333-3333-4333-8333-333333333332",
  accessUser: "33333333-3333-4333-8333-333333333333",
  issue1: "44444444-4444-4444-8444-444444444441",
  issueHistorical: "44444444-4444-4444-8444-444444444499",
  issueOtherOrg: "44444444-4444-4444-8444-444444444442",
  att1: "55555555-5555-4555-8555-555555555551",
  att2: "55555555-5555-4555-8555-555555555552",
  update1: "66666666-6666-4666-8666-666666666661",
};

const baseConfig: BackendConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 3001,
  trustProxy: false,
  supabase: {
    url: "https://example.supabase.co",
    publishableKey: "anon-key-placeholder",
    secretKey: "service-role-key-placeholder",
  },
  dailyAuditGrantSecret: "test-daily-audit-grant-secret-placeholder-32-bytes",
  branchDayOffEnabled: false,
  customColdStorageScheduleEnabled: false,
  employeeLeftCompanyDateEnabled: false,
  maintenancePaginationEnabled: true,
};

let activeServer: ReturnType<ReturnType<typeof createApp>["listen"]> | null = null;
let activeApp: ReturnType<typeof createApp> | null = null;

afterEach(async () => {
  if (activeServer) {
    await new Promise<void>((resolve) => activeServer!.close(() => resolve()));
    activeServer = null;
    activeApp = null;
  }
});

async function dispatch(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  options: { token?: string; cookie?: string; headers?: Record<string, string>; body?: unknown } = {},
) {
  if (activeServer && activeApp !== app) {
    await new Promise<void>((resolve) => activeServer!.close(() => resolve()));
    activeServer = null;
  }
  if (!activeServer || !activeServer.listening) {
    activeApp = app;
    activeServer = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => activeServer!.once("listening", resolve));
  }
  const { port } = activeServer.address() as { port: number };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...(options.headers ?? {}),
  };
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? JSON.parse(text) : null,
  };
}

function makeSummaryRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    branch_id: ids.branchA,
    branch_name: "Main Branch",
    location_scope: "branch",
    title: "Broken Compressor",
    category: "refrigeration",
    priority: "high",
    status: "new",
    description: "Walk-in chiller warm",
    location: "Kitchen",
    reported_by: ids.supervisor,
    reporter_name: "Supervisor One",
    assigned_to: null,
    responsible_person_name: "Tech A",
    revision: 1,
    planned_repair_date: "2026-12-16",
    created_at: "2026-12-14T10:00:00.000Z",
    updated_at: "2026-12-14T10:00:00.000Z",
    before_photo_count: 1,
    after_photo_count: 0,
    update_count: 1,
    latest_update_at: "2026-12-14T10:05:00.000Z",
    latest_update_status: "new",
    ...overrides,
  };
}

function makeLegacyRow(id: string) {
  return {
    id,
    branch_id: ids.branchA,
    branch_name: "Main Branch",
    title: "Broken Compressor",
    category: "refrigeration",
    priority: "high",
    status: "new",
    description: "Walk-in chiller warm",
    location: "Kitchen",
    reported_by: ids.supervisor,
    reporter_name: "Supervisor One",
    assigned_to: null,
    responsible_person_name: "Tech A",
    revision: 1,
    planned_repair_date: "2026-12-16",
    created_at: "2026-12-14T10:00:00.000Z",
    updated_at: "2026-12-14T10:00:00.000Z",
    updates: [],
    before_photo: null,
    after_photo: null,
    before_photos: [],
    after_photos: [],
  };
}

function makeDetailRpcRow(id: string) {
  const { before_photo, after_photo, before_photos, after_photos, ...rest } = makeLegacyRow(id);
  void before_photo;
  void after_photo;
  void before_photos;
  void after_photos;
  return {
    ...rest,
    organization_id: ids.orgA,
    location_scope: "branch",
  };
}

const defaultStatusCounts = {
  new: 1,
  in_progress: 0,
  waiting_parts: 0,
  resolved: 0,
  closed: 0,
  open: 1,
  completed: 0,
  all: 1,
};

const defaultStatusCountsV2 = {
  ...defaultStatusCounts,
  urgent_high: 1,
};

const defaultDateCounts = {
  reference_date: "2026-12-15",
  yesterday_date: "2026-12-14",
  all: 1,
  today: 1,
  yesterday: 0,
};

function createDeps(options: {
  rpcHandler?: (name: string, params: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
  signUrlHandler?: (path: string, expiresIn: number) => Promise<{ data: { signedUrl: string } | null; error: unknown }>;
  signUrlsHandler?: (paths: string[], expiresIn: number) => Promise<{ data: Array<{ error: string | null; path: string | null; signedUrl: string | null }> | null; error: unknown }>;
  operationalOverrides?: Partial<NonNullable<BackendDependencies["operationalAdmin"]>>;
} = {}): BackendDependencies {
  let signCounter = 0;
  const mockSupabaseClient = {
    rpc: async (name: string, params: Record<string, unknown>) => {
      if (options.rpcHandler) return options.rpcHandler(name, params);
      return { data: [], error: null };
    },
    from: () => ({ select: () => ({ data: [], error: null }) }),
    storage: {
      from: () => ({
        createSignedUrl: async (path: string, expiresIn: number) => {
          signCounter += 1;
          if (options.signUrlHandler) return options.signUrlHandler(path, expiresIn);
          return { data: { signedUrl: `https://signed.example.test/${encodeURIComponent(path)}?v=${signCounter}&ttl=${expiresIn}` }, error: null };
        },
        createSignedUrls: async (paths: string[], expiresIn: number) => {
          signCounter += 1;
          if (options.signUrlsHandler) return options.signUrlsHandler(paths, expiresIn);
          return {
            data: paths.map((path) => ({
              error: null,
              path,
              signedUrl: `https://signed.example.test/${encodeURIComponent(path)}?v=${signCounter}&ttl=${expiresIn}`,
            })),
            error: null,
          };
        },
      }),
    },
  };

  const operationalAdmin = {
    ...createOperationalAdmin("https://example.supabase.co", "service-role-key", mockSupabaseClient as never),
    ...options.operationalOverrides,
  };

  return {
    authVerifier: {
      async verify(token) {
        if (token === "maint") return { userId: ids.maintUser, email: "maint@example.test" };
        if (token === "sup") return { userId: ids.supervisor, email: "sup@example.test" };
        if (token === "mgr") return { userId: ids.manager, email: "mgr@example.test" };
        return null;
      },
    },
    createUserContext: () => ({
      async getUserContext(userId) {
        if (userId === ids.maintUser) {
          return {
            id: ids.maintUser,
            disabled: false,
            must_change_password: false,
            managed_organizations: [],
            branches: [],
          };
        }
        if (userId === ids.supervisor) {
          return {
            id: ids.supervisor,
            disabled: false,
            must_change_password: false,
            managed_organizations: [],
            branches: [{ id: ids.branchA, role: "branch_manager" }],
          };
        }
        if (userId === ids.manager) {
          return {
            id: ids.manager,
            disabled: false,
            must_change_password: false,
            managed_organizations: [{ id: ids.orgA, name: "Org A" }],
            branches: [],
          };
        }
        return null;
      },
    }),
    pinCrypto: {
      verifyMaintenanceGrant: (token: string) =>
        token === "pin-grant-org-a" ? { sessionId: "sess-1", accessUserId: ids.accessUser } : null,
    } as never,
    maintenanceAccessAdmin: {
      validateAccessGrant: async () => ({
        access_user_id: ids.accessUser,
        organization_id: ids.orgA,
      }),
    } as never,
    operationalAdmin,
  };
}

function readinessProbeOk(name: string, params: Record<string, unknown>) {
  if (
    ((name.endsWith("_page") || name.endsWith("_page_v2")) && params.requested_page_size === 0)
    || (name.endsWith("_detail") && params.target_issue_id === null)
    || (name.endsWith("_attachment_for_read") && params.target_issue_id === null)
  ) {
    return { data: null, error: { code: "22023", message: "probe ok" } };
  }
  return null;
}

describe("Phase 4B Maintenance pagination, detail & on-demand read-url API", () => {
  it("defaults MAINTENANCE_PAGINATION_ENABLED=false and rejects phase2/detail/read-url when disabled while preserving legacy/phase1", async () => {
    const defaultCfg = loadBackendConfig({
      NODE_ENV: "test",
      API_HOST: "127.0.0.1",
      API_PORT: "3001",
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: "anon-key",
      DAILY_AUDIT_GRANT_SECRET: "test-daily-audit-grant-secret-placeholder-32-bytes",
    });
    assert.equal(defaultCfg.maintenancePaginationEnabled, false);

    const disabledApp = createApp(
      { ...baseConfig, maintenancePaginationEnabled: false },
      createDeps({
        rpcHandler: async (name) => {
          if (name === "list_maintenance_issues_v2" || name === "list_supervisor_maintenance_issues_v2" || name === "list_managed_maintenance_issues_v2") {
            return { data: [makeLegacyRow(ids.issue1).constructor === Object ? { ...makeLegacyRow(ids.issue1), organization_id: ids.orgA } : {}], error: null };
          }
          if (name === "list_maintenance_issue_attachments") return { data: [], error: null };
          throw new Error(`Unexpected RPC ${name}`);
        },
        operationalOverrides: {
          listMaintenanceIssues: async () => ({ maintenance_issues: [makeLegacyRow(ids.issue1)] }),
          listSupervisorMaintenanceIssues: async () => ({ maintenance_issues: [makeLegacyRow(ids.issue1)] }),
          listManagedMaintenanceIssues: async () => {
            const { assigned_to, ...rest } = makeLegacyRow(ids.issue1);
            void assigned_to;
            return { maintenance_issues: [rest] };
          },
        },
      }),
    );

    // Phase 2 rejected with 503 when disabled
    const maintPhase2 = await dispatch(disabledApp, "GET", "/api/v1/maintenance/issues", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(maintPhase2.status, 503);
    assert.equal(maintPhase2.json.error.code, "service_unavailable");

    const supDetail = await dispatch(disabledApp, "GET", `/api/v1/supervisor/branches/${ids.branchA}/maintenance-issues/${ids.issue1}`, { token: "sup" });
    assert.equal(supDetail.status, 503);

    const mgrReadUrl = await dispatch(disabledApp, "GET", `/api/v1/management/organizations/${ids.orgA}/maintenance-issues/${ids.issue1}/photos/${ids.att1}/read-url`, { token: "mgr" });
    assert.equal(mgrReadUrl.status, 503);

    // Phase 1 / legacy still succeed
    const maintPhase1 = await dispatch(disabledApp, "GET", "/api/v1/maintenance/issues", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase1" },
    });
    assert.equal(maintPhase1.status, 200);
    assert.equal(maintPhase1.json.maintenance_issues.length, 1);

    const mgrPhase1 = await dispatch(disabledApp, "GET", `/api/v1/management/organizations/${ids.orgA}/maintenance-issues`, {
      token: "mgr",
      headers: { "X-Maintenance-Contract": "phase1" },
    });
    assert.equal(mgrPhase1.status, 200);
    assert.equal(mgrPhase1.json.maintenance_issues.length, 1);
  });

  it("rejects phase2 with 503 when any of the 9 Phase 4A RPCs is missing (PGRST202/42883) without affecting legacy", async () => {
    const app = createApp(
      baseConfig,
      createDeps({
        rpcHandler: async (name, params) => {
          if (name === "get_managed_maintenance_issue_attachment_for_read") {
            return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
          }
          const probe = readinessProbeOk(name, params);
          if (probe) return probe;
          return { data: [], error: null };
        },
        operationalOverrides: {
          listMaintenanceIssues: async () => ({ maintenance_issues: [makeLegacyRow(ids.issue1)] }),
        },
      }),
    );

    const phase2Res = await dispatch(app, "GET", "/api/v1/maintenance/issues", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(phase2Res.status, 503);
    assert.equal(phase2Res.json.error.code, "service_unavailable");

    const legacyRes = await dispatch(app, "GET", "/api/v1/maintenance/issues", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase1" },
    });
    assert.equal(legacyRes.status, 200);
  });

  it("validates phase2 query parameters, rejects malformed/incomplete cursors, and performs ZERO Storage signing calls on paginated lists", async () => {
    let storageCalls = 0;
    const seenRpcCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
    const app = createApp(
      baseConfig,
      createDeps({
        signUrlHandler: async () => {
          storageCalls += 1;
          return { data: { signedUrl: "https://signed.example.test/x" }, error: null };
        },
        signUrlsHandler: async () => {
          storageCalls += 1;
          return { data: [], error: null };
        },
        rpcHandler: async (name, params) => {
          const probe = readinessProbeOk(name, params);
          if (probe) return probe;
          seenRpcCalls.push({ name, params });
          if (name === "list_maintenance_issues_page_v2") {
            return {
              data: {
                maintenance_issues: [makeSummaryRow(ids.issue1)],
                page_size: Number(params.requested_page_size ?? 25),
                has_more: true,
                next_cursor: { created_at: "2026-12-14T10:00:00.000Z", id: ids.issue1 },
                total_count: params.include_counts === false ? null : 1,
                status_counts: params.include_counts === false ? null : defaultStatusCountsV2,
                date_counts: params.include_counts === false ? null : defaultDateCounts,
              },
              error: null,
            };
          }
          if (name === "list_supervisor_maintenance_issues_page") {
            return {
              data: {
                maintenance_issues: [makeSummaryRow(ids.issue1)],
                page_size: Number(params.requested_page_size ?? 25),
                has_more: true,
                next_cursor: { created_at: "2026-12-14T10:00:00.000Z", id: ids.issue1 },
                total_count: params.include_counts === false ? null : 1,
                status_counts: params.include_counts === false ? null : defaultStatusCounts,
              },
              error: null,
            };
          }
          if (name === "list_managed_maintenance_issues_page_v2") {
            const { assigned_to, ...managedSummary } = makeSummaryRow(ids.issue1);
            void assigned_to;
            return {
              data: {
                maintenance_issues: [managedSummary],
                page_size: Number(params.requested_page_size ?? 25),
                has_more: false,
                next_cursor: null,
                total_count: 1,
                status_counts: defaultStatusCountsV2,
              },
              error: null,
            };
          }
          return { data: [], error: null };
        },
      }),
    );

    // Invalid query validations
    const badPageSize = await dispatch(app, "GET", "/api/v1/maintenance/issues?page_size=101", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(badPageSize.status, 400);

    const incompleteCursor = await dispatch(app, "GET", `/api/v1/supervisor/branches/${ids.branchA}/maintenance-issues?cursor_id=${ids.issue1}`, {
      token: "sup",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(incompleteCursor.status, 400);

    const reversedDates = await dispatch(app, "GET", `/api/v1/management/organizations/${ids.orgA}/maintenance-issues?date_from=2026-12-15&date_to=2026-12-01`, {
      token: "mgr",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(reversedDates.status, 400);

    // Valid paginated requests across all 3 roles
    const maintRes = await dispatch(app, "GET", "/api/v1/maintenance/issues?page_size=25&include_counts=true&search=chiller", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(maintRes.status, 200);
    assert.equal(maintRes.headers.get("cache-control"), "private, no-store");
    assert.equal(maintRes.json.has_more, true);
    assert.equal(maintRes.json.next_cursor.id, ids.issue1);
    assert.equal("updates" in maintRes.json.maintenance_issues[0], false);
    assert.equal("before_photo" in maintRes.json.maintenance_issues[0], false);

    const supRes = await dispatch(app, "GET", `/api/v1/supervisor/branches/${ids.branchA}/maintenance-issues?cursor_created_at=2026-12-14T10:00:00.000Z&cursor_id=${ids.issue1}&include_counts=false`, {
      token: "sup",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(supRes.status, 200);
    assert.equal(supRes.json.total_count, null);
    assert.equal(supRes.json.status_counts, null);

    const mgrRes = await dispatch(app, "GET", `/api/v1/management/organizations/${ids.orgA}/maintenance-issues?branch_id=${ids.branchA}&status=new`, {
      token: "mgr",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(mgrRes.status, 200);
    assert.equal("assigned_to" in mgrRes.json.maintenance_issues[0], false);

    // Zero Storage signing calls occurred during paginated list requests!
    assert.equal(storageCalls, 0);

    // Verify Maintenance identity supplied ONLY actor_user_id (never both)
    const maintRpc = seenRpcCalls.find((c) => c.name === "list_maintenance_issues_page_v2");
    assert.equal(maintRpc?.params.actor_user_id, ids.maintUser);
    assert.equal(maintRpc?.params.access_user_id, null);
  });

  it("supports endpoint-scoped issue detail (including historical issues) and on-demand photo read-url renewal", async () => {
    let batchSignCalls = 0;
    let singleSignCalls = 0;
    const app = createApp(
      baseConfig,
      createDeps({
        signUrlsHandler: async (paths, expiresIn) => {
          batchSignCalls += 1;
          return {
            data: paths.map((path) => ({
              error: null,
              path,
              signedUrl: `https://signed.example.test/${encodeURIComponent(path)}?ttl=${expiresIn}`,
            })),
            error: null,
          };
        },
        signUrlHandler: async (path, expiresIn) => {
          singleSignCalls += 1;
          return {
            data: { signedUrl: `https://signed.example.test/${encodeURIComponent(path)}?renew=${singleSignCalls}&ttl=${expiresIn}` },
            error: null,
          };
        },
        rpcHandler: async (name, params) => {
          const probe = readinessProbeOk(name, params);
          if (probe) return probe;
          if (name === "get_maintenance_issue_detail" || name === "get_supervisor_maintenance_issue_detail" || name === "get_managed_maintenance_issue_detail") {
            const base = {
              ...makeDetailRpcRow(ids.issueHistorical),
              updates: [
                {
                  id: ids.update1,
                  status: "in_progress",
                  note: "Parts ordered",
                  updated_by: ids.maintUser,
                  updated_by_access_user_id: null,
                  updated_by_name: "Maint Tech",
                  update_kind: "status_update",
                  old_planned_repair_date: null,
                  new_planned_repair_date: null,
                  change_reason: null,
                  created_at: "2026-12-14T11:00:00.000Z",
                },
              ],
              attachments: [
                {
                  id: ids.att1,
                  maintenance_issue_id: ids.issueHistorical,
                  attachment_type: "issue",
                  storage_path: `${ids.orgA}/issues/${ids.issueHistorical}/before.jpg`,
                  original_filename: "before.jpg",
                  mime_type: "image/jpeg",
                  size_bytes: 12345,
                  attachment_position: 1,
                  created_at: "2026-12-14T10:00:00.000Z",
                },
              ],
            };
            if (name === "get_managed_maintenance_issue_detail") {
              const { assigned_to, ...managed } = base;
              void assigned_to;
              return { data: managed, error: null };
            }
            return { data: base, error: null };
          }
          if (name === "get_maintenance_issue_attachment_for_read" || name === "get_supervisor_maintenance_issue_attachment_for_read" || name === "get_managed_maintenance_issue_attachment_for_read") {
            if (params.target_attachment_id === ids.att2) {
              return { data: [], error: null };
            }
            return {
              data: [
                {
                  id: ids.att1,
                  maintenance_issue_id: ids.issueHistorical,
                  attachment_type: "issue",
                  storage_bucket: "maintenance-issue-photos",
                  storage_path: `${ids.orgA}/issues/${ids.issueHistorical}/before.jpg`,
                  original_filename: "before.jpg",
                  mime_type: "image/jpeg",
                  size_bytes: 12345,
                },
              ],
              error: null,
            };
          }
          return { data: [], error: null };
        },
      }),
    );

    const detailRes = await dispatch(app, "GET", `/api/v1/management/organizations/${ids.orgA}/maintenance-issues/${ids.issueHistorical}`, {
      token: "mgr",
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.maintenance_issue.id, ids.issueHistorical);
    assert.equal(detailRes.json.maintenance_issue.updates.length, 1);
    assert.equal(detailRes.json.maintenance_issue.before_photos[0].id, ids.att1);
    assert.equal("storage_path" in detailRes.json.maintenance_issue.before_photos[0], false);
    assert.equal(batchSignCalls, 1);

    // On-demand read-url + renewal
    const read1 = await dispatch(app, "GET", `/api/v1/supervisor/branches/${ids.branchA}/maintenance-issues/${ids.issueHistorical}/photos/${ids.att1}/read-url`, {
      token: "sup",
    });
    assert.equal(read1.status, 200);
    assert.equal(read1.headers.get("cache-control"), "private, no-store");
    assert.equal(read1.headers.get("x-content-type-options"), "nosniff");
    assert.equal(read1.json.expires_in, 300);
    assert.match(read1.json.signed_url, /renew=1/);

    const read2 = await dispatch(app, "GET", `/api/v1/maintenance/issues/${ids.issueHistorical}/photos/${ids.att1}/read-url`, {
      token: "maint",
    });
    assert.equal(read2.status, 200);
    assert.match(read2.json.signed_url, /renew=2/);

    // Missing attachment returns 404
    const missingAtt = await dispatch(app, "GET", `/api/v1/maintenance/issues/${ids.issueHistorical}/photos/${ids.att2}/read-url`, {
      token: "maint",
    });
    assert.equal(missingAtt.status, 404);
  });

  it("enforces strict role, organization, branch, PIN-session, and bucket isolation", async () => {
    const app = createApp(
      baseConfig,
      createDeps({
        rpcHandler: async (name, params) => {
          const probe = readinessProbeOk(name, params);
          if (probe) return probe;
          if (name === "get_maintenance_issue_attachment_for_read" && params.target_issue_id === ids.issueOtherOrg) {
            return { data: null, error: { code: "42501", message: "denied" } };
          }
          if (name === "get_supervisor_maintenance_issue_attachment_for_read" && params.target_attachment_id === ids.att2) {
            return {
              data: [
                {
                  id: ids.att2,
                  maintenance_issue_id: ids.issue1,
                  attachment_type: "issue",
                  storage_bucket: "unexpected-bucket",
                  storage_path: "evil/path.jpg",
                  original_filename: "evil.jpg",
                  mime_type: "image/jpeg",
                  size_bytes: 100,
                },
              ],
              error: null,
            };
          }
          if (name === "list_maintenance_issues_page_v2") {
            assert.equal(params.actor_user_id, null);
            assert.equal(params.access_user_id, ids.accessUser);
            return {
              data: {
                maintenance_issues: [],
                page_size: 25,
                has_more: false,
                next_cursor: null,
                total_count: 0,
                status_counts: { ...defaultStatusCountsV2, new: 0, open: 0, urgent_high: 0, all: 0 },
                date_counts: { ...defaultDateCounts, all: 0, today: 0, yesterday: 0 },
              },
              error: null,
            };
          }
          return { data: null, error: { code: "42501", message: "denied" } };
        },
        operationalOverrides: {
          createSupervisorMaintenanceIssueAttachmentReadUrl: async (input) => {
            if (input.attachmentId === ids.att1) throw new OperationalAttachmentNotFoundError();
            if (input.branchId === ids.branchB) throw new OperationalAccessError();
            return createOperationalAdmin("https://example.supabase.co", "service-role-key", {
              rpc: async () => ({
                data: [{
                  id: ids.att2,
                  maintenance_issue_id: ids.issue1,
                  attachment_type: "issue",
                  storage_bucket: "unexpected-bucket",
                  storage_path: "evil/path.jpg",
                  original_filename: "evil.jpg",
                  mime_type: "image/jpeg",
                  size_bytes: 100,
                }],
                error: null,
              }),
              storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: null }) }) },
            } as never).createSupervisorMaintenanceIssueAttachmentReadUrl!(input);
          },
        },
      }),
    );

    // Multi-role / cross-role isolation: supervisor & manager rejected on Maintenance endpoint
    const supAsMaint = await dispatch(app, "GET", "/api/v1/maintenance/issues", {
      token: "sup",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(supAsMaint.status, 403);

    const mgrAsSup = await dispatch(app, "GET", `/api/v1/supervisor/branches/${ids.branchA}/maintenance-issues`, {
      token: "mgr",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(mgrAsSup.status, 403);

    // Cross-org Manager denied
    const mgrOtherOrg = await dispatch(app, "GET", `/api/v1/management/organizations/${ids.orgB}/maintenance-issues/${ids.issue1}`, {
      token: "mgr",
    });
    assert.equal(mgrOtherOrg.status, 403);

    // PIN session supplies access_user_id only and rejects mismatched organization_id query
    const pinMismatch = await dispatch(app, "GET", `/api/v1/maintenance/issues?organization_id=${ids.orgB}`, {
      cookie: "maintenance_access=pin-grant-org-a",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(pinMismatch.status, 403);

    const pinValid = await dispatch(app, "GET", "/api/v1/maintenance/issues", {
      cookie: "maintenance_access=pin-grant-org-a",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(pinValid.status, 200);

    // Unexpected bucket rejected with 503 (never signed)
    const badBucket = await dispatch(app, "GET", `/api/v1/supervisor/branches/${ids.branchA}/maintenance-issues/${ids.issue1}/photos/${ids.att2}/read-url`, {
      token: "sup",
    });
    assert.equal(badBucket.status, 503);

    // Mutation route rejects X-Maintenance-Contract: phase2
    const patchPhase2 = await dispatch(app, "PATCH", `/api/v1/maintenance/issues/${ids.issue1}`, {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
      body: { status: "in_progress", expected_revision: 1 },
    });
    assert.equal(patchPhase2.status, 400);
  });

  it("benchmarks isolated simulated Phase 4B paginated list + detail vs legacy full list + signing", async () => {
    const sizes = [
      { issues: 244, attachments: 648 },
      { issues: 1000, attachments: 2500 },
      { issues: 5000, attachments: 12500 },
      { issues: 10000, attachments: 25000 },
    ];

    for (const fixture of sizes) {
      let rpcCount = 0;
      let signCalls = 0;
      const summaryPage = Array.from({ length: 25 }, (_, i) =>
        makeSummaryRow(`44444444-4444-4444-8444-${String(i + 1).padStart(12, "0")}`),
      );
      const app = createApp(
        baseConfig,
        createDeps({
          rpcHandler: async (name, params) => {
            const probe = readinessProbeOk(name, params);
            if (probe) return probe;
            rpcCount += 1;
            if (name === "list_maintenance_issues_page_v2") {
              return {
                data: {
                  maintenance_issues: summaryPage,
                  page_size: 25,
                  has_more: true,
                  next_cursor: { created_at: "2026-12-14T10:00:00.000Z", id: summaryPage[24].id },
                  total_count: params.include_counts === false ? null : fixture.issues,
                  status_counts: params.include_counts === false ? null : { ...defaultStatusCountsV2, all: fixture.issues, open: fixture.issues, new: fixture.issues },
                  date_counts: params.include_counts === false ? null : { ...defaultDateCounts, all: fixture.issues, today: fixture.issues },
                },
                error: null,
              };
            }
            if (name === "get_maintenance_issue_detail") {
              return {
                data: {
                  ...makeDetailRpcRow(ids.issue1),
                  attachments: [
                    {
                      id: ids.att1,
                      maintenance_issue_id: ids.issue1,
                      attachment_type: "issue",
                      storage_path: `${ids.orgA}/issues/${ids.issue1}/1.jpg`,
                      original_filename: "1.jpg",
                      mime_type: "image/jpeg",
                      size_bytes: 1000,
                      attachment_position: 1,
                      created_at: "2026-12-14T10:00:00.000Z",
                    },
                  ],
                },
                error: null,
              };
            }
            return { data: [], error: null };
          },
          signUrlsHandler: async (paths) => {
            signCalls += 1;
            return {
              data: paths.map((p) => ({ error: null, path: p, signedUrl: `https://signed.example.test/${encodeURIComponent(p)}` })),
              error: null,
            };
          },
        }),
      );

      // Warm readiness cache
      await dispatch(app, "GET", "/api/v1/maintenance/issues?page_size=25", {
        token: "maint",
        headers: { "X-Maintenance-Contract": "phase2" },
      });
      rpcCount = 0;
      signCalls = 0;

      const t0 = performance.now();
      const pageRes = await dispatch(app, "GET", "/api/v1/maintenance/issues?page_size=25&include_counts=true", {
        token: "maint",
        headers: { "X-Maintenance-Contract": "phase2" },
      });
      const listMs = Math.round((performance.now() - t0) * 100) / 100;
      assert.equal(pageRes.status, 200);
      assert.equal(rpcCount, 1);
      assert.equal(signCalls, 0);

      const pageNoCounts = await dispatch(app, "GET", "/api/v1/maintenance/issues?page_size=25&include_counts=false", {
        token: "maint",
        headers: { "X-Maintenance-Contract": "phase2" },
      });
      assert.equal(pageNoCounts.status, 200);

      const tDetail = performance.now();
      const detailRes = await dispatch(app, "GET", `/api/v1/maintenance/issues/${ids.issue1}`, { token: "maint" });
      const detailMs = Math.round((performance.now() - tDetail) * 100) / 100;
      assert.equal(detailRes.status, 200);
      assert.equal(signCalls, 1);

      const payloadBytes = Buffer.byteLength(JSON.stringify(pageRes.json), "utf8");
      console.info(
        `PHASE4B_BENCHMARK issues=${fixture.issues} attachments=${fixture.attachments} listMs=${listMs} detailMs=${detailMs} payloadBytes=${payloadBytes} listRpcCount=1 listSignCalls=0 detailSignCalls=1`,
      );
    }
  });

  it("deduplicates concurrent readiness probes, bounds failure retries, fails closed on unexpected 42501, and benchmarks cold vs warm readiness", async () => {
    let probeCalls = 0;
    const app = createApp(
      baseConfig,
      createDeps({
        rpcHandler: async (name, params) => {
          const probe = readinessProbeOk(name, params);
          if (probe) {
            probeCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, 10));
            return probe;
          }
          if (name === "list_maintenance_issues_page_v2") {
            return {
              data: {
                maintenance_issues: [],
                page_size: 25,
                has_more: false,
                next_cursor: null,
                total_count: 0,
                status_counts: { ...defaultStatusCountsV2, new: 0, open: 0, urgent_high: 0, all: 0 },
                date_counts: { ...defaultDateCounts, all: 0, today: 0, yesterday: 0 },
              },
              error: null,
            };
          }
          return { data: [], error: null };
        },
      }),
    );

    const tCold = performance.now();
    const concurrentResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        dispatch(app, "GET", "/api/v1/maintenance/issues", {
          token: "maint",
          headers: { "X-Maintenance-Contract": "phase2" },
        }),
      ),
    );
    const coldMs = Math.round((performance.now() - tCold) * 100) / 100;
    assert.equal(concurrentResults.every((r) => r.status === 200), true);
    // Single-flight deduplication: 10 simultaneous requests triggered only 9 probes (1 readiness run), NOT 90!
    assert.equal(probeCalls, 9);

    const tWarm = performance.now();
    const warmRes = await dispatch(app, "GET", "/api/v1/maintenance/issues", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    const warmMs = Math.round((performance.now() - tWarm) * 100) / 100;
    assert.equal(warmRes.status, 200);
    assert.equal(probeCalls, 9);
    console.info(`PHASE4B1_READINESS_TIMING coldMs=${coldMs} warmMs=${warmMs} concurrentProbeCalls=${probeCalls}`);

    // Failure cooldown + fail-closed on unexpected 42501
    let failingProbeCalls = 0;
    const failingApp = createApp(
      baseConfig,
      createDeps({
        rpcHandler: async (name, params) => {
          const probe = readinessProbeOk(name, params);
          if (probe) {
            failingProbeCalls += 1;
            if (name === "list_maintenance_issues_page") {
              return { data: null, error: { code: "42501", message: "unexpected permission error" } };
            }
            return probe;
          }
          return { data: [], error: null };
        },
      }),
    );
    const fail1 = await dispatch(failingApp, "GET", "/api/v1/maintenance/issues", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    const fail2 = await dispatch(failingApp, "GET", "/api/v1/maintenance/issues", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(fail1.status, 503);
    assert.equal(fail2.status, 503);
    // Bounded failure cooldown prevented re-probing on the second immediate request
    assert.equal(failingProbeCalls, 9);
  });

  it("preserves microsecond cursor precision without lossy Date conversion and rejects invalid UUIDs, dates, unknown keys, and contract headers", async () => {
    const micro1 = "2026-12-14T10:00:00.123456+00:00";
    const micro2 = "2026-12-14T10:00:00.123457+00:00";
    const seenCursors: Array<string | null> = [];
    const app = createApp(
      baseConfig,
      createDeps({
        rpcHandler: async (name, params) => {
          const probe = readinessProbeOk(name, params);
          if (probe) return probe;
          if (name === "list_maintenance_issues_page_v2" || name === "list_supervisor_maintenance_issues_page" || name === "list_managed_maintenance_issues_page_v2") {
            seenCursors.push((params.cursor_created_at as string | null) ?? null);
            const isManaged = name === "list_managed_maintenance_issues_page_v2";
            const isMaintV2 = name === "list_maintenance_issues_page_v2";
            return {
              data: {
                maintenance_issues: params.cursor_created_at ? [] : [
                  makeSummaryRow(ids.issue1, { created_at: micro1 }),
                ].map((row) => {
                  if (isManaged) {
                    const { assigned_to, ...managed } = row;
                    void assigned_to;
                    return managed;
                  }
                  return row;
                }),
                page_size: 25,
                has_more: !params.cursor_created_at,
                next_cursor: params.cursor_created_at ? null : { created_at: micro1, id: ids.issue1 },
                total_count: 1,
                status_counts: name === "list_supervisor_maintenance_issues_page" ? defaultStatusCounts : defaultStatusCountsV2,
                ...(isMaintV2 ? { date_counts: defaultDateCounts } : {}),
              },
              error: null,
            };
          }
          return { data: [], error: null };
        },
      }),
    );

    // Page 1 returns microsecond timestamp verbatim
    const p1 = await dispatch(app, "GET", "/api/v1/maintenance/issues", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.json.next_cursor.created_at, micro1);

    // Page 2 passes microsecond timestamp verbatim to RPC without truncation
    const p2 = await dispatch(app, "GET", `/api/v1/maintenance/issues?cursor_created_at=${encodeURIComponent(micro2)}&cursor_id=${ids.issue1}`, {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.json.maintenance_issues.length, 0);
    assert.equal(p2.json.has_more, false);
    assert.equal(seenCursors[1], micro2);

    // Invalid UUIDs, invalid dates/timezone offsets, unknown query keys, invalid contract header
    const badUuid = await dispatch(app, "GET", "/api/v1/maintenance/issues?cursor_created_at=2026-12-14T10:00:00Z&cursor_id=not-a-uuid", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(badUuid.status, 400);

    const noOffsetTz = await dispatch(app, "GET", `/api/v1/maintenance/issues?cursor_created_at=2026-12-14T10:00:00&cursor_id=${ids.issue1}`, {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(noOffsetTz.status, 400);

    const badDate = await dispatch(app, "GET", `/api/v1/management/organizations/${ids.orgA}/maintenance-issues?date_from=2026-13-45`, {
      token: "mgr",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(badDate.status, 400);

    const unknownQuery = await dispatch(app, "GET", `/api/v1/supervisor/branches/${ids.branchA}/maintenance-issues?extra=1`, {
      token: "sup",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(unknownQuery.status, 400);

    const badContract = await dispatch(app, "GET", "/api/v1/maintenance/issues", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase99" },
    });
    assert.equal(badContract.status, 400);
  });

  it("preserves attachment metadata with url=null when detail Storage signing fails and supports office issues for Maintenance/Manager", async () => {
    const app = createApp(
      baseConfig,
      createDeps({
        signUrlsHandler: async () => {
          throw new Error("Storage signing timeout");
        },
        rpcHandler: async (name, params) => {
          const probe = readinessProbeOk(name, params);
          if (probe) return probe;
          if (name === "get_maintenance_issue_detail") {
            return {
              data: {
                ...makeDetailRpcRow(ids.issue1),
                branch_id: null,
                branch_name: "Office",
                location_scope: "office",
                attachments: [
                  {
                    id: ids.att1,
                    maintenance_issue_id: ids.issue1,
                    attachment_type: "issue",
                    storage_path: `${ids.orgA}/issues/${ids.issue1}/office.jpg`,
                    original_filename: "office.jpg",
                    mime_type: "image/jpeg",
                    size_bytes: 2048,
                    attachment_position: 1,
                    created_at: "2026-12-14T10:00:00.000Z",
                  },
                ],
              },
              error: null,
            };
          }
          return { data: [], error: null };
        },
      }),
    );

    const detail = await dispatch(app, "GET", `/api/v1/maintenance/issues/${ids.issue1}`, { token: "maint" });
    assert.equal(detail.status, 200);
    assert.equal(detail.headers.get("cache-control"), "private, no-store");
    assert.equal(detail.json.maintenance_issue.location_scope, "office");
    assert.equal(detail.json.maintenance_issue.before_photos.length, 1);
    assert.equal(detail.json.maintenance_issue.before_photos[0].id, ids.att1);
    assert.equal(detail.json.maintenance_issue.before_photos[0].url, null);
    assert.equal("storage_path" in detail.json.maintenance_issue.before_photos[0], false);
  });

  it("Phase 4D v2 RPCs support location_scope=office/branch, reject branch_id+office, return urgent_high and date_counts, and keep supervisor branch-only", async () => {
    const rpcCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
    const app = createApp(
      baseConfig,
      createDeps({
        rpcHandler: async (name, params) => {
          const probe = readinessProbeOk(name, params);
          if (probe) return probe;
          rpcCalls.push({ name, params });
          if (name === "list_maintenance_issues_page_v2") {
            return {
              data: {
                maintenance_issues: [
                  makeSummaryRow(ids.issue1, {
                    branch_id: null,
                    branch_name: "Office",
                    location_scope: "office",
                    priority: "urgent",
                  }),
                ],
                page_size: 25,
                has_more: false,
                next_cursor: null,
                total_count: params.include_counts === false ? null : 12,
                status_counts: params.include_counts === false ? null : { ...defaultStatusCountsV2, urgent_high: 4, all: 12 },
                date_counts: params.include_counts === false ? null : {
                  reference_date: "2026-12-15",
                  yesterday_date: "2026-12-14",
                  all: 12,
                  today: 3,
                  yesterday: 2,
                },
              },
              error: null,
            };
          }
          if (name === "list_managed_maintenance_issues_page_v2") {
            const { assigned_to, ...managed } = makeSummaryRow(ids.issue1, {
              branch_id: null,
              branch_name: "Office",
              location_scope: "office",
              priority: "high",
            });
            void assigned_to;
            return {
              data: {
                maintenance_issues: [managed],
                page_size: 25,
                has_more: false,
                next_cursor: null,
                total_count: params.include_counts === false ? null : 9,
                status_counts: params.include_counts === false ? null : { ...defaultStatusCountsV2, urgent_high: 3, all: 9 },
              },
              error: null,
            };
          }
          if (name === "list_supervisor_maintenance_issues_page") {
            return {
              data: {
                maintenance_issues: [makeSummaryRow(ids.issue1)],
                page_size: 25,
                has_more: false,
                next_cursor: null,
                total_count: 1,
                status_counts: defaultStatusCounts,
              },
              error: null,
            };
          }
          return { data: [], error: null };
        },
      }),
    );

    // Reject conflicting branch_id + location_scope=office on Maintenance and Manager
    const conflictMaint = await dispatch(app, "GET", `/api/v1/maintenance/issues?branch_id=${ids.branchA}&location_scope=office`, {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(conflictMaint.status, 400);

    const conflictMgr = await dispatch(app, "GET", `/api/v1/management/organizations/${ids.orgA}/maintenance-issues?branch_id=${ids.branchA}&location_scope=office`, {
      token: "mgr",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(conflictMgr.status, 400);

    // Supervisor rejects location_scope
    const supLocationScope = await dispatch(app, "GET", `/api/v1/supervisor/branches/${ids.branchA}/maintenance-issues?location_scope=office`, {
      token: "sup",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(supLocationScope.status, 400);

    // Maintenance location_scope=office returns urgent_high + date_counts
    const maintOffice = await dispatch(app, "GET", "/api/v1/maintenance/issues?location_scope=office", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(maintOffice.status, 200);
    assert.equal(maintOffice.json.status_counts.urgent_high, 4);
    assert.equal(maintOffice.json.date_counts.reference_date, "2026-12-15");
    assert.equal(maintOffice.json.date_counts.today, 3);
    assert.equal(rpcCalls.at(-1)?.name, "list_maintenance_issues_page_v2");
    assert.equal(rpcCalls.at(-1)?.params.location_scope_filter, "office");

    // Maintenance include_counts=false returns null counts
    const maintNoCounts = await dispatch(app, "GET", "/api/v1/maintenance/issues?include_counts=false", {
      token: "maint",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(maintNoCounts.status, 200);
    assert.equal(maintNoCounts.json.total_count, null);
    assert.equal(maintNoCounts.json.status_counts, null);
    assert.equal(maintNoCounts.json.date_counts, null);

    // Manager location_scope=office returns urgent_high without date_counts
    const mgrOffice = await dispatch(app, "GET", `/api/v1/management/organizations/${ids.orgA}/maintenance-issues?location_scope=office`, {
      token: "mgr",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(mgrOffice.status, 200);
    assert.equal(mgrOffice.json.status_counts.urgent_high, 3);
    assert.equal("date_counts" in mgrOffice.json, false);
    assert.equal(rpcCalls.at(-1)?.name, "list_managed_maintenance_issues_page_v2");
    assert.equal(rpcCalls.at(-1)?.params.location_scope_filter, "office");

    // Supervisor succeeds without urgent_high or date_counts
    const supOk = await dispatch(app, "GET", `/api/v1/supervisor/branches/${ids.branchA}/maintenance-issues`, {
      token: "sup",
      headers: { "X-Maintenance-Contract": "phase2" },
    });
    assert.equal(supOk.status, 200);
    assert.equal("urgent_high" in supOk.json.status_counts, false);
    assert.equal("date_counts" in supOk.json, false);
  });
});
