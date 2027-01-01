import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const REQUEST_TIMEOUT_MS = 15_000;
const STATE_TTL_MS = 10 * 60_000;

export const BRANCH_GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/spreadsheets",
] as const;

const authOptions = { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false } as const;

export class BranchGoogleMailError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: "not_connected" | "invalid_state" | "oauth_failed" | "mail_unavailable" | "invalid_input",
    message: string,
  ) {
    super(message);
    this.name = "BranchGoogleMailError";
  }
}

export type BranchGoogleOAuthConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  frontendOrigin: string;
  encryptionSecret: string;
};

export type BranchMailDirectoryItem = {
  branch_id: string;
  branch_name: string;
  google_email: string;
};

export type BranchGoogleStatus = {
  connected: boolean;
  google_email: string | null;
  connected_at: string | null;
  directory: BranchMailDirectoryItem[];
};

export type BranchMailSummary = {
  id: string;
  thread_id: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
};

export type BranchMailListResponse = {
  messages: BranchMailSummary[];
  next_page_token: string | null;
};

export type BranchMailAttachment = {
  attachment_id: string;
  filename: string;
  mime_type: string;
  size: number;
};

export type OutgoingMailAttachment = {
  filename: string;
  mime_type: string;
  content_base64: string;
};

export type BranchMailDetail = {
  id: string;
  thread_id: string;
  message_id_header: string | null;
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  body_text: string;
  unread: boolean;
  attachments: BranchMailAttachment[];
};

export type SendBranchMailInput = {
  branchId: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  threadId?: string;
  inReplyTo?: string;
  attachments?: OutgoingMailAttachment[];
};

export type BranchGoogleMailService = {
  createConnectUrl(input: { branchId: string; actorUserId: string }): Promise<{ auth_url: string }>;
  handleOAuthCallback(input: { code?: string; state?: string; error?: string }): Promise<{ redirectUrl: string }>;
  getStatus(branchId: string): Promise<BranchGoogleStatus>;
  disconnect(branchId: string): Promise<{ disconnected: true }>;
  listMessages(input: {
    branchId: string;
    folder: "INBOX" | "SENT";
    q?: string;
    pageToken?: string;
    maxResults?: number;
  }): Promise<BranchMailListResponse>;
  getMessage(input: { branchId: string; messageId: string }): Promise<BranchMailDetail>;
  getAttachment(input: { branchId: string; messageId: string; attachmentId: string }): Promise<{ data: Buffer }>;
  sendMessage(input: SendBranchMailInput): Promise<{ id: string; thread_id: string }>;
};

const statePayloadSchema = z.object({
  branchId: z.uuid(),
  organizationId: z.uuid(),
  actorUserId: z.uuid(),
  exp: z.number().int().positive(),
  nonce: z.string().min(8).max(64),
});

function deriveAesKey(secret: string): Buffer {
  return createHash("sha256").update(`branch-google-token:v1:${secret}`).digest();
}

