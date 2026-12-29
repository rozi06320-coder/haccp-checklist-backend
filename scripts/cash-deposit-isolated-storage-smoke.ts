// Run only against a freshly reset local Supabase stack. Never accepts a remote API URL.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { createCashDepositService } from "../src/backend/cash-deposit";

const apiUrl = process.env.SUPABASE_URL ?? "";
const secretKey = process.env.SUPABASE_SECRET_KEY ?? "";
const container = process.env.SUPABASE_DB_CONTAINER ?? "";
assert.ok(apiUrl, "SUPABASE_URL is required");
const parsedUrl = new URL(apiUrl);
assert.ok(["127.0.0.1", "localhost"].includes(parsedUrl.hostname), "A local API URL is required");
assert.equal(parsedUrl.port, "54321", "The configured local Supabase API port is required");
assert.equal(container, "supabase_db_haccp-and-daily-checklist", "The configured local Supabase DB container is required");
assert.ok(secretKey.length > 20, "A local service-role key is required");

function sql(query: string) {
  return execFileSync("docker", ["exec", "-i", container, "psql", "-U", "postgres", "-d", "postgres", "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1"], {
    input: query, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

async function main() {
const actor = randomUUID(), manager = randomUUID(), outsider = randomUUID();
const organization = randomUUID(), branch = randomUUID();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const [salesDate, depositDate] = sql("select (private.phase4a_business_date('Asia/Riyadh')-1)::text,private.phase4a_business_date('Asia/Riyadh')::text;").split("|");
assert.ok(salesDate && depositDate);

sql(`
insert into auth.users(instance_id,id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
values
('00000000-0000-0000-0000-000000000000','${actor}','authenticated','authenticated','deposit-smoke-${suffix}-actor@example.invalid','{}','{}',now(),now()),
('00000000-0000-0000-0000-000000000000','${manager}','authenticated','authenticated','deposit-smoke-${suffix}-manager@example.invalid','{}','{}',now(),now()),
('00000000-0000-0000-0000-000000000000','${outsider}','authenticated','authenticated','deposit-smoke-${suffix}-outsider@example.invalid','{}','{}',now(),now());
update public.profiles set full_name='Local Deposit Smoke',must_change_password=false where id in ('${actor}','${manager}','${outsider}');
insert into public.organizations(id,name,slug) values ('${organization}','Local Deposit Smoke','deposit-smoke-${suffix}');
insert into public.branches(id,organization_id,name,code,timezone,country_code)
values ('${branch}','${organization}','Local Deposit Branch','D${suffix.toUpperCase()}','Asia/Riyadh','SA');
insert into public.branch_memberships(branch_id,user_id,role) values ('${branch}','${actor}','branch_manager');
insert into public.organization_memberships(organization_id,user_id,role) values ('${organization}','${manager}','organization_manager');
select public.save_sales_tracking_draft('${actor}','${branch}','${salesDate}',0,'closing_shift',
 '[{"entry_date":"${salesDate}","actual_cash":"10.25","actual_credit":"0","pos_cash":"10.25","pos_credit":"0","online_delivery":"0"}]',
 '[{"entry_date":"${salesDate}","remaining_cash":"999","denom_1":1}]');
select public.submit_sales_tracking('${actor}','${branch}','${salesDate}',1,'${randomUUID()}',repeat('a',64));
`);

const service = createCashDepositService(apiUrl, secretKey);
const client = createClient(apiUrl, secretKey, { auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false } });
const preview = await service.preview({ actorUserId: actor, branchId: branch, from: salesDate, to: salesDate });
assert.equal(preview.required_cash_sar, "10.25");
const absentBatch = randomUUID(), absentEvidence = randomUUID();
const absentPath = `${organization}/${branch}/cash-deposits/${absentBatch}/${absentEvidence}.png`;
const absent = await client.rpc("submit_branch_cash_deposit", {
  actor_user_id: actor, target_branch_id: branch, sales_date_from: salesDate, sales_date_to: salesDate,
  actual_deposit_date: depositDate, batch_id: absentBatch, idempotency_key: randomUUID(),
  preview_token: preview.preview_token,
  evidence_metadata: { id: absentEvidence, storage_path: absentPath, mime_type: "image/png", size_bytes: 100, original_filename: "smoke.png" },
});
assert.equal(absent.error?.code, "22023");
assert.equal(absent.error?.message, "cash deposit evidence object missing or metadata mismatch");
assert.equal(sql(`select count(*) from public.cash_deposit_batches where branch_id='${branch}';`), "0");

const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
const submission = { actorUserId: actor, branchId: branch, from: salesDate, to: salesDate,
  actualDepositDate: depositDate, previewToken: preview.preview_token, idempotencyKey: randomUUID(),
  bytes, declaredMime: "image/png", originalFilename: "smoke.png" };
const first = await service.submit(submission);
assert.equal(first.idempotent_replay, false);
assert.equal(first.amount_sar, "10.25");
const replay = await service.submit(submission);
assert.equal(replay.idempotent_replay, true);
assert.equal(replay.batch_id, first.batch_id);
const concurrent = await Promise.all([service.submit(submission), service.submit(submission)]);
assert.ok(concurrent.every(row => row.idempotent_replay && row.batch_id === first.batch_id));
assert.equal(sql(`select count(*) from public.cash_deposit_batches where branch_id='${branch}';`), "1");
assert.equal(sql(`select count(*) from public.cash_deposit_evidence where batch_id='${first.batch_id}';`), "1");
assert.equal(sql(`select o.metadata->>'mimetype',o.metadata->>'size' from storage.objects o join public.cash_deposit_evidence e on e.storage_path=o.name where e.batch_id='${first.batch_id}';`), `image/png|${bytes.length}`);
const evidence = await client.rpc("get_cash_deposit_evidence", { actor_user_id: actor, target_batch_id: first.batch_id });
assert.equal(evidence.error, null);
const removal = await client.storage.from("cash-deposit-evidence").remove([(evidence.data as { storage_path: string }).storage_path]);
assert.ok(removal.error, "Recorded evidence must be protected against Storage deletion");

const supervisorUrl = await service.signedEvidence(actor, first.batch_id, { branchId: branch });
const managerUrl = await service.signedEvidence(manager, first.batch_id, { organizationId: organization });
assert.equal(supervisorUrl.expires_in_seconds, 60);
assert.equal(managerUrl.expires_in_seconds, 60);
await assert.rejects(service.signedEvidence(outsider, first.batch_id, { organizationId: organization }));
const download = await fetch(supervisorUrl.signed_url);
assert.equal(download.status, 200);
assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
const protectedEvidence = sql(`select count(*) from public.cash_deposit_evidence e join storage.objects o on o.name=e.storage_path and o.bucket_id=e.bucket_id where e.batch_id='${first.batch_id}';`);
assert.equal(protectedEvidence, "1");
await new Promise(resolve => setTimeout(resolve, 65_000));
assert.equal((await fetch(supervisorUrl.signed_url)).ok, false);
console.log("PASS: absent-object RPC rejected with no deposit; Storage upload, exact amount, replay, concurrent retry, scoped signed URLs, download, metadata, and 60-second expiry verified in local Supabase.");
}

void main().catch(error => {
  console.error("Isolated Cash Deposit Storage smoke failed", error);
  process.exitCode = 1;
});
