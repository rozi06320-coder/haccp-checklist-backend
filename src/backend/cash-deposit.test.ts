import assert from "node:assert/strict";
import { describe, it } from "node:test";
import sharp from "sharp";
import {
  CashDepositAccessError, CashDepositConflictError, CashDepositInputError,
  CashDepositUnavailableError, createCashDepositServiceFromClients, parseLosslessRpcJson,
} from "./cash-deposit";

const actor = "10000000-0000-4000-8000-000000000001";
const org = "20000000-0000-4000-8000-000000000001";
const branch = "30000000-0000-4000-8000-000000000001";
const batch = "40000000-0000-4000-8000-000000000001";
const key = "50000000-0000-4000-8000-000000000001";
const token = "a".repeat(32);
const preview = { organization_id: org, branch_id: branch, sales_date_from: "2026-12-01", sales_date_to: "2026-12-02", current_business_date: "2026-12-03", source_dates: [
  { business_date: "2026-12-01", source_state: "submitted", already_deposited: false, actual_cash_sar: "90071992547409.91", case_id: batch, report_id: batch, version_number: "1" },
  { business_date: "2026-12-02", source_state: "submitted", already_deposited: false, actual_cash_sar: "0.09", case_id: batch, report_id: batch, version_number: "2" },
], required_cash_sar: "90071992547410.00", blocked_dates: "0", preview_token: token };
const month = { month: "2026-12-01", required_sar: "90071992547410.00", deposited_sar: "0", outstanding_sar: "90071992547410.00", excess_sar: "0", discrepancy_sar: "0", submitted_sales_dates: "2", transaction_date_deposited_sar: "0", transaction_count: "0" };
const input = { actorUserId: actor, branchId: branch, from: "2026-12-01", to: "2026-12-02", actualDepositDate: "2026-12-03", previewToken: token, idempotencyKey: key, originalFilename: "deposit.png", declaredMime: "image/png" };

function fixture() {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const uploads: string[] = [];
  const removals: string[] = [];
  let submitCount = 0;
  let previewData = preview;
  let failure: "none" | "stale" | "timeout" | "access" | "malformed" | "replay" | "late_stale" | "upload_unavailable" | "upload_duplicate" = "none";
  const client = { async rpc(name: string, args: Record<string, unknown>) {
    calls.push({ name, args });
    if (name === "preview_branch_cash_deposit") return { data: previewData, error: null };
    if (name === "submit_branch_cash_deposit") {
      submitCount++;
      if (failure === "stale") return { data: null, error: { code: "PT409", message: "cash deposit preview changed" } };
      if (failure === "late_stale" && submitCount === 2) return { data: null, error: { code: "PT409", message: "cash deposit preview changed" } };
      if (failure === "access") return { data: null, error: { code: "42501" } };
      if (failure === "timeout" && submitCount === 2) throw new Error("network timeout");
      if (failure === "replay") return { data: { batch_id: batch, amount_sar: "90071992547410.00", submitted_at: "2026-12-03T08:00:00+00:00", idempotent_replay: true }, error: null };
      if (failure === "malformed" && submitCount === 2) return { data: { unexpected: true }, error: null };
      if (submitCount === 1) return { data: null, error: { code: "22023", message: "cash deposit evidence object missing or metadata mismatch" } };
      return { data: { batch_id: batch, amount_sar: "90071992547410.00", actual_deposit_date: input.actualDepositDate, idempotent_replay: false }, error: null };
    }
    if (name === "list_branch_cash_deposits" || name === "list_managed_cash_deposits") return { data: { total_count: "0", items: [] }, error: null };
    if (name === "get_branch_cash_deposit_monthly_summary" || name === "get_managed_cash_deposit_monthly_summary") return { data: month, error: null };
    if (name === "get_cash_deposit_evidence") return { data: { bucket_id: "cash-deposit-evidence", storage_path: `${org}/${branch}/cash-deposits/${batch}/${batch}.png`, mime_type: "image/png", size_bytes: "100", original_filename: "deposit.png" }, error: null };
    throw new Error("unexpected RPC");
  } };
  const storage = {
    async info() { return { data: null, error: { status: 400, statusCode: "404" } }; },
    async upload(path: string, _bytes: Buffer, options: { contentType: string; upsert: false }) { uploads.push(path); assert.deepEqual(options, { contentType: "image/png", upsert: false }); return { error: failure === "upload_unavailable" ? { statusCode: "503" } : failure === "upload_duplicate" ? { statusCode: "409" } : null }; },
    async remove(paths: string[]) { removals.push(...paths); return { error: null }; },
    async createSignedUrl() { return { data: { signedUrl: "https://example.invalid/signed" }, error: null }; },
  };
  return { service: createCashDepositServiceFromClients(client, storage, "secret"), calls, uploads, removals, setFailure(value: typeof failure) { failure = value; }, setPreview(value: typeof preview) { previewData = value; } };
}

