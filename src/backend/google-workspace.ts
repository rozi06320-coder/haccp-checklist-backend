import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import {
  BRANCH_GOOGLE_SCOPES,
  BranchGoogleMailError,
  buildRawRfc2822Email,
  decryptRefreshToken,
  encryptRefreshToken,
  extractGmailAttachments,
  extractGmailBodyText,
  type BranchGoogleOAuthConfig,
  type BranchGoogleStatus,
  type BranchMailDetail,
  type BranchMailListResponse,
  type BranchMailSummary,
  type OutgoingMailAttachment,
} from "./branch-google-mail";
import { CASH_DEPOSIT_BUCKET } from "./cash-deposit";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const GOOGLE_DRIVE_API = "https://www.googleapis.com/drive/v3";
const GOOGLE_DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const GOOGLE_SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";
const GOOGLE_FOLDER_MIME = "application/vnd.google-apps.folder";
const SALES_TRACKING_BUCKET = "sales-tracking-evidence";
const REQUEST_TIMEOUT_MS = 15_000;
const STATE_TTL_MS = 10 * 60_000;
const authOptions = { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false } as const;

export type DriveFileSummary = {
  id: string;
  name: string;
  mime_type: string;
  is_folder: boolean;
  is_spreadsheet: boolean;
  web_view_link: string | null;
  modified_time: string | null;
  size: string | null;
  parent_id: string | null;
  can_edit?: boolean;
};

export type CashControlDriveLink = {
  branch_id: string;
  branch_name: string;
  organization_id: string;
  drive_folder_id: string | null;
  drive_sheet_id: string;
  drive_sheet_name: string;
  credential_scope: "branch" | "manager";
  last_synced_at: string | null;
};

export type DriveSyncSummary = {
  synced_sales: number;
  synced_deposits: number;
  uploaded_files: number;
  skipped: number;
};

export type GoogleActorScope =
  | { kind: "branch"; branchId: string }
  | { kind: "manager"; userId: string; organizationId: string };

export type GoogleWorkspaceService = {
  createConnectUrl(input: {
    scope: GoogleActorScope;
    actorUserId: string;
    returnSection: "mail" | "google_drive";
  }): Promise<{ auth_url: string }>;
  handleOAuthCallback(input: { code?: string; state?: string; error?: string }): Promise<{ redirectUrl: string }>;
  getStatus(scope: GoogleActorScope): Promise<BranchGoogleStatus>;
  disconnect(scope: GoogleActorScope): Promise<{ disconnected: true }>;
  listMessages(input: {
    scope: GoogleActorScope;
    folder: "INBOX" | "SENT";
    q?: string;
    pageToken?: string;
  }): Promise<BranchMailListResponse>;
  getMessage(input: { scope: GoogleActorScope; messageId: string }): Promise<BranchMailDetail>;
  getAttachment(input: { scope: GoogleActorScope; messageId: string; attachmentId: string }): Promise<{ data: Buffer }>;
  sendMessage(input: {
    scope: GoogleActorScope;
    to: string;
    cc?: string;
    subject: string;
    body: string;
    threadId?: string;
    inReplyTo?: string;
    attachments?: OutgoingMailAttachment[];
  }): Promise<{ id: string; thread_id: string }>;
  listDriveFiles(input: {
    scope: GoogleActorScope;
    mode: "my_drive" | "shared";
    folderId?: string | null;
    q?: string;
  }): Promise<{ files: DriveFileSummary[]; folder_id: string | null; folder_name: string | null }>;
  createDriveFolder(input: {
    scope: GoogleActorScope;
    parentId?: string | null;
    name: string;
  }): Promise<DriveFileSummary>;
  resolveDriveLink(input: {
    scope: GoogleActorScope;
    urlOrId: string;
  }): Promise<DriveFileSummary>;
  listCashControlLinks(input: { organizationId?: string; branchId?: string }): Promise<{ links: CashControlDriveLink[] }>;
  linkCashControlSheet(input: {
    actorUserId: string;
    branchId: string;
    organizationId?: string;
    sheetId: string;
    sheetName: string;
    folderId?: string | null;
    credentialScope: "branch" | "manager";
  }): Promise<CashControlDriveLink>;
  unlinkCashControlSheet(input: { branchId: string; organizationId?: string }): Promise<{ unlinked: true }>;
  syncBranchDateRange(input: {
    branchId: string;
    organizationId?: string;
    fromDate: string;
    toDate: string;
    overrideScope?: GoogleActorScope;
  }): Promise<DriveSyncSummary>;
  syncSalesTrackingReportAuto(input: { branchId: string; businessDate: string; reportId?: string | null }): Promise<void>;
  syncCashDepositBatchAuto(input: { branchId: string; batchId: string }): Promise<void>;
};

const workspaceStateSchema = z.object({
  kind: z.enum(["branch", "manager"]),
  branchId: z.uuid().optional(),
  organizationId: z.uuid(),
  actorUserId: z.uuid(),
  returnSection: z.enum(["mail", "google_drive"]).default("mail"),
  exp: z.number().int().positive(),
  nonce: z.string().min(8).max(64),
});

