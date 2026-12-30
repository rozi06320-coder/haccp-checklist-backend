import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadBackendConfig } from "./config";
import {
  buildRawRfc2822Email,
  createBranchGoogleMailServiceFromDeps,
  decryptRefreshToken,
  encryptRefreshToken,
  extractGmailBodyText,
  signOAuthState,
  verifyOAuthState,
  type BranchGoogleStore,
} from "./branch-google-mail";

const SECRET = "test-secret-012345678901234567890123456789";

describe("Branch Google Mail crypto & email helpers", () => {
  it("encrypts and decrypts refresh tokens with AES-256-GCM", () => {
    const plain = "1//0gTestRefreshTokenValue1234567890";
    const encrypted = encryptRefreshToken(plain, SECRET);
    assert.ok(encrypted.startsWith("v1:"));
    assert.notEqual(encrypted, plain);
    assert.equal(decryptRefreshToken(encrypted, SECRET), plain);
  });

  it("signs and verifies OAuth state and rejects tampering or expiry", () => {
    const payload = {
      branchId: "11111111-1111-4111-8111-111111111111",
      organizationId: "22222222-2222-4222-8222-222222222222",
      actorUserId: "33333333-3333-4333-8333-333333333333",
      exp: 2_000_000,
      nonce: "abcdef123456",
    };
    const signed = signOAuthState(payload, SECRET);
    assert.deepEqual(verifyOAuthState(signed, SECRET, 1_000_000), payload);
    assert.throws(() => verifyOAuthState(`${signed}x`, SECRET, 1_000_000));
    assert.throws(() => verifyOAuthState(signed, SECRET, 3_000_000));
  });

  it("builds RFC2822 raw email safely stripping header newlines and extracts plain text body", () => {
    const raw = buildRawRfc2822Email({
      from: "suwaidi@gmail.com",
      to: "malqa@gmail.com\r\nBcc: evil@example.com",
      subject: "Stock transfer",
      body: "Halo tim Malqa,\nMohon konfirmasi stok.",
    });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    assert.ok(decoded.includes("From: suwaidi@gmail.com"));
    assert.ok(!decoded.includes("\r\nBcc: evil@example.com"));

    const extracted = extractGmailBodyText({
      mimeType: "multipart/alternative",
      parts: [
        {
          mimeType: "text/plain",
          body: { data: Buffer.from("Hello branch!", "utf8").toString("base64url") },
        },
      ],
    });
    assert.equal(extracted, "Hello branch!");
  });
});

