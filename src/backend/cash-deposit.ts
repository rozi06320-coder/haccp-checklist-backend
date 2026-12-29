import { createHmac, createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { z } from "zod";
import { inspectEvidenceImage, EvidenceInputError, MAX_EVIDENCE_BYTES } from "./evidence";

export const CASH_DEPOSIT_BUCKET = "cash-deposit-evidence";
export const CASH_DEPOSIT_SIGNED_URL_SECONDS = 60;
const authOptions = { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false } as const;
const uuid = z.uuid();
const date = z.iso.date();
const decimal = z.string().regex(/^-?(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/);
const count = z.string().regex(/^(?:0|[1-9]\d*)$/);
const mime = z.enum(["image/jpeg", "image/png", "image/webp"]);
const sourceDate = z.object({ business_date: date, source_state: z.enum(["missing", "draft_or_missing", "invalid_authority", "non_sar", "submitted"]), already_deposited: z.boolean(), actual_cash_sar: decimal.nullable(), case_id: uuid.nullable(), report_id: uuid.nullable(), version_number: count.nullable() }).strict();
export const cashDepositPreviewSchema = z.object({ organization_id: uuid, branch_id: uuid, sales_date_from: date, sales_date_to: date, current_business_date: date, source_dates: z.array(sourceDate).max(31), required_cash_sar: decimal, blocked_dates: count, preview_token: z.string().regex(/^[0-9a-f]{32}$/) }).strict();
const submitted = z.object({ batch_id: uuid, amount_sar: decimal, actual_deposit_date: date, idempotent_replay: z.literal(false) }).strict();
const replayed = z.object({ batch_id: uuid, amount_sar: decimal, submitted_at: z.iso.datetime({ offset: true }), idempotent_replay: z.literal(true) }).strict();
export const cashDepositSubmissionSchema = z.discriminatedUnion("idempotent_replay", [submitted, replayed]);
const historyItem = z.object({ batch_id: uuid, branch_id: uuid, sales_date_from: date, sales_date_to: date, actual_deposit_date: date, submitted_at: z.iso.datetime({ offset: true }), deposited_sar: decimal, current_actual_cash_sar: decimal.nullable(), source_snapshot_sar: decimal, discrepancy_sar: decimal.nullable(), outstanding_sar: decimal, excess_sar: decimal, evidence_id: uuid.nullable() }).strict();
export const cashDepositHistorySchema = z.object({ total_count: count, items: z.array(historyItem).max(100) }).strict();
export const cashDepositMonthlySchema = z.object({ month: date, required_sar: decimal, deposited_sar: decimal, outstanding_sar: decimal, excess_sar: decimal, discrepancy_sar: decimal, submitted_sales_dates: count, transaction_date_deposited_sar: decimal, transaction_count: count }).strict();
const dateRangeObligationItem = z.object({
  case_id: uuid,
  branch_id: uuid,
  branch_name: z.string(),
  branch_active: z.boolean(),
  business_date: date,
  actual_cash_sar: decimal.nullable(),
  deposited_sar: decimal,
  outstanding_sar: decimal,
  excess_sar: decimal,
  discrepancy_sar: decimal,
  deposit_status: z.enum(["unpaid", "zero_cash", "deposited", "under_deposited", "over_deposited", "source_unavailable"]),
  batch_id: uuid.nullable(),
  actual_deposit_date: date.nullable(),
  submitted_at: z.iso.datetime({ offset: true }).nullable(),
}).strict();
export const cashDepositDateRangeReportSchema = z.object({
  date_from: date,
  date_to: date,
  required_sar: decimal,
  deposited_sar: decimal,
  outstanding_sar: decimal,
  excess_sar: decimal,
  discrepancy_sar: decimal,
  submitted_sales_dates: count,
  unpaid_sales_dates: count,
  discrepancy_sales_dates: count,
  transaction_date_deposited_sar: decimal,
  transaction_count: count,
  total_count: count,
  items: z.array(dateRangeObligationItem).max(500),
}).strict();
const evidenceSchema = z.object({ bucket_id: z.literal(CASH_DEPOSIT_BUCKET), storage_path: z.string().regex(/^[0-9a-f-]+\/[0-9a-f-]+\/cash-deposits\/[0-9a-f-]+\/[0-9a-f-]+\.(?:jpg|png|webp)$/), mime_type: mime, size_bytes: count, original_filename: z.string().min(1).max(180) }).strict();

export class CashDepositAccessError extends Error {}
export class CashDepositInputError extends Error {}
export class CashDepositConflictError extends Error {}
export class CashDepositUnavailableError extends Error {}
class MissingEvidenceObjectError extends Error {}
function validated<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new CashDepositUnavailableError();
  return result.data;
}

type RpcError = { code?: string; message?: string } | null;
type RpcClient = { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: RpcError }> };
type StorageBucket = {
  upload: (path: string, bytes: Buffer, options: { contentType: string; upsert: false }) => PromiseLike<{ error: { statusCode?: string; message?: string } | null }>;
  remove: (paths: string[]) => PromiseLike<{ error: unknown }>;
  info: (path: string) => PromiseLike<{ data: unknown; error: unknown }>;
  createSignedUrl: (path: string, seconds: number) => PromiseLike<{ data: { signedUrl?: string } | null; error: unknown }>;
};

