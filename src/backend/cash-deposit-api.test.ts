import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import sharp from "sharp";
import { createApp } from "./app";
import { loadBackendConfig } from "./config";
import type { BackendDependencies } from "./dependencies";
import type { CashDepositService } from "./cash-deposit";
import { encodeUploadFilename } from "../lib/internal-api/upload-filename";

const actor = "10000000-0000-4000-8000-000000000001";
const manager = "10000000-0000-4000-8000-000000000002";
const org = "20000000-0000-4000-8000-000000000001";
const otherOrg = "20000000-0000-4000-8000-000000000002";
const branch = "30000000-0000-4000-8000-000000000001";
const otherBranch = "30000000-0000-4000-8000-000000000002";
const batch = "40000000-0000-4000-8000-000000000001";
const token = "a".repeat(32);
const range = "from_date=2026-12-01&to_date=2026-12-02";

async function withApi(enabled: boolean, run: (base: string, calls: string[]) => Promise<void>) {
  const calls: string[] = [];
  const service = {
    async preview() { calls.push("preview"); return { preview_token: token, required_cash_sar: "1.01" }; },
    async submit() { calls.push("submit"); return { batch_id: batch, amount_sar: "1.01", actual_deposit_date: "2026-12-03", idempotent_replay: false }; },
    async supervisorHistory() { calls.push("supervisorHistory"); return { total_count: "0", items: [] }; },
    async managerHistory() { calls.push("managerHistory"); return { total_count: "0", items: [] }; },
    async supervisorMonthly() { calls.push("supervisorMonthly"); return { month: "2026-12-01" }; },
    async managerMonthly() { calls.push("managerMonthly"); return { month: "2026-12-01" }; },
    async signedEvidence() { calls.push("signedEvidence"); return { signed_url: "https://example.invalid/signed", expires_in_seconds: 60 }; },
  } as unknown as CashDepositService;
  const config = loadBackendConfig({ NODE_ENV: "test", SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_PUBLISHABLE_KEY: "placeholder", DAILY_AUDIT_GRANT_SECRET: "test-daily-audit-grant-secret-placeholder-32-bytes", CASH_DEPOSIT_ENABLED: enabled ? "true" : "false" });
  const deps = {
    checkReadiness: async () => true,
    authVerifier: { async verify(token: string) { return token === "supervisor" ? { userId: actor, email: "supervisor@example.invalid" } : token === "manager" ? { userId: manager, email: "manager@example.invalid" } : null; } },
    createUserContext: () => ({
      async getUserContext(userId: string) { return { id: userId, full_name: "Test", disabled: false, must_change_password: false, branches: userId === actor ? [{ id: branch, name: "Branch", code: "B", role: "branch_manager" }] : [], managed_organizations: userId === manager ? [{ id: org, name: "Org", role: "organization_manager" }] : [] }; },
      async hasOrganizationManagerAccess(userId: string, target: string) { return userId === manager && target === org; },
    }),
    cashDepositService: service,
  } as unknown as BackendDependencies;
  const server = createServer(createApp(config, deps));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls); }
  finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

it("Cash Deposit routes gate disabled mode and enforce supervisor/manager scopes", async () => {
  await withApi(false, async (base, calls) => {
    const response = await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits/preview?${range}`, { headers: { authorization: "Bearer supervisor" } });
    assert.equal(response.status, 503);
    const disabledUpload = await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits`, {
      method: "POST", headers: { authorization: "Bearer supervisor", "content-type": "image/png" }, body: Buffer.from("disabled"),
    });
    assert.equal(disabledUpload.status, 503);
    assert.deepEqual(calls, []);
  });
  await withApi(true, async (base, calls) => {
    const sup = { authorization: "Bearer supervisor" }, mgr = { authorization: "Bearer manager" };
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits/preview?${range}`, { headers: sup })).status, 200);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits?${range}`, { headers: sup })).status, 200);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits/monthly-summary?month=2026-12-01`, { headers: sup })).status, 200);
    assert.equal((await fetch(`${base}/api/v1/management/organizations/${org}/cash-deposits?${range}`, { headers: mgr })).status, 200);
    assert.equal((await fetch(`${base}/api/v1/management/organizations/${org}/cash-deposits/monthly-summary?month=2026-12-01`, { headers: mgr })).status, 200);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits/${batch}/evidence`, { headers: sup })).status, 200);
    assert.equal((await fetch(`${base}/api/v1/management/organizations/${org}/cash-deposits/${batch}/evidence`, { headers: mgr })).status, 200);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${otherBranch}/cash-deposits/preview?${range}`, { headers: sup })).status, 403);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits/preview?${range}`, { headers: mgr })).status, 403);
    assert.equal((await fetch(`${base}/api/v1/management/organizations/${otherOrg}/cash-deposits?${range}`, { headers: mgr })).status, 403);
    assert.equal((await fetch(`${base}/api/v1/management/organizations/${org}/cash-deposits?${range}`, { headers: sup })).status, 403);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits/preview?${range}&unexpected=1`, { headers: sup })).status, 400);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits/${batch}/evidence?extra=1`, { headers: sup })).status, 400);
    const bytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: "red" } }).png().toBuffer();
    const uploadHeaders = { ...sup, "content-type": "image/png", "x-sales-date-from": "2026-12-01", "x-sales-date-to": "2026-12-02", "x-actual-deposit-date": "2026-12-03", "x-preview-token": token, "idempotency-key": "50000000-0000-4000-8000-000000000001", "x-upload-filename": encodeUploadFilename("photo.png") };
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits`, { method: "POST", headers: uploadHeaders, body: Buffer.alloc(0) })).status, 413);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits`, { method: "POST", headers: { ...uploadHeaders, "content-type": "image/gif" }, body: bytes })).status, 400);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits`, { method: "POST", headers: uploadHeaders, body: Buffer.alloc(5 * 1024 * 1024 + 1) })).status, 413);
    assert.equal((await fetch(`${base}/api/v1/supervisor/branches/${branch}/cash-deposits`, { method: "POST", headers: uploadHeaders, body: bytes })).status, 201);
    assert.equal((await fetch(`${base}/api/v1/management/organizations/${org}/cash-deposits`, { method: "POST", headers: uploadHeaders, body: bytes })).status, 404);
    assert.equal(calls.filter(name => name === "submit").length, 1);
    assert.equal(calls.filter(name => name === "signedEvidence").length, 2);
  });
});