describe("Branch Google Mail service lifecycle", () => {
  it("completes OAuth callback, lists inbox, reads message, and sends email", async () => {
    let savedConn: {
      branchId: string;
      organizationId: string;
      googleEmail: string;
      refreshTokenCiphertext: string;
      connectedAt: string;
    } | null = null;

    const store: BranchGoogleStore = {
      async getBranchOrganization(branchId) {
        return { organizationId: "22222222-2222-4222-8222-222222222222", branchName: `Branch ${branchId}` };
      },
      async getConnection() {
        return savedConn;
      },
      async upsertConnection(input) {
        savedConn = {
          branchId: input.branchId,
          organizationId: input.organizationId,
          googleEmail: input.googleEmail,
          refreshTokenCiphertext: input.refreshTokenCiphertext,
          connectedAt: "2026-12-30T17:00:00Z",
        };
      },
      async deleteConnection() {
        savedConn = null;
      },
      async listOrganizationDirectory() {
        return [
          { branch_id: "99999999-9999-4999-8999-999999999999", branch_name: "Molt - Malqa", google_email: "molt.malqa@gmail.com" },
        ];
      },
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({
          access_token: "ya29.test_access",
          refresh_token: "1//0gtest_refresh",
          scope: "openid email https://www.googleapis.com/auth/gmail.send",
          expires_in: 3600,
        }), { status: 200 });
      }
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") {
        return new Response(JSON.stringify({
          email: "TripleS.Suwaidi@gmail.com",
          sub: "google-sub-123",
        }), { status: 200 });
      }
      if (url.includes("/gmail/v1/users/me/messages?")) {
        return new Response(JSON.stringify({
          messages: [{ id: "msg_1", threadId: "thr_1" }],
        }), { status: 200 });
      }
      if (url.includes("/gmail/v1/users/me/messages/msg_1?format=metadata")) {
        return new Response(JSON.stringify({
          id: "msg_1",
          threadId: "thr_1",
          snippet: "Need buns transfer",
          labelIds: ["INBOX", "UNREAD"],
          payload: {
            headers: [
              { name: "From", value: "molt.malqa@gmail.com" },
              { name: "To", value: "triples.suwaidi@gmail.com" },
              { name: "Subject", value: "Transfer request" },
              { name: "Date", value: "Wed, 30 Dec 2026 17:00:00 +0300" },
            ],
          },
        }), { status: 200 });
      }
      if (url.includes("/gmail/v1/users/me/messages/msg_1?format=full")) {
        return new Response(JSON.stringify({
          id: "msg_1",
          threadId: "thr_1",
          labelIds: ["INBOX", "UNREAD"],
          payload: {
            mimeType: "text/plain",
            headers: [
              { name: "Message-ID", value: "<abc@mail.gmail.com>" },
              { name: "From", value: "molt.malqa@gmail.com" },
              { name: "To", value: "triples.suwaidi@gmail.com" },
              { name: "Subject", value: "Transfer request" },
              { name: "Date", value: "Wed, 30 Dec 2026 17:00:00 +0300" },
            ],
            body: { data: Buffer.from("Can you send 2 trays?", "utf8").toString("base64url") },
          },
        }), { status: 200 });
      }
      if (url.includes("/gmail/v1/users/me/messages/msg_1/modify")) {
        return new Response(JSON.stringify({ id: "msg_1" }), { status: 200 });
      }
      if (url.endsWith("/gmail/v1/users/me/messages/send") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "msg_sent_1", threadId: "thr_1" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const service = createBranchGoogleMailServiceFromDeps({
      clientId: "client-id-123456",
      clientSecret: "client-secret-123456",
      redirectUri: "https://api.example.com/api/v1/google/oauth/callback",
      frontendOrigin: "https://app.example.com",
      encryptionSecret: SECRET,
    }, store, mockFetch);

    const branchId = "11111111-1111-4111-8111-111111111111";
    const { auth_url } = await service.createConnectUrl({
      branchId,
      actorUserId: "33333333-3333-4333-8333-333333333333",
    });
    const state = new URL(auth_url).searchParams.get("state")!;
    assert.ok(state);

    const cb = await service.handleOAuthCallback({ code: "code-123", state });
    assert.equal(cb.redirectUrl, "https://app.example.com/branch-manager?view=mail&google_connected=1");

    const status = await service.getStatus(branchId);
    assert.equal(status.connected, true);
    assert.equal(status.google_email, "triples.suwaidi@gmail.com");
    assert.equal(status.directory.length, 1);

    const list = await service.listMessages({ branchId, folder: "INBOX" });
    assert.equal(list.messages.length, 1);
    assert.equal(list.messages[0].subject, "Transfer request");

    const detail = await service.getMessage({ branchId, messageId: "msg_1" });
    assert.equal(detail.body_text, "Can you send 2 trays?");

    const sent = await service.sendMessage({
      branchId,
      to: "molt.malqa@gmail.com",
      subject: "Re: Transfer request",
      body: "Sure, sending now!",
      threadId: "thr_1",
      inReplyTo: detail.message_id_header ?? undefined,
    });
    assert.equal(sent.id, "msg_sent_1");
  });
});

describe("Branch Google Workspace config validation", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "pub-key",
    SUPABASE_SECRET_KEY: "secret-key",
    DAILY_AUDIT_GRANT_SECRET: SECRET,
  };

  it("defaults BRANCH_GOOGLE_WORKSPACE_ENABLED to false", () => {
    const config = loadBackendConfig(baseEnv);
    assert.equal(config.branchGoogleWorkspaceEnabled, false);
  });

  it("requires OAuth env vars when BRANCH_GOOGLE_WORKSPACE_ENABLED=true", () => {
    assert.throws(() => loadBackendConfig({
      ...baseEnv,
      BRANCH_GOOGLE_WORKSPACE_ENABLED: "true",
    }));
  });
});