describe("Cash Deposit RPC integration", () => {
  it("quotes every JSON numeric token before parsing exact SAR", () => {
    assert.deepEqual(parseLosslessRpcJson('{"amount":90071992547410.00,"count":2,"nested":[0.09,-1]}'), { amount: "90071992547410.00", count: "2", nested: ["0.09", "-1"] });
  });
  it("maps all seven RPC names and keeps exact decimal strings", async () => {
    const f = fixture();
    assert.equal((await f.service.preview(input)).required_cash_sar, "90071992547410.00");
    assert.equal((await f.service.supervisorHistory({ ...input, limit: 50, offset: 0 })).total_count, "0");
    assert.equal((await f.service.managerHistory({ actorUserId: actor, organizationId: org, branchId: null, from: input.from, to: input.to, limit: 50, offset: 0 })).total_count, "0");
    assert.equal((await f.service.supervisorMonthly({ actorUserId: actor, branchId: branch, month: "2026-12-01" })).outstanding_sar, month.outstanding_sar);
    assert.equal((await f.service.managerMonthly({ actorUserId: actor, organizationId: org, branchId: null, month: "2026-12-01" })).transaction_count, "0");
    assert.equal((await f.service.signedEvidence(actor, batch)).expires_in_seconds, 60);
    assert.deepEqual(f.calls.map(call => call.name), ["preview_branch_cash_deposit", "list_branch_cash_deposits", "list_managed_cash_deposits", "get_branch_cash_deposit_monthly_summary", "get_managed_cash_deposit_monthly_summary", "get_cash_deposit_evidence"]);
  });
  it("accepts a single sales date and rejects a response for a different branch", async () => {
    const single = fixture();
    single.setPreview({ ...preview, sales_date_to: "2026-12-01", source_dates: [preview.source_dates[0]!], required_cash_sar: "90071992547409.91" });
    assert.equal((await single.service.preview({ actorUserId: actor, branchId: branch, from: "2026-12-01", to: "2026-12-01" })).source_dates.length, 1);
    single.setPreview({ ...preview, branch_id: "30000000-0000-4000-8000-000000000002" });
    await assert.rejects(single.service.preview(input), CashDepositUnavailableError);
  });
  it("authorizes and checks freshness before Storage upload, then submits", async () => {
    const f = fixture(), bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    const result = await f.service.submit({ ...input, bytes });
    assert.equal(result.amount_sar, "90071992547410.00");
    assert.deepEqual(f.calls.map(call => call.name), ["preview_branch_cash_deposit", "submit_branch_cash_deposit", "submit_branch_cash_deposit"]);
    assert.equal(f.uploads.length, 1);
    assert.equal(f.removals.length, 0);
    assert.equal(f.calls[1]?.args.batch_id, f.calls[2]?.args.batch_id);
  });
  it("never uploads on stale preview, denied access, or invalid decoded image", async () => {
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    for (const [failure, expected] of [["stale", CashDepositConflictError], ["access", CashDepositAccessError]] as const) {
      const f = fixture(); f.setFailure(failure);
      await assert.rejects(f.service.submit({ ...input, bytes }), expected);
      assert.equal(f.uploads.length, 0);
    }
    const f = fixture();
    await assert.rejects(f.service.submit({ ...input, bytes: Buffer.from("not an image") }), CashDepositInputError);
    assert.equal(f.calls.length, 0);
  });
  it("preserves uploaded evidence after an ambiguous RPC timeout", async () => {
    const f = fixture(); f.setFailure("timeout");
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    await assert.rejects(f.service.submit({ ...input, bytes }), CashDepositUnavailableError);
    assert.equal(f.uploads.length, 1);
    assert.equal(f.removals.length, 0);
  });
  it("preserves evidence after a successful RPC with a malformed response and skips upload on idempotent replay", async () => {
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    const malformed = fixture(); malformed.setFailure("malformed");
    await assert.rejects(malformed.service.submit({ ...input, bytes }), CashDepositUnavailableError);
    assert.equal(malformed.uploads.length, 1);
    assert.equal(malformed.removals.length, 0);
    const replay = fixture(); replay.setFailure("replay");
    assert.equal((await replay.service.submit({ ...input, bytes })).idempotent_replay, true);
    assert.equal(replay.uploads.length, 0);
  });
  it("maps upload failures and compensates only definite post-upload rejection", async () => {
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    const unavailable = fixture(); unavailable.setFailure("upload_unavailable");
    await assert.rejects(unavailable.service.submit({ ...input, bytes }), CashDepositUnavailableError);
    assert.equal(unavailable.removals.length, 0);
    const duplicate = fixture(); duplicate.setFailure("upload_duplicate");
    await assert.rejects(duplicate.service.submit({ ...input, bytes }), CashDepositConflictError);
    const stale = fixture(); stale.setFailure("late_stale");
    await assert.rejects(stale.service.submit({ ...input, bytes }), CashDepositConflictError);
    assert.deepEqual(stale.removals, stale.uploads);
  });
  it("does not sign evidence outside the route's branch or organization", async () => {
    const f = fixture();
    await assert.rejects(f.service.signedEvidence(actor, batch, { branchId: "30000000-0000-4000-8000-000000000002" }), CashDepositAccessError);
    await assert.rejects(f.service.signedEvidence(actor, batch, { organizationId: "20000000-0000-4000-8000-000000000002" }), CashDepositAccessError);
    assert.equal((await f.service.signedEvidence(actor, batch, { branchId: branch })).expires_in_seconds, 60);
  });
});