export function encryptRefreshToken(plainToken: string, secret: string): string {
  const key = deriveAesKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plainToken, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptRefreshToken(ciphertext: string, secret: string): string {
  const parts = ciphertext.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new BranchGoogleMailError(503, "mail_unavailable", "Stored Google credentials are invalid.");
  }
  const key = deriveAesKey(secret);
  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const encrypted = Buffer.from(parts[3], "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

export function signOAuthState(payload: z.infer<typeof statePayloadSchema>, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", `branch-google-state:${secret}`).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyOAuthState(state: string, secret: string, nowMs = Date.now()): z.infer<typeof statePayloadSchema> {
  const dot = state.indexOf(".");
  if (dot <= 0) throw new BranchGoogleMailError(400, "invalid_state", "Invalid OAuth state.");
  const encoded = state.slice(0, dot);
  const providedSig = state.slice(dot + 1);
  const expectedSig = createHmac("sha256", `branch-google-state:${secret}`).update(encoded).digest("base64url");

  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new BranchGoogleMailError(400, "invalid_state", "Invalid OAuth state signature.");
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new BranchGoogleMailError(400, "invalid_state", "Malformed OAuth state.");
  }
  const parsed = statePayloadSchema.safeParse(parsedJson);
  if (!parsed.success || parsed.data.exp < nowMs) {
    throw new BranchGoogleMailError(400, "invalid_state", "Expired or invalid OAuth state.");
  }
  return parsed.data;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function sanitizeAttachmentFilename(name: string): string {
  const cleaned = name.replace(/[\r\n"\\\/]+/g, "_").trim();
  return cleaned || "attachment";
}

function sanitizeMimeType(mime: string): string {
  const cleaned = mime.replace(/[\r\n;]+/g, "").trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(cleaned) ? cleaned : "application/octet-stream";
}

function wrapBase64(b64: string): string {
  const clean = b64.replace(/\s+/g, "");
  const lines: string[] = [];
  for (let i = 0; i < clean.length; i += 76) {
    lines.push(clean.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

export function buildRawRfc2822Email(input: {
  from: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  attachments?: OutgoingMailAttachment[];
}): string {
  const lines = [
    `From: ${sanitizeHeaderValue(input.from)}`,
    `To: ${sanitizeHeaderValue(input.to)}`,
  ];
  if (input.cc && input.cc.trim()) {
    lines.push(`Cc: ${sanitizeHeaderValue(input.cc)}`);
  }
  const encodedSubject = `=?UTF-8?B?${Buffer.from(sanitizeHeaderValue(input.subject), "utf8").toString("base64")}?=`;
  lines.push(`Subject: ${encodedSubject}`);
  if (input.inReplyTo && input.inReplyTo.trim()) {
    const cleanReply = sanitizeHeaderValue(input.inReplyTo);
    lines.push(`In-Reply-To: ${cleanReply}`);
    lines.push(`References: ${cleanReply}`);
  }
  lines.push("MIME-Version: 1.0");

  const attachments = input.attachments ?? [];
  if (attachments.length === 0) {
    lines.push('Content-Type: text/plain; charset="UTF-8"');
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(Buffer.from(input.body, "utf8").toString("base64"));
    return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
  }

  const boundary = `haccp_mail_${randomBytes(12).toString("hex")}`;
  lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  lines.push("");
  lines.push(`--${boundary}`);
  lines.push('Content-Type: text/plain; charset="UTF-8"');
  lines.push("Content-Transfer-Encoding: base64");
  lines.push("");
  lines.push(wrapBase64(Buffer.from(input.body, "utf8").toString("base64")));

  for (const att of attachments) {
    const safeName = sanitizeAttachmentFilename(att.filename);
    const safeMime = sanitizeMimeType(att.mime_type);
    const encodedName = `=?UTF-8?B?${Buffer.from(safeName, "utf8").toString("base64")}?=`;
    lines.push(`--${boundary}`);
    lines.push(`Content-Type: ${safeMime}; name="${encodedName}"`);
    lines.push(`Content-Disposition: attachment; filename="${encodedName}"`);
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(wrapBase64(att.content_base64));
  }

  lines.push(`--${boundary}--`);
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

type GmailPart = {
  filename?: string;
  mimeType?: string;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailPart[];
};

export function extractGmailAttachments(payload?: GmailPart): BranchMailAttachment[] {
  const results: BranchMailAttachment[] = [];
  const walk = (part?: GmailPart) => {
    if (!part) return;
    const attachmentId = part.body?.attachmentId?.trim();
    const filename = (part.filename ?? "").trim();
    const mimeType = (part.mimeType ?? "application/octet-stream").trim().toLowerCase();
    if (attachmentId && (filename || !mimeType.startsWith("text/"))) {
      results.push({
        attachment_id: attachmentId,
        filename: filename || `attachment.${mimeType.split("/")[1] || "bin"}`,
        mime_type: mimeType,
        size: typeof part.body?.size === "number" && Number.isFinite(part.body.size) ? part.body.size : 0,
      });
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child);
    }
  };
  walk(payload);
  return results;
}

function decodeBase64UrlText(data?: string): string {
  if (!data) return "";
  try {
    return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch {
    return "";
  }
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .trim();
}

export function extractGmailBodyText(payload?: GmailPart): string {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return decodeBase64UrlText(payload.body.data).trim();
  }
  if (payload.parts && payload.parts.length > 0) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        return decodeBase64UrlText(part.body.data).trim();
      }
    }
    for (const part of payload.parts) {
      const nested = extractGmailBodyText(part);
      if (nested) return nested;
    }
  }
  if (payload.mimeType === "text/html" && payload.body?.data) {
    return stripHtmlTags(decodeBase64UrlText(payload.body.data));
  }
  if (payload.body?.data) {
    return decodeBase64UrlText(payload.body.data).trim();
  }
  return "";
}

function getHeader(headers: Array<{ name?: string; value?: string }> | undefined, name: string): string {
  const lower = name.toLowerCase();
  return headers?.find((item) => item.name?.toLowerCase() === lower)?.value ?? "";
}

export type BranchGoogleStore = {
  getBranchOrganization(branchId: string): Promise<{ organizationId: string; branchName: string } | null>;
  getConnection(branchId: string): Promise<{
    branchId: string;
    organizationId: string;
    googleEmail: string;
    refreshTokenCiphertext: string;
    connectedAt: string;
  } | null>;
  upsertConnection(input: {
    branchId: string;
    organizationId: string;
    googleEmail: string;
    googleSubject: string;
    scopes: string[];
    refreshTokenCiphertext: string;
    connectedByUserId: string;
  }): Promise<void>;
  deleteConnection(branchId: string): Promise<void>;
  listOrganizationDirectory(organizationId: string, excludeBranchId?: string): Promise<BranchMailDirectoryItem[]>;
};

function createSupabaseBranchGoogleStore(supabaseUrl: string, secretKey: string): BranchGoogleStore {
  const client = createClient(supabaseUrl, secretKey, { auth: authOptions });

  return {
    async getBranchOrganization(branchId) {
      const { data, error } = await client
        .from("branches")
        .select("id, organization_id, name")
        .eq("id", branchId)
        .maybeSingle();
      if (error || !data) return null;
      return { organizationId: data.organization_id, branchName: data.name };
    },

    async getConnection(branchId) {
      const { data, error } = await client
        .from("branch_google_connections")
        .select("branch_id, organization_id, google_email, refresh_token_ciphertext, connected_at")
        .eq("branch_id", branchId)
        .maybeSingle();
      if (error || !data) return null;
      return {
        branchId: data.branch_id,
        organizationId: data.organization_id,
        googleEmail: data.google_email,
        refreshTokenCiphertext: data.refresh_token_ciphertext,
        connectedAt: data.connected_at,
      };
    },

    async upsertConnection(input) {
      const nowIso = new Date().toISOString();
      const { error } = await client
        .from("branch_google_connections")
        .upsert({
          branch_id: input.branchId,
          organization_id: input.organizationId,
          google_email: input.googleEmail.trim().toLowerCase(),
          google_subject: input.googleSubject,
          scopes: input.scopes,
          refresh_token_ciphertext: input.refreshTokenCiphertext,
          connected_by_user_id: input.connectedByUserId,
          connected_at: nowIso,
          updated_at: nowIso,
        }, { onConflict: "branch_id" });
      if (error) {
        throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to save Google connection.");
      }
    },

    async deleteConnection(branchId) {
      const { error } = await client
        .from("branch_google_connections")
        .delete()
        .eq("branch_id", branchId);
      if (error) {
        throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to disconnect Google account.");
      }
    },

    async listOrganizationDirectory(organizationId, excludeBranchId) {
      const { data: connections, error } = await client
        .from("branch_google_connections")
        .select("branch_id, google_email")
        .eq("organization_id", organizationId)
        .order("google_email", { ascending: true })
        .limit(200);
      if (error || !connections || connections.length === 0) return [];

      const branchIds = connections.map((row) => row.branch_id);
      const { data: branches } = await client
        .from("branches")
        .select("id, name")
        .in("id", branchIds);
      const nameById = new Map((branches ?? []).map((b) => [b.id, b.name]));

      return connections
        .filter((row) => row.branch_id !== excludeBranchId)
        .map((row) => ({
          branch_id: row.branch_id,
          branch_name: nameById.get(row.branch_id) ?? row.google_email,
          google_email: row.google_email,
        }));
    },
  };
}

export function createBranchGoogleMailServiceFromDeps(
  config: BranchGoogleOAuthConfig,
  store: BranchGoogleStore,
  fetchImpl: typeof fetch = fetch,
  now: () => number = () => Date.now(),
): BranchGoogleMailService {
  const accessTokenCache = new Map<string, { token: string; expiresAt: number }>();

  const fetchWithTimeout = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  const getBranchAccessToken = async (branchId: string): Promise<{ accessToken: string; googleEmail: string }> => {
    const conn = await store.getConnection(branchId);
    if (!conn) {
      throw new BranchGoogleMailError(409, "not_connected", "Branch Gmail is not connected.");
    }

    const cached = accessTokenCache.get(branchId);
    if (cached && cached.expiresAt > now() + 90_000) {
      return { accessToken: cached.token, googleEmail: conn.googleEmail };
    }

    const refreshToken = decryptRefreshToken(conn.refreshTokenCiphertext, config.encryptionSecret);
    const body = new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    });

    const response = await fetchWithTimeout(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!response.ok) {
      accessTokenCache.delete(branchId);
      throw new BranchGoogleMailError(503, "oauth_failed", "Unable to refresh branch Gmail access. Please reconnect.");
    }
    const payload = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!payload.access_token) {
      throw new BranchGoogleMailError(503, "oauth_failed", "Google token refresh returned no access token.");
    }
    const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 3600;
    accessTokenCache.set(branchId, { token: payload.access_token, expiresAt: now() + expiresIn * 1000 });
    return { accessToken: payload.access_token, googleEmail: conn.googleEmail };
  };

  return {
    async createConnectUrl(input) {
      const branch = await store.getBranchOrganization(input.branchId);
      if (!branch) {
        throw new BranchGoogleMailError(404, "invalid_input", "Branch not found.");
      }

      const state = signOAuthState({
        branchId: input.branchId,
        organizationId: branch.organizationId,
        actorUserId: input.actorUserId,
        exp: now() + STATE_TTL_MS,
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
      const baseRedirect = `${config.frontendOrigin.replace(/\/$/, "")}/branch-manager?view=mail`;
      if (input.error) {
        return { redirectUrl: `${baseRedirect}&google_error=access_denied` };
      }
      if (!input.code || !input.state) {
        return { redirectUrl: `${baseRedirect}&google_error=invalid_callback` };
      }

      let verified: z.infer<typeof statePayloadSchema>;
      try {
        verified = verifyOAuthState(input.state, config.encryptionSecret, now());
      } catch {
        return { redirectUrl: `${baseRedirect}&google_error=invalid_state` };
      }

      const tokenBody = new URLSearchParams({
        code: input.code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        grant_type: "authorization_code",
      });
      const tokenRes = await fetchWithTimeout(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenBody.toString(),
      });
      if (!tokenRes.ok) {
        return { redirectUrl: `${baseRedirect}&google_error=token_exchange_failed` };
      }

      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        scope?: string;
        expires_in?: number;
      };
      if (!tokenData.access_token || !tokenData.refresh_token) {
        return { redirectUrl: `${baseRedirect}&google_error=missing_refresh_token` };
      }

      const userInfoRes = await fetchWithTimeout(GOOGLE_USERINFO_URL, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (!userInfoRes.ok) {
        return { redirectUrl: `${baseRedirect}&google_error=userinfo_failed` };
      }
      const userInfo = (await userInfoRes.json()) as { email?: string; sub?: string };
      if (!userInfo.email || !userInfo.sub) {
        return { redirectUrl: `${baseRedirect}&google_error=missing_email` };
      }

      const ciphertext = encryptRefreshToken(tokenData.refresh_token, config.encryptionSecret);
      await store.upsertConnection({
        branchId: verified.branchId,
        organizationId: verified.organizationId,
        googleEmail: userInfo.email.trim().toLowerCase(),
        googleSubject: userInfo.sub,
        scopes: (tokenData.scope ?? "").split(/\s+/).filter(Boolean),
        refreshTokenCiphertext: ciphertext,
        connectedByUserId: verified.actorUserId,
      });

      const expiresIn = typeof tokenData.expires_in === "number" ? tokenData.expires_in : 3600;
      accessTokenCache.set(verified.branchId, {
        token: tokenData.access_token,
        expiresAt: now() + expiresIn * 1000,
      });

      return { redirectUrl: `${baseRedirect}&google_connected=1` };
    },

    async getStatus(branchId) {
      const [branch, connection] = await Promise.all([
        store.getBranchOrganization(branchId),
        store.getConnection(branchId),
      ]);
      const directory = branch
        ? await store.listOrganizationDirectory(branch.organizationId, branchId)
        : [];
      return {
        connected: Boolean(connection),
        google_email: connection?.googleEmail ?? null,
        connected_at: connection?.connectedAt ?? null,
        directory,
      };
    },

    async disconnect(branchId) {
      const conn = await store.getConnection(branchId);
      accessTokenCache.delete(branchId);
      if (conn) {
        try {
          const refreshToken = decryptRefreshToken(conn.refreshTokenCiphertext, config.encryptionSecret);
          await fetchWithTimeout(`${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(refreshToken)}`, {
            method: "POST",
          });
        } catch {
          // Best-effort remote revoke; always delete local record.
        }
        await store.deleteConnection(branchId);
      }
      return { disconnected: true };
    },

    async listMessages(input) {
      const { accessToken } = await getBranchAccessToken(input.branchId);
      const maxResults = Math.min(Math.max(input.maxResults ?? 20, 1), 30);
      const listUrl = new URL(`${GMAIL_API_BASE}/messages`);
      listUrl.searchParams.set("labelIds", input.folder);
      listUrl.searchParams.set("maxResults", String(maxResults));
      if (input.q && input.q.trim()) {
        listUrl.searchParams.set("q", input.q.trim());
      }
      if (input.pageToken && input.pageToken.trim()) {
        listUrl.searchParams.set("pageToken", input.pageToken.trim());
      }

      const listRes = await fetchWithTimeout(listUrl.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!listRes.ok) {
        throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to load Gmail messages.");
      }

      const listData = (await listRes.json()) as {
        messages?: Array<{ id: string; threadId: string }>;
        nextPageToken?: string;
      };
      const refs = listData.messages ?? [];
      if (refs.length === 0) {
        return { messages: [], next_page_token: null };
      }

      const summaries = await Promise.all(refs.map(async (ref) => {
        const metaUrl = `${GMAIL_API_BASE}/messages/${encodeURIComponent(ref.id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`;
        const metaRes = await fetchWithTimeout(metaUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!metaRes.ok) return null;
        const msg = (await metaRes.json()) as {
          id: string;
          threadId: string;
          snippet?: string;
          labelIds?: string[];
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
        messages: summaries.filter((item): item is BranchMailSummary => item !== null),
        next_page_token: listData.nextPageToken ?? null,
      };
    },

    async getMessage(input) {
      const { accessToken } = await getBranchAccessToken(input.branchId);
      const url = `${GMAIL_API_BASE}/messages/${encodeURIComponent(input.messageId)}?format=full`;
      const res = await fetchWithTimeout(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        throw new BranchGoogleMailError(res.status === 404 ? 404 : 503, "mail_unavailable", "Unable to load email.");
      }

      const msg = (await res.json()) as {
        id: string;
        threadId: string;
        labelIds?: string[];
        payload?: GmailPart & { headers?: Array<{ name?: string; value?: string }> };
      };
      const headers = msg.payload?.headers;
      const unread = Array.isArray(msg.labelIds) && msg.labelIds.includes("UNREAD");

      if (unread) {
        // Best-effort mark as read.
        void fetchWithTimeout(`${GMAIL_API_BASE}/messages/${encodeURIComponent(input.messageId)}/modify`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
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
        body_text: extractGmailBodyText(msg.payload),
        unread: false,
        attachments: extractGmailAttachments(msg.payload),
      };
    },

    async getAttachment(input) {
      const { accessToken } = await getBranchAccessToken(input.branchId);
      const url = `${GMAIL_API_BASE}/messages/${encodeURIComponent(input.messageId)}/attachments/${encodeURIComponent(input.attachmentId)}`;
      const res = await fetchWithTimeout(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        throw new BranchGoogleMailError(res.status === 404 ? 404 : 503, "mail_unavailable", "Unable to load attachment.");
      }
      const payload = (await res.json()) as { data?: string };
      if (!payload.data) {
        throw new BranchGoogleMailError(404, "mail_unavailable", "Attachment data is empty.");
      }
      return { data: Buffer.from(payload.data.replace(/-/g, "+").replace(/_/g, "/"), "base64") };
    },

    async sendMessage(input) {
      const { accessToken, googleEmail } = await getBranchAccessToken(input.branchId);
      const raw = buildRawRfc2822Email({
        from: googleEmail,
        to: input.to,
        cc: input.cc,
        subject: input.subject,
        body: input.body,
        inReplyTo: input.inReplyTo,
        attachments: input.attachments,
      });

      const bodyPayload: Record<string, string> = { raw };
      if (input.threadId && input.threadId.trim()) {
        bodyPayload.threadId = input.threadId.trim();
      }

      const res = await fetchWithTimeout(`${GMAIL_API_BASE}/messages/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(bodyPayload),
      });
      if (!res.ok) {
        throw new BranchGoogleMailError(503, "mail_unavailable", "Unable to send email through Gmail.");
      }

      const sent = (await res.json()) as { id?: string; threadId?: string };
      return {
        id: sent.id ?? "",
        thread_id: sent.threadId ?? "",
      };
    },
  };
}

export function createBranchGoogleMailService(
  supabaseUrl: string,
  secretKey: string,
  config: BranchGoogleOAuthConfig,
): BranchGoogleMailService {
  const store = createSupabaseBranchGoogleStore(supabaseUrl, secretKey);
  return createBranchGoogleMailServiceFromDeps(config, store);
}