// Quote JSON number tokens before JSON.parse so SAR values never pass through IEEE-754.
export function parseLosslessRpcJson(raw: string): unknown {
  let result = "", inString = false, escaped = false;
  for (let i = 0; i < raw.length;) {
    const char = raw[i]!;
    if (inString) {
      result += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      i++;
    } else if (char === '"') {
      inString = true; result += char; i++;
    } else if ((char === "-" || /\d/.test(char)) && /[\s[:,]/.test(raw[i - 1] ?? " ")) {
      const token = raw.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (!token) throw new CashDepositUnavailableError();
      result += JSON.stringify(token[0]); i += token[0].length;
    } else { result += char; i++; }
  }
  return JSON.parse(result) as unknown;
}

function mapRpcError(error: RpcError): Error {
  if (error?.code === "42501") return new CashDepositAccessError();
  if (error?.code === "PT409" || error?.code === "23505") return new CashDepositConflictError();
  if (error?.code === "22023") {
    if (error.message === "cash deposit evidence object missing or metadata mismatch") return new MissingEvidenceObjectError();
    return new CashDepositInputError();
  }
  return new CashDepositUnavailableError();
}
function deterministicUuid(secret: string, label: string): string {
  const bytes = createHmac("sha256", secret).update(label).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function safeFilename(value: string): string {
  const clean = value.trim().replace(/[\\/\u0000-\u001f\u007f]/gu, "_").slice(0, 180);
  if (!clean) throw new CashDepositInputError();
  return clean;
}
export type CashDepositService = ReturnType<typeof createCashDepositServiceFromClients>;
export function createCashDepositService(url: string, secretKey: string): CashDepositService {
  const baseFetch = globalThis.fetch;
  const rpcFetch: typeof fetch = async (input, init) => {
    const response = await baseFetch(input, init);
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!target.includes("/rest/v1/rpc/") || !response.headers.get("content-type")?.includes("json")) return response;
    const raw = await response.text();
    try {
      const parsed = parseLosslessRpcJson(raw);
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(JSON.stringify(parsed), { status: response.status, statusText: response.statusText, headers });
    } catch { throw new CashDepositUnavailableError(); }
  };
  const rpcClient = createClient(url, secretKey, { auth: authOptions, global: { fetch: rpcFetch } });
  const storageClient = createClient(url, secretKey, { auth: authOptions });
  return createCashDepositServiceFromClients(rpcClient as unknown as RpcClient, storageClient.storage.from(CASH_DEPOSIT_BUCKET) as unknown as StorageBucket, secretKey);
}
export function createCashDepositServiceFromClients(client: RpcClient, storage: StorageBucket, secret: string) {
  async function rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      const result = await client.rpc(name, args);
      if (result.error) throw mapRpcError(result.error);
      return result.data;
    } catch (error) {
      if (error instanceof CashDepositAccessError || error instanceof CashDepositInputError || error instanceof CashDepositConflictError || error instanceof MissingEvidenceObjectError) throw error;
      throw new CashDepositUnavailableError();
    }
  }
  async function cleanup(path: string) {
    try {
      const result = await storage.remove([path]);
      if (result.error) console.warn("Cash deposit orphan cleanup failed");
    } catch { console.warn("Cash deposit orphan cleanup failed"); }
  }
  return {
    async preview(input: { actorUserId: string; branchId: string; from: string; to: string }) {
      const result = validated(cashDepositPreviewSchema, await rpc("preview_branch_cash_deposit", { actor_user_id: input.actorUserId, target_branch_id: input.branchId, sales_date_from: input.from, sales_date_to: input.to }));
      if (result.branch_id !== input.branchId || result.sales_date_from !== input.from || result.sales_date_to !== input.to) throw new CashDepositUnavailableError();
      return result;
    },
    async submit(input: { actorUserId: string; branchId: string; from: string; to: string; actualDepositDate: string; previewToken: string; idempotencyKey: string; bytes: Buffer; declaredMime: string; originalFilename: string }) {
      let inspected: ReturnType<typeof inspectEvidenceImage>;
      try { inspected = inspectEvidenceImage(input.bytes, input.declaredMime); } catch (error) { if (error instanceof EvidenceInputError) throw new CashDepositInputError(); throw error; }
      try {
        const decoded = sharp(input.bytes, { limitInputPixels: 50_000_000, failOn: "error" });
        const metadata = await decoded.metadata();
        if (metadata.format !== inspected.extension.replace("jpg", "jpeg") || !metadata.width || !metadata.height) throw new CashDepositInputError();
        await decoded.stats();
      } catch { throw new CashDepositInputError(); }
      const filename = safeFilename(input.originalFilename);
      const preview = await this.preview({ actorUserId: input.actorUserId, branchId: input.branchId, from: input.from, to: input.to });
      const batchId = deterministicUuid(secret, `batch:${input.actorUserId}:${input.branchId}:${input.idempotencyKey}`);
      const checksum = createHash("sha256").update(input.bytes).digest("hex");
      const evidenceId = deterministicUuid(secret, `evidence:${input.actorUserId}:${input.branchId}:${input.idempotencyKey}:${checksum}`);
      const path = `${preview.organization_id}/${input.branchId}/cash-deposits/${batchId}/${evidenceId}.${inspected.extension}`;
      const metadata = { id: evidenceId, storage_path: path, mime_type: inspected.mime, size_bytes: input.bytes.length, original_filename: filename };
      const args = { actor_user_id: input.actorUserId, target_branch_id: input.branchId, sales_date_from: input.from, sales_date_to: input.to, actual_deposit_date: input.actualDepositDate, batch_id: batchId, idempotency_key: input.idempotencyKey, preview_token: input.previewToken, evidence_metadata: metadata };
      // The first call authorizes and checks source freshness before any Storage write.
      try { return validated(cashDepositSubmissionSchema, await rpc("submit_branch_cash_deposit", args)); }
      catch (error) { if (!(error instanceof MissingEvidenceObjectError)) throw error; }
      // Existing object means a concurrent request or orphan. Never overwrite it.
      try {
        const existing = await storage.info(path);
        if (!existing.error && existing.data) throw new CashDepositConflictError();
        if (existing.error) {
          const storageError = existing.error as { status?: number; statusCode?: string; code?: string };
          const code = String(storageError.statusCode ?? storageError.code ?? storageError.status);
          if (code !== "404" && code !== "not_found") throw new CashDepositUnavailableError();
        }
      }
      catch (error) { if (error instanceof CashDepositConflictError) throw error; throw new CashDepositUnavailableError(); }
      let uploaded: Awaited<ReturnType<StorageBucket["upload"]>>;
      try { uploaded = await storage.upload(path, input.bytes, { contentType: inspected.mime, upsert: false }); }
      catch { throw new CashDepositUnavailableError(); }
      if (uploaded.error) {
        const code = String(uploaded.error.statusCode ?? "");
        if (code === "409" || code === "409 Conflict") throw new CashDepositConflictError();
        throw new CashDepositUnavailableError();
      }
      let submittedResult: unknown;
      try { submittedResult = await rpc("submit_branch_cash_deposit", args); }
      catch (error) {
        if (error instanceof CashDepositUnavailableError) throw error; // Transport may have committed.
        await cleanup(path);
        throw error;
      }
      return validated(cashDepositSubmissionSchema, submittedResult);
    },
    async supervisorHistory(input: { actorUserId: string; branchId: string; from: string; to: string; limit: number; offset: number }) {
      return validated(cashDepositHistorySchema, await rpc("list_branch_cash_deposits", { actor_user_id: input.actorUserId, target_branch_id: input.branchId, date_from: input.from, date_to: input.to, page_limit: input.limit, page_offset: input.offset }));
    },
    async managerHistory(input: { actorUserId: string; organizationId: string; branchId: string | null; from: string; to: string; limit: number; offset: number }) {
      return validated(cashDepositHistorySchema, await rpc("list_managed_cash_deposits", { actor_user_id: input.actorUserId, target_organization_id: input.organizationId, branch_filter: input.branchId, date_from: input.from, date_to: input.to, page_limit: input.limit, page_offset: input.offset }));
    },
    async supervisorMonthly(input: { actorUserId: string; branchId: string; month: string }) {
      return validated(cashDepositMonthlySchema, await rpc("get_branch_cash_deposit_monthly_summary", { actor_user_id: input.actorUserId, target_branch_id: input.branchId, target_month: input.month }));
    },
    async managerMonthly(input: { actorUserId: string; organizationId: string; branchId: string | null; month: string }) {
      return validated(cashDepositMonthlySchema, await rpc("get_managed_cash_deposit_monthly_summary", { actor_user_id: input.actorUserId, target_organization_id: input.organizationId, target_month: input.month, branch_filter: input.branchId }));
    },
    async managerDateRangeReport(input: { actorUserId: string; organizationId: string; branchId: string | null; from: string; to: string; status: "all" | "unpaid" | "deposited" | "discrepancy"; limit: number; offset: number }) {
      return validated(cashDepositDateRangeReportSchema, await rpc("get_managed_cash_deposit_date_range_report", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        date_from: input.from,
        date_to: input.to,
        branch_filter: input.branchId,
        status_filter: input.status,
        page_limit: input.limit,
        page_offset: input.offset,
      }));
    },
    async signedEvidence(actorUserId: string, batchId: string, scope?: { branchId?: string; organizationId?: string }) {
      const evidence = validated(evidenceSchema, await rpc("get_cash_deposit_evidence", { actor_user_id: actorUserId, target_batch_id: batchId }));
      const parts = evidence.storage_path.split("/");
      if ((scope?.organizationId && parts[0] !== scope.organizationId) || (scope?.branchId && parts[1] !== scope.branchId)) throw new CashDepositAccessError();
      const signed = await storage.createSignedUrl(evidence.storage_path, CASH_DEPOSIT_SIGNED_URL_SECONDS);
      if (signed.error || !signed.data?.signedUrl) throw new CashDepositUnavailableError();
      return { signed_url: validated(z.url(), signed.data.signedUrl), expires_in_seconds: CASH_DEPOSIT_SIGNED_URL_SECONDS, mime_type: evidence.mime_type, size_bytes: evidence.size_bytes };
    },
  };
}
export { MAX_EVIDENCE_BYTES as MAX_CASH_DEPOSIT_PHOTO_BYTES };