function signWorkspaceState(payload: z.infer<typeof workspaceStateSchema>, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", `google-workspace-state:${secret}`).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyWorkspaceState(state: string, secret: string, nowMs = Date.now()): z.infer<typeof workspaceStateSchema> {
  const dot = state.indexOf(".");
  if (dot <= 0) throw new BranchGoogleMailError(400, "invalid_state", "Invalid OAuth state.");
  const encoded = state.slice(0, dot);
  const providedSig = state.slice(dot + 1);
  const expectedSig = createHmac("sha256", `google-workspace-state:${secret}`).update(encoded).digest("base64url");
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new BranchGoogleMailError(400, "invalid_state", "Invalid OAuth state signature.");
  }
  const parsed = workspaceStateSchema.safeParse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
  if (!parsed.success || parsed.data.exp < nowMs) {
    throw new BranchGoogleMailError(400, "invalid_state", "Expired or invalid OAuth state.");
  }
  return parsed.data;
}

function escapeDriveLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function formatMonthFolder(isoDate: string): string {
  const [year, month] = isoDate.split("-");
  return `${Number(month)}-${year}`;
}

function formatVoucherRef(actualDepositDate: string, batchId: string): string {
  return `DEP-${actualDepositDate.replaceAll("-", "")}-${batchId.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
}

function toCents(value: unknown): bigint {
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.round(value * 100));
  if (typeof value === "string") {
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
    if (!match) return 0n;
    const sign = match[1] === "-" ? -1n : 1n;
    return sign * (BigInt(match[2]) * 100n + BigInt((match[3] ?? "").padEnd(2, "0").slice(0, 2)));
  }
  return 0n;
}

function centsToNumber(cents: bigint): number {
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  return Number(`${neg ? "-" : ""}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`);
}

function normalizeSheetDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  const [mo, da] = a > 12 ? [b, a] : [a, b];
  return `${m[3]}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`;
}

function extFromMime(mime: string): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "jpg";
}

function getHeader(headers: Array<{ name?: string; value?: string }> | undefined, name: string): string {
  const lower = name.toLowerCase();
  return headers?.find((item) => item.name?.toLowerCase() === lower)?.value ?? "";
}

export function createGoogleWorkspaceService(
  supabaseUrl: string,
  secretKey: string,
  config: BranchGoogleOAuthConfig,
): GoogleWorkspaceService {
  const client = createClient(supabaseUrl, secretKey, { auth: authOptions });
  const tokenCache = new Map<string, { token: string; expiresAt: number }>();

  const fetchWithTimeout = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  const scopeCacheKey = (scope: GoogleActorScope) =>
    scope.kind === "branch" ? `branch:${scope.branchId}` : `manager:${scope.userId}:${scope.organizationId}`;

  const loadConnection = async (scope: GoogleActorScope): Promise<{
    googleEmail: string;
    refreshTokenCiphertext: string;
    connectedAt: string;
    organizationId: string;
  } | null> => {
    if (scope.kind === "branch") {
      const { data } = await client
        .from("branch_google_connections")
        .select("organization_id, google_email, refresh_token_ciphertext, connected_at")
        .eq("branch_id", scope.branchId)
        .maybeSingle();
      if (!data) return null;
      return {
        organizationId: data.organization_id,
        googleEmail: data.google_email,
        refreshTokenCiphertext: data.refresh_token_ciphertext,
        connectedAt: data.connected_at,
      };
    }
    const { data } = await client
      .from("manager_google_connections")
      .select("organization_id, google_email, refresh_token_ciphertext, connected_at")
      .eq("user_id", scope.userId)
      .eq("organization_id", scope.organizationId)
      .maybeSingle();
    if (!data) return null;
    return {
      organizationId: data.organization_id,
      googleEmail: data.google_email,
      refreshTokenCiphertext: data.refresh_token_ciphertext,
      connectedAt: data.connected_at,
    };
  };

  const getAccessToken = async (scope: GoogleActorScope): Promise<{ accessToken: string; googleEmail: string }> => {
    const conn = await loadConnection(scope);
    if (!conn) {
      throw new BranchGoogleMailError(409, "not_connected", "Google account is not connected.");
    }
    const key = scopeCacheKey(scope);
    const cached = tokenCache.get(key);
    if (cached && cached.expiresAt > Date.now() + 90_000) {
      return { accessToken: cached.token, googleEmail: conn.googleEmail };
    }
    const refreshToken = decryptRefreshToken(conn.refreshTokenCiphertext, config.encryptionSecret);
    const res = await fetchWithTimeout(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }).toString(),
    });
    if (!res.ok) {
      tokenCache.delete(key);
      throw new BranchGoogleMailError(503, "oauth_failed", "Unable to refresh Google access. Please reconnect.");
    }
    const payload = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!payload.access_token) {
      throw new BranchGoogleMailError(503, "oauth_failed", "Google token refresh failed.");
    }
    tokenCache.set(key, { token: payload.access_token, expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000 });
    return { accessToken: payload.access_token, googleEmail: conn.googleEmail };
  };

  const findOrCreateDriveFolder = async (accessToken: string, parentId: string, name: string): Promise<string> => {
    const q = `'${escapeDriveLiteral(parentId)}' in parents and name = '${escapeDriveLiteral(name)}' and mimeType = '${GOOGLE_FOLDER_MIME}' and trashed = false`;
    const findRes = await fetchWithTimeout(
      `${GOOGLE_DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (findRes.ok) {
      const found = (await findRes.json()) as { files?: Array<{ id: string }> };
      if (found.files?.[0]?.id) return found.files[0].id;
    }
    const createRes = await fetchWithTimeout(`${GOOGLE_DRIVE_API}/files?fields=id&supportsAllDrives=true`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name, mimeType: GOOGLE_FOLDER_MIME, parents: [parentId] }),
    });
    if (!createRes.ok) throw new Error(`Create Drive folder failed (${createRes.status})`);
    const created = (await createRes.json()) as { id: string };
    return created.id;
  };

  const uploadPhotoIfAbsent = async (
    accessToken: string,
    parentId: string,
    filename: string,
    mimeType: string,
    bytes: Buffer,
  ): Promise<boolean> => {
    const q = `'${escapeDriveLiteral(parentId)}' in parents and name = '${escapeDriveLiteral(filename)}' and trashed = false`;
    const checkRes = await fetchWithTimeout(
      `${GOOGLE_DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (checkRes.ok) {
      const data = (await checkRes.json()) as { files?: Array<{ id: string }> };
      if ((data.files?.length ?? 0) > 0) return false;
    }
    const boundary = `haccp_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: filename, parents: [parentId] })}\r\n`
        + `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
        "utf8",
      ),
      bytes,
      Buffer.from(`\r\n--${boundary}--`, "utf8"),
    ]);
    const upRes = await fetchWithTimeout(`${GOOGLE_DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id&supportsAllDrives=true`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    });
    return upRes.ok;
  };

  const resolveLinkAndToken = async (branchId: string, overrideScope?: GoogleActorScope) => {
    const { data: link } = await client
      .from("branch_cash_control_drive_links")
      .select("branch_id, organization_id, drive_folder_id, drive_sheet_id, drive_sheet_name, credential_scope, credential_user_id")
      .eq("branch_id", branchId)
      .maybeSingle();
    if (!link) return null;

    const credScope: GoogleActorScope = overrideScope
      ?? (link.credential_scope === "manager" && link.credential_user_id
        ? { kind: "manager", userId: link.credential_user_id, organizationId: link.organization_id }
        : { kind: "branch", branchId: link.branch_id });
    const { accessToken } = await getAccessToken(credScope);
    return { link, accessToken };
  };

  const syncSingleSalesReport = async (
    accessToken: string,
    sheetId: string,
    folderId: string | null,
    reportId: string,
  ): Promise<{ synced: boolean; uploadedFiles: number }> => {
    const { data: report } = await client
      .from("sales_tracking_reports")
      .select("id, branch_id, business_date, branch_name_snapshot, supervisor_name_snapshot")
      .eq("id", reportId)
      .eq("state", "submitted")
      .maybeSingle();
    if (!report) return { synced: false, uploadedFiles: 0 };

    const [{ data: branchRow }, { data: salesRows }, { data: cashRows }, { data: periodEntries }, { data: attachments }] = await Promise.all([
      client.from("branches").select("name").eq("id", report.branch_id).maybeSingle(),
      client.from("sales_tracking_sales_rows").select("actual_cash, pos_cash, refund_total, remarks").eq("report_id", report.id),
      client.from("sales_tracking_cash_rows").select("remarks").eq("report_id", report.id),
      client.from("sales_tracking_period_entries").select("entered_by_name_snapshot").eq("report_id", report.id),
      client.from("sales_tracking_attachments").select("id, storage_path, mime_type").eq("report_id", report.id).is("deleted_at", null),
    ]);

    let actualCents = 0n, posCents = 0n, refundCents = 0n;
    const notes = new Set<string>();
    for (const r of salesRows ?? []) {
      actualCents += toCents(r.actual_cash);
      posCents += toCents(r.pos_cash);
      refundCents += toCents(r.refund_total);
      if (typeof r.remarks === "string" && r.remarks.trim()) notes.add(r.remarks.trim());
    }
    for (const r of cashRows ?? []) {
      if (typeof r.remarks === "string" && r.remarks.trim()) notes.add(r.remarks.trim());
    }
    const actors = Array.from(new Set((periodEntries ?? []).map((e) => String(e.entered_by_name_snapshot ?? "").trim()).filter(Boolean)));
    const rowValues: Array<string | number> = [
      report.business_date,
      branchRow?.name ?? report.branch_name_snapshot,
      centsToNumber(actualCents),
      actors.length ? actors.join(" / ") : (report.supervisor_name_snapshot ?? ""),
      centsToNumber(posCents),
      centsToNumber(refundCents),
      "",
      Array.from(notes).join(" | "),
    ];

    const datesRes = await fetchWithTimeout(
      `${GOOGLE_SHEETS_API}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent("Daily!A2:A1000")}?valueRenderOption=FORMATTED_VALUE`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!datesRes.ok) throw new Error(`Sheets Daily read failed (${datesRes.status})`);
    const existingDates = ((await datesRes.json()) as { values?: string[][] }).values ?? [];
    let matchedRow: number | null = null;
    for (let i = 0; i < existingDates.length; i += 1) {
      if (normalizeSheetDate(existingDates[i]?.[0]) === report.business_date) {
        matchedRow = i + 2;
        break;
      }
    }

    if (matchedRow !== null) {
      const range = `Daily!A${matchedRow}:H${matchedRow}`;
      const putRes = await fetchWithTimeout(
        `${GOOGLE_SHEETS_API}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
        {
          method: "PUT",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ range, majorDimension: "ROWS", values: [rowValues] }),
        },
      );
      if (!putRes.ok) throw new Error(`Sheets Daily update failed (${putRes.status})`);
    } else {
      const appendRes = await fetchWithTimeout(
        `${GOOGLE_SHEETS_API}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent("Daily!A:H")}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ majorDimension: "ROWS", values: [rowValues] }),
        },
      );
      if (!appendRes.ok) throw new Error(`Sheets Daily append failed (${appendRes.status})`);
    }

    let uploadedFiles = 0;
    if (folderId && (attachments?.length ?? 0) > 0) {
      const dailyFolderId = await findOrCreateDriveFolder(accessToken, folderId, "Daily Reports");
      const monthFolderId = await findOrCreateDriveFolder(accessToken, dailyFolderId, formatMonthFolder(report.business_date));
      for (const att of attachments ?? []) {
        const { data: blob } = await client.storage.from(SALES_TRACKING_BUCKET).download(att.storage_path);
        if (!blob) continue;
        const bytes = Buffer.from(await blob.arrayBuffer());
        const filename = `${report.business_date}_evidence_${att.id.slice(0, 8)}.${extFromMime(att.mime_type)}`;
        if (await uploadPhotoIfAbsent(accessToken, monthFolderId, filename, att.mime_type, bytes)) {
          uploadedFiles += 1;
        }
      }
    }
    return { synced: true, uploadedFiles };
  };

  const syncSingleDeposit = async (
    accessToken: string,
    sheetId: string,
    folderId: string | null,
    batchId: string,
  ): Promise<{ appended: boolean; uploadedFiles: number }> => {
    const { data: batch } = await client
      .from("cash_deposit_batches")
      .select("id, branch_id, sales_date_from, sales_date_to, actual_deposit_date, amount_sar")
      .eq("id", batchId)
      .maybeSingle();
    if (!batch) return { appended: false, uploadedFiles: 0 };

    const [{ data: branchRow }, { data: evidence }] = await Promise.all([
      client.from("branches").select("name").eq("id", batch.branch_id).maybeSingle(),
      client.from("cash_deposit_evidence").select("storage_path, mime_type").eq("batch_id", batch.id).maybeSingle(),
    ]);

    const voucherRef = formatVoucherRef(batch.actual_deposit_date, batch.id);
    const refsRes = await fetchWithTimeout(
      `${GOOGLE_SHEETS_API}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent("Deposits!D2:D2000")}?valueRenderOption=FORMATTED_VALUE`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!refsRes.ok) throw new Error(`Sheets Deposits read failed (${refsRes.status})`);
    const existingRefs = ((await refsRes.json()) as { values?: string[][] }).values ?? [];
    const alreadyExists = existingRefs.some((row) => (row[0] ?? "").trim().toUpperCase() === voucherRef);

    let appended = false;
    if (!alreadyExists) {
      const salesDateLabel = batch.sales_date_from === batch.sales_date_to
        ? batch.sales_date_from
        : `${batch.sales_date_from}..${batch.sales_date_to}`;
      const notesLabel = batch.sales_date_from === batch.sales_date_to
        ? `Sales ${batch.sales_date_from}`
        : `Sales ${batch.sales_date_from} to ${batch.sales_date_to}`;
      const rowValues: Array<string | number> = [
        salesDateLabel,
        branchRow?.name ?? batch.branch_id,
        centsToNumber(toCents(batch.amount_sar)),
        voucherRef,
        batch.actual_deposit_date,
        notesLabel,
      ];
      const appendRes = await fetchWithTimeout(
        `${GOOGLE_SHEETS_API}/${encodeURIComponent(sheetId)}/values/${encodeURIComponent("Deposits!A:F")}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ majorDimension: "ROWS", values: [rowValues] }),
        },
      );
      if (!appendRes.ok) throw new Error(`Sheets Deposits append failed (${appendRes.status})`);
      appended = true;
    }

    let uploadedFiles = 0;
    if (folderId && evidence) {
      const depFolderId = await findOrCreateDriveFolder(accessToken, folderId, "Deposits");
      const monthFolderId = await findOrCreateDriveFolder(accessToken, depFolderId, formatMonthFolder(batch.actual_deposit_date));
      const { data: blob } = await client.storage.from(CASH_DEPOSIT_BUCKET).download(evidence.storage_path);
      if (blob) {
        const bytes = Buffer.from(await blob.arrayBuffer());
        const filename = `${batch.actual_deposit_date}_deposit_${batch.id.slice(0, 8)}.${extFromMime(evidence.mime_type)}`;
        if (await uploadPhotoIfAbsent(accessToken, monthFolderId, filename, evidence.mime_type, bytes)) {
          uploadedFiles += 1;
        }
      }
    }
    return { appended, uploadedFiles };
  };

  return {
    async createConnectUrl(input) {
      let organizationId: string;
      let branchId: string | undefined;
      if (input.scope.kind === "branch") {
        const { data: branch } = await client
          .from("branches")
          .select("id, organization_id")
          .eq("id", input.scope.branchId)
          .maybeSingle();
        if (!branch) throw new BranchGoogleMailError(404, "invalid_input", "Branch not found.");
        organizationId = branch.organization_id;
        branchId = branch.id;
      } else {
        organizationId = input.scope.organizationId;
      }

      const state = signWorkspaceState({
        kind: input.scope.kind,
        branchId,
        organizationId,
        actorUserId: input.actorUserId,
        returnSection: input.returnSection,
        exp: Date.now() + STATE_TTL_MS,
        nonce: randomBytes(12).toString("hex"),
      }, config.encryptionSecret);

      const url = new URL(GOOGLE_AUTH_URL);
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("redirect_uri", config.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", BRANCH_GOOGLE_SCOPES.join(" "));
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent");
      url.searchParams.set("include_granted_scopes", "true");
      url.searchParams.set("state", state);
      return { auth_url: url.toString() };
    },

    async handleOAuthCallback(input) {
      const origin = config.frontendOrigin.replace(/\/$/, "");
      const fallbackUrl = `${origin}/branch-manager?view=mail`;
      if (input.error || !input.code || !input.state) {
        return { redirectUrl: `${fallbackUrl}&google_error=access_denied` };
      }

      let state: z.infer<typeof workspaceStateSchema>;
      try {
        state = verifyWorkspaceState(input.state, config.encryptionSecret);
      } catch {
        return { redirectUrl: `${fallbackUrl}&google_error=invalid_state` };
      }

      const returnBase = state.kind === "manager"
        ? `${origin}/management?organization=${state.organizationId}&section=${state.returnSection}`
        : `${origin}/branch-manager?view=${state.returnSection}`;

      const tokenRes = await fetchWithTimeout(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code: input.code,
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: config.redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });
      if (!tokenRes.ok) return { redirectUrl: `${returnBase}&google_error=token_exchange_failed` };

      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        scope?: string;
        expires_in?: number;
      };
      if (!tokenData.access_token || !tokenData.refresh_token) {
        return { redirectUrl: `${returnBase}&google_error=missing_refresh_token` };
      }

      const userInfoRes = await fetchWithTimeout(GOOGLE_USERINFO_URL, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (!userInfoRes.ok) return { redirectUrl: `${returnBase}&google_error=userinfo_failed` };
      const userInfo = (await userInfoRes.json()) as { email?: string; sub?: string };
      if (!userInfo.email || !userInfo.sub) return { redirectUrl: `${returnBase}&google_error=missing_email` };

      const nowIso = new Date().toISOString();
      const ciphertext = encryptRefreshToken(tokenData.refresh_token, config.encryptionSecret);
      const scopes = (tokenData.scope ?? "").split(/\s+/).filter(Boolean);
      const email = userInfo.email.trim().toLowerCase();

      if (state.kind === "branch" && state.branchId) {
        await client.from("branch_google_connections").upsert({
          branch_id: state.branchId,
          organization_id: state.organizationId,
          google_email: email,
          google_subject: userInfo.sub,
          scopes,
          refresh_token_ciphertext: ciphertext,
          connected_by_user_id: state.actorUserId,
          connected_at: nowIso,
          updated_at: nowIso,
        }, { onConflict: "branch_id" });
        tokenCache.set(`branch:${state.branchId}`, {
          token: tokenData.access_token,
          expiresAt: Date.now() + (tokenData.expires_in ?? 3600) * 1000,
        });
      } else {
        await client.from("manager_google_connections").upsert({
          user_id: state.actorUserId,
          organization_id: state.organizationId,
          google_email: email,
          google_subject: userInfo.sub,
          scopes,
          refresh_token_ciphertext: ciphertext,
          connected_at: nowIso,
          updated_at: nowIso,
        }, { onConflict: "user_id,organization_id" });
        tokenCache.set(`manager:${state.actorUserId}:${state.organizationId}`, {
          token: tokenData.access_token,
          expiresAt: Date.now() + (tokenData.expires_in ?? 3600) * 1000,
        });
      }

      return { redirectUrl: `${returnBase}&google_connected=1` };
    },

    async getStatus(scope) {
      const conn = await loadConnection(scope);
      let organizationId = conn?.organizationId;
      if (!organizationId) {
        if (scope.kind === "manager") {
          organizationId = scope.organizationId;
        } else {
          const { data: br } = await client.from("branches").select("organization_id").eq("id", scope.branchId).maybeSingle();
          organizationId = br?.organization_id;
        }
      }

      let directory: BranchGoogleStatus["directory"] = [];
      if (organizationId) {
        const { data: conns } = await client
          .from("branch_google_connections")
          .select("branch_id, google_email")
          .eq("organization_id", organizationId)
          .order("google_email", { ascending: true })
          .limit(200);
        if (conns && conns.length > 0) {
          const { data: branches } = await client.from("branches").select("id, name").in("id", conns.map((c) => c.branch_id));
          const names = new Map((branches ?? []).map((b) => [b.id, b.name]));
          directory = conns
            .filter((c) => scope.kind !== "branch" || c.branch_id !== scope.branchId)
            .map((c) => ({
              branch_id: c.branch_id,
              branch_name: names.get(c.branch_id) ?? c.google_email,
              google_email: c.google_email,
            }));
        }
      }

      return {
        connected: Boolean(conn),
        google_email: conn?.googleEmail ?? null,
        connected_at: conn?.connectedAt ?? null,
        directory,
      };
    },

    async disconnect(scope) {
      const conn = await loadConnection(scope);
      tokenCache.delete(scopeCacheKey(scope));
      if (conn) {
        try {
          const rt = decryptRefreshToken(conn.refreshTokenCiphertext, config.encryptionSecret);
          await fetchWithTimeout(`${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(rt)}`, { method: "POST" });
        } catch {
          // Best-effort remote revoke.
        }
        if (scope.kind === "branch") {
          await client.from("branch_google_connections").delete().eq("branch_id", scope.branchId);
        } else {
          await client.from("manager_google_connections").delete().eq("user_id", scope.userId).eq("organization_id", scope.organizationId);
        }
      }
      return { disconnected: true };
    },

    async listMessages(input) {
      const { accessToken } = await getAccessToken(input.scope);
      const listUrl = new URL(`${GMAIL_API_BASE}/messages`);
      listUrl.searchParams.set("labelIds", input.folder);
      listUrl.searchParams.set("maxResults", "20");
      if (input.q?.trim()) listUrl.searchParams.set("q", input.q.trim());
      if (input.pageToken?.trim()) listUrl.searchParams.set("pageToken", input.pageToken.trim());

      const listRes = await fetchWithTimeout(listUrl.toString(), { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!listRes.ok) throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to load Gmail messages.");
      const listData = (await listRes.json()) as { messages?: Array<{ id: string; threadId: string }>; nextPageToken?: string };
      const refs = listData.messages ?? [];
      if (!refs.length) return { messages: [], next_page_token: null };

      const summaries = await Promise.all(refs.map(async (ref) => {
        const metaRes = await fetchWithTimeout(
          `${GMAIL_API_BASE}/messages/${encodeURIComponent(ref.id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        if (!metaRes.ok) return null;
        const msg = (await metaRes.json()) as {
          id: string; threadId: string; snippet?: string; labelIds?: string[];
          payload?: { headers?: Array<{ name?: string; value?: string }> };
        };
        const headers = msg.payload?.headers;
        return {
          id: msg.id,
          thread_id: msg.threadId,
          from: getHeader(headers, "From"),
          to: getHeader(headers, "To"),
          subject: getHeader(headers, "Subject") || "(No subject)",
          date: getHeader(headers, "Date"),
          snippet: msg.snippet ?? "",
          unread: Array.isArray(msg.labelIds) && msg.labelIds.includes("UNREAD"),
        } satisfies BranchMailSummary;
      }));
      return {
        messages: summaries.filter((x): x is BranchMailSummary => x !== null),
        next_page_token: listData.nextPageToken ?? null,
      };
    },

    async getMessage(input) {
      const { accessToken } = await getAccessToken(input.scope);
      const res = await fetchWithTimeout(`${GMAIL_API_BASE}/messages/${encodeURIComponent(input.messageId)}?format=full`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) throw new BranchGoogleMailError(res.status === 404 ? 404 : 503, "mail_unavailable", "Unable to load email.");
      const msg = (await res.json()) as {
        id: string; threadId: string; labelIds?: string[];
        payload?: { mimeType?: string; body?: { data?: string }; parts?: unknown[]; headers?: Array<{ name?: string; value?: string }> };
      };
      const headers = msg.payload?.headers;
      if (Array.isArray(msg.labelIds) && msg.labelIds.includes("UNREAD")) {
        void fetchWithTimeout(`${GMAIL_API_BASE}/messages/${encodeURIComponent(input.messageId)}/modify`, {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ removeLabelIds: ["UNREAD"] }),
        }).catch(() => undefined);
      }
      return {
        id: msg.id,
        thread_id: msg.threadId,
        message_id_header: getHeader(headers, "Message-ID") || null,
        from: getHeader(headers, "From"),
        to: getHeader(headers, "To"),
        cc: getHeader(headers, "Cc"),
        subject: getHeader(headers, "Subject") || "(No subject)",
        date: getHeader(headers, "Date"),
        body_text: extractGmailBodyText(msg.payload as Parameters<typeof extractGmailBodyText>[0]),
        unread: false,
        attachments: extractGmailAttachments(msg.payload as Parameters<typeof extractGmailAttachments>[0]),
      };
    },

    async getAttachment(input) {
      const { accessToken } = await getAccessToken(input.scope);
      const res = await fetchWithTimeout(
        `${GMAIL_API_BASE}/messages/${encodeURIComponent(input.messageId)}/attachments/${encodeURIComponent(input.attachmentId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (!res.ok) throw new BranchGoogleMailError(res.status === 404 ? 404 : 503, "mail_unavailable", "Unable to load attachment.");
      const payload = (await res.json()) as { data?: string };
      if (!payload.data) throw new BranchGoogleMailError(404, "mail_unavailable", "Attachment data is empty.");
      return { data: Buffer.from(payload.data.replace(/-/g, "+").replace(/_/g, "/"), "base64") };
    },

    async sendMessage(input) {
      const { accessToken, googleEmail } = await getAccessToken(input.scope);
      const raw = buildRawRfc2822Email({
        from: googleEmail,
        to: input.to,
        cc: input.cc,
        subject: input.subject,
        body: input.body,
        inReplyTo: input.inReplyTo,
        attachments: input.attachments,
      });
      const payload: Record<string, string> = { raw };
      if (input.threadId?.trim()) payload.threadId = input.threadId.trim();
      const res = await fetchWithTimeout(`${GMAIL_API_BASE}/messages/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to send email.");
      const sent = (await res.json()) as { id?: string; threadId?: string };
      return { id: sent.id ?? "", thread_id: sent.threadId ?? "" };
    },

    async listDriveFiles(input) {
      const { accessToken } = await getAccessToken(input.scope);
      const clauses: string[] = ["trashed = false"];
      if (input.q?.trim()) {
        clauses.push(`name contains '${escapeDriveLiteral(input.q.trim())}'`);
      } else if (input.folderId && input.folderId !== "root") {
        clauses.push(`'${escapeDriveLiteral(input.folderId)}' in parents`);
      } else if (input.mode === "shared") {
        clauses.push("sharedWithMe = true");
      } else {
        clauses.push("'root' in parents");
      }

      const url = `${GOOGLE_DRIVE_API}/files?q=${encodeURIComponent(clauses.join(" and "))}&orderBy=${encodeURIComponent("folder,name")}&pageSize=100&corpora=allDrives&fields=${encodeURIComponent("files(id,name,mimeType,webViewLink,modifiedTime,size,parents,shortcutDetails(targetId,targetMimeType))")}&supportsAllDrives=true&includeItemsFromAllDrives=true`;
      const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!res.ok) throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to list Google Drive files.");
      const data = (await res.json()) as {
        files?: Array<{
          id: string;
          name: string;
          mimeType: string;
          webViewLink?: string;
          modifiedTime?: string;
          size?: string;
          parents?: string[];
          shortcutDetails?: { targetId?: string; targetMimeType?: string };
        }>;
      };

      let folderName: string | null = null;
      if (input.folderId && input.folderId !== "root") {
        const metaRes = await fetchWithTimeout(
          `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(input.folderId)}?fields=id,name&supportsAllDrives=true`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        if (metaRes.ok) {
          folderName = ((await metaRes.json()) as { name?: string }).name ?? null;
        }
      }

      return {
        folder_id: input.folderId ?? null,
        folder_name: folderName,
        files: (data.files ?? []).map((f) => {
          const isShortcut = f.mimeType === "application/vnd.google-apps.shortcut" && Boolean(f.shortcutDetails?.targetId);
          const effectiveId = isShortcut ? f.shortcutDetails!.targetId! : f.id;
          const effectiveMime = isShortcut && f.shortcutDetails?.targetMimeType ? f.shortcutDetails.targetMimeType : f.mimeType;
          return {
            id: effectiveId,
            name: f.name,
            mime_type: effectiveMime,
            is_folder: effectiveMime === GOOGLE_FOLDER_MIME,
            is_spreadsheet: effectiveMime === "application/vnd.google-apps.spreadsheet",
            web_view_link: f.webViewLink ?? null,
            modified_time: f.modifiedTime ?? null,
            size: f.size ?? null,
            parent_id: f.parents?.[0] ?? null,
          };
        }),
      };
    },

    async createDriveFolder(input) {
      const { accessToken } = await getAccessToken(input.scope);
      const body: Record<string, unknown> = {
        name: input.name.trim(),
        mimeType: GOOGLE_FOLDER_MIME,
      };
      if (input.parentId && input.parentId !== "root") {
        body.parents = [input.parentId];
      }
      const res = await fetchWithTimeout(
        `${GOOGLE_DRIVE_API}/files?fields=id,name,mimeType,webViewLink,modifiedTime,parents&supportsAllDrives=true`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!res.ok) throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to create folder in Google Drive.");
      const f = (await res.json()) as { id: string; name: string; mimeType: string; webViewLink?: string; modifiedTime?: string; parents?: string[] };
      return {
        id: f.id,
        name: f.name,
        mime_type: f.mimeType,
        is_folder: true,
        is_spreadsheet: false,
        web_view_link: f.webViewLink ?? null,
        modified_time: f.modifiedTime ?? null,
        size: null,
        parent_id: f.parents?.[0] ?? null,
      };
    },

    async resolveDriveLink(input) {
      const raw = input.urlOrId.trim();
      const extractId = (value: string): string | null => {
        if (/^[A-Za-z0-9_-]{10,128}$/.test(value)) return value;
        const folderMatch = value.match(/\/folders\/([A-Za-z0-9_-]{10,128})/);
        if (folderMatch?.[1]) return folderMatch[1];
        const docMatch = value.match(/\/(?:d|file\/d)\/([A-Za-z0-9_-]{10,128})/);
        if (docMatch?.[1]) return docMatch[1];
        try {
          const parsed = new URL(value);
          const idParam = parsed.searchParams.get("id");
          if (idParam && /^[A-Za-z0-9_-]{10,128}$/.test(idParam)) return idParam;
        } catch {
          // ignore invalid URL
        }
        return null;
      };

      const fileId = extractId(raw);
      if (!fileId) {
        throw new BranchGoogleMailError(400, "invalid_input", "Please paste a valid Google Drive folder or Google Sheet link.");
      }

      const { accessToken } = await getAccessToken(input.scope);
      const res = await fetchWithTimeout(
        `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent("id,name,mimeType,webViewLink,modifiedTime,size,parents,capabilities(canEdit),shortcutDetails(targetId,targetMimeType)")}&supportsAllDrives=true`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (res.status === 404 || res.status === 403) {
        throw new BranchGoogleMailError(404, "invalid_input", "Unable to access this Google Drive link. Make sure the link is shared with your account or set to Anyone with the link.");
      }
      if (!res.ok) {
        throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to resolve Google Drive link.");
      }
      const f = (await res.json()) as {
        id: string;
        name: string;
        mimeType: string;
        webViewLink?: string;
        modifiedTime?: string;
        size?: string;
        parents?: string[];
        capabilities?: { canEdit?: boolean };
        shortcutDetails?: { targetId?: string; targetMimeType?: string };
      };
      const isShortcut = f.mimeType === "application/vnd.google-apps.shortcut" && Boolean(f.shortcutDetails?.targetId);
      const effectiveId = isShortcut ? f.shortcutDetails!.targetId! : f.id;
      const effectiveMime = isShortcut && f.shortcutDetails?.targetMimeType ? f.shortcutDetails.targetMimeType : f.mimeType;
      return {
        id: effectiveId,
        name: f.name,
        mime_type: effectiveMime,
        is_folder: effectiveMime === GOOGLE_FOLDER_MIME,
        is_spreadsheet: effectiveMime === "application/vnd.google-apps.spreadsheet",
        web_view_link: f.webViewLink ?? null,
        modified_time: f.modifiedTime ?? null,
        size: f.size ?? null,
        parent_id: f.parents?.[0] ?? null,
        can_edit: f.capabilities?.canEdit,
      };
    },

    async listCashControlLinks(input) {
      let query = client
        .from("branch_cash_control_drive_links")
        .select("branch_id, organization_id, drive_folder_id, drive_sheet_id, drive_sheet_name, credential_scope, last_synced_at");
      if (input.branchId) query = query.eq("branch_id", input.branchId);
      if (input.organizationId) query = query.eq("organization_id", input.organizationId);
      const { data: rows } = await query.limit(200);
      if (!rows || rows.length === 0) return { links: [] };

      const { data: branches } = await client.from("branches").select("id, name").in("id", rows.map((r) => r.branch_id));
      const names = new Map((branches ?? []).map((b) => [b.id, b.name]));
      return {
        links: rows.map((r) => ({
          branch_id: r.branch_id,
          branch_name: names.get(r.branch_id) ?? r.branch_id,
          organization_id: r.organization_id,
          drive_folder_id: r.drive_folder_id,
          drive_sheet_id: r.drive_sheet_id,
          drive_sheet_name: r.drive_sheet_name,
          credential_scope: r.credential_scope as "branch" | "manager",
          last_synced_at: r.last_synced_at,
        })),
      };
    },

    async linkCashControlSheet(input) {
      const { data: branch } = await client
        .from("branches")
        .select("id, organization_id, name")
        .eq("id", input.branchId)
        .maybeSingle();
      if (!branch || (input.organizationId && branch.organization_id !== input.organizationId)) {
        throw new BranchGoogleMailError(404, "invalid_input", "Branch not found.");
      }
      const nowIso = new Date().toISOString();
      const { error } = await client.from("branch_cash_control_drive_links").upsert({
        branch_id: branch.id,
        organization_id: branch.organization_id,
        drive_folder_id: input.folderId ?? null,
        drive_sheet_id: input.sheetId,
        drive_sheet_name: input.sheetName.trim(),
        credential_scope: input.credentialScope,
        credential_user_id: input.credentialScope === "manager" ? input.actorUserId : null,
        linked_by_user_id: input.actorUserId,
        updated_at: nowIso,
      }, { onConflict: "branch_id" });
      if (error) throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to link Cash Control spreadsheet.");

      return {
        branch_id: branch.id,
        branch_name: branch.name,
        organization_id: branch.organization_id,
        drive_folder_id: input.folderId ?? null,
        drive_sheet_id: input.sheetId,
        drive_sheet_name: input.sheetName.trim(),
        credential_scope: input.credentialScope,
        last_synced_at: null,
      };
    },

    async unlinkCashControlSheet(input) {
      let query = client.from("branch_cash_control_drive_links").delete().eq("branch_id", input.branchId);
      if (input.organizationId) query = query.eq("organization_id", input.organizationId);
      await query;
      return { unlinked: true };
    },

    async syncBranchDateRange(input) {
      const resolved = await resolveLinkAndToken(input.branchId, input.overrideScope);
      if (!resolved) {
        throw new BranchGoogleMailError(409, "not_connected", "No Cash Control spreadsheet is attached to this branch.");
      }
      if (input.organizationId && resolved.link.organization_id !== input.organizationId) {
        throw new BranchGoogleMailError(404, "invalid_input", "Branch link not found.");
      }

      const [{ data: salesReports }, { data: depositBatches }] = await Promise.all([
        client
          .from("sales_tracking_reports")
          .select("id")
          .eq("branch_id", input.branchId)
          .eq("state", "submitted")
          .gte("business_date", input.fromDate)
          .lte("business_date", input.toDate)
          .order("business_date", { ascending: true })
          .limit(62),
        client
          .from("cash_deposit_batches")
          .select("id")
          .eq("branch_id", input.branchId)
          .gte("actual_deposit_date", input.fromDate)
          .lte("actual_deposit_date", input.toDate)
          .order("actual_deposit_date", { ascending: true })
          .limit(62),
      ]);

      let syncedSales = 0, syncedDeposits = 0, uploadedFiles = 0, skipped = 0;
      for (const r of salesReports ?? []) {
        const res = await syncSingleSalesReport(resolved.accessToken, resolved.link.drive_sheet_id, resolved.link.drive_folder_id, r.id);
        uploadedFiles += res.uploadedFiles;
        if (res.synced) syncedSales += 1;
        else skipped += 1;
      }
      for (const b of depositBatches ?? []) {
        const res = await syncSingleDeposit(resolved.accessToken, resolved.link.drive_sheet_id, resolved.link.drive_folder_id, b.id);
        uploadedFiles += res.uploadedFiles;
        if (res.appended) syncedDeposits += 1;
        else skipped += 1;
      }

      await client
        .from("branch_cash_control_drive_links")
        .update({ last_synced_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("branch_id", input.branchId);

      return { synced_sales: syncedSales, synced_deposits: syncedDeposits, uploaded_files: uploadedFiles, skipped };
    },

    async syncSalesTrackingReportAuto(input) {
      const resolved = await resolveLinkAndToken(input.branchId);
      if (!resolved) return;
      let reportId = input.reportId ?? null;
      if (!reportId) {
        const { data } = await client
          .from("sales_tracking_reports")
          .select("id")
          .eq("branch_id", input.branchId)
          .eq("business_date", input.businessDate)
          .eq("state", "submitted")
          .order("submitted_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        reportId = data?.id ?? null;
      }
      if (!reportId) return;
      await syncSingleSalesReport(resolved.accessToken, resolved.link.drive_sheet_id, resolved.link.drive_folder_id, reportId);
      await client
        .from("branch_cash_control_drive_links")
        .update({ last_synced_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("branch_id", input.branchId);
    },

    async syncCashDepositBatchAuto(input) {
      const resolved = await resolveLinkAndToken(input.branchId);
      if (!resolved) return;
      await syncSingleDeposit(resolved.accessToken, resolved.link.drive_sheet_id, resolved.link.drive_folder_id, input.batchId);
      await client
        .from("branch_cash_control_drive_links")
        .update({ last_synced_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("branch_id", input.branchId);
    },
  };
}
