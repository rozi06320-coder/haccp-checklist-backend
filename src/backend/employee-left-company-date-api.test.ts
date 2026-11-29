import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createApp, type BackendDependencies } from "./app.ts";
import { loadBackendConfig, type BackendConfig } from "./config.ts";
import { OperationalAccessError, OperationalConflictError, OperationalInputError, createOperationalAdmin } from "./operational.ts";

const ids = {
  orgA: "11111111-1111-4111-8111-111111111111",
  orgB: "11111111-1111-4111-8111-111111111112",
  branchA: "22222222-2222-4222-8222-222222222221",
  branchB: "22222222-2222-4222-8222-222222222222",
  supervisor: "33333333-3333-4333-8333-333333333331",
  manager: "33333333-3333-4333-8333-333333333332",
  staff1: "44444444-4444-4444-8444-444444444441",
  assignment1: "55555555-5555-4555-8555-555555555551",
  team1: "66666666-6666-4666-8666-666666666661",
};

const config: BackendConfig = {
  port: 3001,
  supabaseUrl: "https://example.supabase.co",
  supabaseAnonKey: "anon-key-placeholder",
  supabaseServiceRoleKey: "service-role-key-placeholder",
  corsOrigins: ["http://localhost:3000"],
  nodeEnv: "test",
  enableTestRoutes: false,
  dailyAuditGrantSecret: "test-daily-audit-grant-secret-placeholder-32-bytes",
  branchDayOffEnabled: false,
  customColdStorageScheduleEnabled: false,
  employeeLeftCompanyDateEnabled: true,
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

async function dispatch(app: ReturnType<typeof createApp>, method: string, path: string, token: string, body?: unknown) {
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
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

function createDeps(overrides: Partial<BackendDependencies["operationalAdmin"]> = {}): BackendDependencies {
  return {
    authVerifier: {
      async verify(token) {
        if (token === "sup") return { userId: ids.supervisor, email: "sup@example.test" };
        if (token === "mgr") return { userId: ids.manager, email: "mgr@example.test" };
        return null;
      },
    },
    async checkReadiness() {
      return true;
    },
    createUserContext() {
      return {
        async getUserContext(userId) {
          if (userId === ids.manager) {
            return {
              id: userId,
              full_name: "Manager",
              must_change_password: false,
              disabled: false,
              branches: [],
              managed_organizations: [{ id: ids.orgA, name: "Org A", code: "ORG-A", active: true }],
              maintenance_organizations: [],
              purchasing_organizations: [],
              training_organizations: [],
              internal_admin: false,
            };
          }
          return {
            id: userId,
            full_name: "Supervisor",
            must_change_password: false,
            disabled: false,
            branches: [{ id: ids.branchA, organization_id: ids.orgA, name: "Branch A", code: "BR-A", city: "Riyadh", timezone: "Asia/Riyadh", role: "branch_manager", active: true }],
            managed_organizations: [],
            maintenance_organizations: [],
            purchasing_organizations: [],
            training_organizations: [],
            internal_admin: false,
          };
        },
      };
    },
    store: {
      async getManagementOverview() { throw new Error("unused"); },
      async listBranches() { return []; },
      async listAuditLogs() { return []; },
    } as unknown as BackendDependencies["store"],
    managementAdmin: {} as BackendDependencies["managementAdmin"],
    operationalAdmin: {
      async isEmployeeLeftCompanyDateDatabaseReady() {
        return true;
      },
      async leaveStaff(input) {
        return {
          staff_id: input.staffId,
          assignment_id: input.expectedAssignmentId,
          employment_status: "inactive",
          left_company_date: input.leftCompanyDate ?? "2026-11-29",
        };
      },
      async removeStaff(input) {
        return {
          staff_id: input.staffId,
          assignment_id: input.expectedAssignmentId,
          employment_status: "inactive",
          reason_code: input.reasonCode,
          left_company_date: input.reasonCode === "left_company" ? (input.leftCompanyDate ?? "2026-11-29") : null,
        };
      },
      ...overrides,
    } as unknown as BackendDependencies["operationalAdmin"],
  };
}

describe("Employee Left Company Date Phase 2 Backend API", () => {
  it("defaults EMPLOYEE_LEFT_COMPANY_DATE_ENABLED=false, rejects explicit dates when disabled/unready, and strips manager left_company_date", async () => {
    const defaultCfg = loadBackendConfig({
      NODE_ENV: "test",
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: "anon-key-placeholder",
      DAILY_AUDIT_GRANT_SECRET: "test-daily-audit-grant-secret-placeholder-32-bytes",
    });
    assert.equal(defaultCfg.employeeLeftCompanyDateEnabled, false);

    const disabledApp = createApp({ ...config, employeeLeftCompanyDateEnabled: false }, createDeps({
      async listManagedPeopleDirectory() {
        return {
          people: [{ person_type: "staff", person_id: ids.staff1, staff_id: ids.staff1, employment_status: "inactive", status: "left_company" }],
          people_total: 1,
          people_limit: 1000,
          people_truncated: false,
          operational_teams: [],
          health_cards: [],
          monthly_evaluations: [],
        };
      },
    }));
    const rejectedLeave = await dispatch(disabledApp, "POST", `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/leave-company`, "sup", {
      expected_assignment_id: ids.assignment1,
      left_company_date: "2026-11-20",
    });
    assert.equal(rejectedLeave.status, 503);

    const rejectedRemove = await dispatch(disabledApp, "POST", `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/remove`, "sup", {
      expected_assignment_id: ids.assignment1,
      reason_code: "left_company",
      left_company_date: "2026-11-20",
    });
    assert.equal(rejectedRemove.status, 503);

    const legacyOk = await dispatch(disabledApp, "POST", `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/leave-company`, "sup", {
      expected_assignment_id: ids.assignment1,
    });
    assert.equal(legacyOk.status, 200);

    const unreadyApp = createApp(config, createDeps({
      async isEmployeeLeftCompanyDateDatabaseReady() { return false; },
    }));
    const failClosed = await dispatch(unreadyApp, "POST", `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/leave-company`, "sup", {
      expected_assignment_id: ids.assignment1,
      left_company_date: "2026-11-20",
    });
    assert.equal(failClosed.status, 503);
  });

  it("supports explicit and omitted left_company_date on leave-company and remove(left_company)", async () => {
    const app = createApp(config, createDeps());
    const leaveRes = await dispatch(
      app,
      "POST",
      `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/leave-company`,
      "sup",
      { expected_assignment_id: ids.assignment1, left_company_date: "2026-11-20" },
    );
    assert.equal(leaveRes.status, 200);
    assert.equal(leaveRes.json.left_company_date, "2026-11-20");

    const legacyLeaveRes = await dispatch(
      app,
      "POST",
      `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/leave-company`,
      "sup",
      { expected_assignment_id: ids.assignment1 },
    );
    assert.equal(legacyLeaveRes.status, 200);
    assert.equal(legacyLeaveRes.json.left_company_date, "2026-11-29");

    const removeLeftRes = await dispatch(
      app,
      "POST",
      `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/remove`,
      "sup",
      { expected_assignment_id: ids.assignment1, reason_code: "left_company", left_company_date: "2026-11-15" },
    );
    assert.equal(removeLeftRes.status, 200);
    assert.equal(removeLeftRes.json.left_company_date, "2026-11-15");
  });

  it("rejects malformed dates, non-left_company leaving dates, conflict, and Manager/cross-branch writes", async () => {
    const app = createApp(config, createDeps({
      async leaveStaff() { throw new OperationalInputError(); },
    }));
    const badDate = await dispatch(
      app,
      "POST",
      `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/leave-company`,
      "sup",
      { expected_assignment_id: ids.assignment1, left_company_date: "2026-02-30" },
    );
    assert.equal(badDate.status, 400);

    const futureMapped = await dispatch(
      app,
      "POST",
      `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/leave-company`,
      "sup",
      { expected_assignment_id: ids.assignment1, left_company_date: "2099-01-01" },
    );
    assert.equal(futureMapped.status, 400);

    const wrongReasonDate = await dispatch(
      app,
      "POST",
      `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/remove`,
      "sup",
      { expected_assignment_id: ids.assignment1, reason_code: "duplicate", left_company_date: "2026-11-20" },
    );
    assert.equal(wrongReasonDate.status, 400);

    const appConflict = createApp(config, createDeps({
      async leaveStaff() { throw new OperationalConflictError(); },
    }));
    const staleRes = await dispatch(
      appConflict,
      "POST",
      `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/leave-company`,
      "sup",
      { expected_assignment_id: ids.assignment1, left_company_date: "2026-11-20" },
    );
    assert.equal(staleRes.status, 409);

    const appDenied = createApp(config, createDeps({
      async leaveStaff() { throw new OperationalAccessError(); },
    }));
    const mgrDenied = await dispatch(
      appDenied,
      "POST",
      `/api/v1/supervisor/branches/${ids.branchA}/operational-staff/${ids.staff1}/leave-company`,
      "mgr",
      { expected_assignment_id: ids.assignment1, left_company_date: "2026-11-20" },
    );
    assert.equal(mgrDenied.status, 403);
  });

  it("routes v2 RPCs with explicit date, legacy RPCs when omitted, and Manager directory nullable left_company_date", async () => {
    const rpcCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const name = url.split("/rest/v1/rpc/")[1]?.split("?")[0] ?? "";
      const params = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      rpcCalls.push({ name, params });
      if (name.startsWith("apply_due_")) return Response.json([]);
      if (name === "leave_operational_staff_company_v2") {
        return Response.json([{ staff_id: ids.staff1, assignment_id: ids.assignment1, employment_status: "inactive", left_company_date: "2026-11-20" }]);
      }
      if (name === "leave_operational_staff_company") {
        return Response.json([{ staff_id: ids.staff1, assignment_id: ids.assignment1, employment_status: "inactive" }]);
      }
      if (name === "list_managed_people_directory_v2") {
        return Response.json({
          people: [{
            person_type: "staff",
            person_id: ids.staff1,
            person_code: "EMP-1",
            phone_number: null,
            email: null,
            iqama_number: null,
            iqama_expiry_date: null,
            joined_at: "2026-01-01T00:00:00Z",
            new_until: "2026-02-01T00:00:00Z",
            is_new: false,
            display_name: "Left Worker",
            country_code: "SA",
            display_name_ar: null,
            branches: [{ id: ids.branchA, name: "Branch A", name_ar: null, code: "BR-A" }],
            status: "left_company",
            staff_id: ids.staff1,
            employment_status: "inactive",
            left_company_date: null,
            company_name: null,
            supervisor_name: "Sup",
            supervisor_name_ar: null,
            assignment_id: null,
            operational_team_id: null,
            operational_team_name: null,
            operational_roles: null,
            duty_status: null,
            supervisor_training_status: null,
          }],
          people_total: 1,
          people_limit: 1000,
          people_truncated: false,
          operational_teams: [],
          health_cards: [],
          monthly_evaluations: [],
        });
      }
      return Response.json({ message: `unexpected ${name}` }, { status: 404 });
    }) as typeof fetch;

    try {
      const admin = createOperationalAdmin("https://example.supabase.co", "service-role-key");
      const resV2 = await admin.leaveStaff!({
        actorUserId: ids.supervisor,
        branchId: ids.branchA,
        staffId: ids.staff1,
        expectedAssignmentId: ids.assignment1,
        leftCompanyDate: "2026-11-20",
      });
      assert.deepEqual(resV2, {
        staff_id: ids.staff1,
        assignment_id: ids.assignment1,
        employment_status: "inactive",
        left_company_date: "2026-11-20",
      });

      const resLegacy = await admin.leaveStaff!({
        actorUserId: ids.supervisor,
        branchId: ids.branchA,
        staffId: ids.staff1,
        expectedAssignmentId: ids.assignment1,
        leftCompanyDate: null,
      });
      assert.deepEqual(resLegacy, {
        staff_id: ids.staff1,
        assignment_id: ids.assignment1,
        employment_status: "inactive",
      });
      assert.ok(rpcCalls.some((c) => c.name === "leave_operational_staff_company_v2" && c.params.effective_leaving_date === "2026-11-20"));
      assert.ok(rpcCalls.some((c) => c.name === "leave_operational_staff_company"));

      const dirStripped = await admin.listManagedPeopleDirectory!({
        actorUserId: ids.manager,
        organizationId: ids.orgA,
        month: "2026-11",
      }) as { people: Array<Record<string, unknown>> };
      assert.equal("left_company_date" in dirStripped.people[0], false);

      const dir = await admin.listManagedPeopleDirectory!({
        actorUserId: ids.manager,
        organizationId: ids.orgA,
        month: "2026-11",
        includeLeftCompanyDate: true,
      }) as { people: Array<{ left_company_date: string | null }> };
      assert.equal(dir.people[0].left_company_date, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
