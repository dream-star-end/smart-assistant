/** OCV5-1438: exercise quota handoff on the real Cursor Sand route with isolated disk state. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import protobuf from "protobufjs";
import type { AccountRow } from "../account-pool/store.js";
import type { ModelPricing, PricingCache } from "../billing/pricing.js";
import type { ProxyIdentity } from "../auth/proxyIdentity.js";
import { createLogger } from "../logging/logger.js";
import { makeCursorExternalRoute } from "../http/proxy/cursorExternal.js";
import { openCursorExternalApiOutbox } from "../billing/cursorExternalApiOutbox.js";

const MODEL = "cursor-fable-5.1-high";
const quiet = createLogger({ level: "error", out: () => undefined });
const ROOT = path.resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const proto = protobuf.loadSync(path.join(ROOT, "packages/gateway/src/engine/cursorSandInference.proto"));
const streamResponse = proto.lookupType("aiserver.v1.InferenceStreamResponse");
function envelope(payload: Uint8Array, flags = 0): Buffer {
  const bytes = Buffer.alloc(5 + payload.length);
  bytes[0] = flags; bytes.writeUInt32BE(payload.length, 1); Buffer.from(payload).copy(bytes, 5);
  return bytes;
}
function frame(field: string, value: unknown): Buffer {
  return envelope(streamResponse.encode(streamResponse.fromObject({ [field]: value })).finish());
}
class TestResponse extends EventEmitter {
  statusCode = 200; headersSent = false; writableEnded = false;
  writableNeedDrain = false; destroyed = false; chunks: string[] = [];
  setHeader(): this { return this; }
  writeHead(status: number): this { this.statusCode = status; this.headersSent = true; return this; }
  write(chunk: string | Buffer): boolean { this.headersSent = true; this.chunks.push(String(chunk)); return true; }
  end(chunk?: string | Buffer): this {
    if (chunk !== undefined) this.chunks.push(String(chunk));
    this.headersSent = true; this.writableEnded = true; this.emit("close"); return this;
  }
}
const pricing: ModelPricing = {
  model_id: MODEL, display_name: "Fable", input_per_mtok: 1500n, output_per_mtok: 7500n,
  cache_read_per_mtok: 150n, cache_write_per_mtok: 1875n, multiplier: "1.000",
  enabled: true, sort_order: 0, visibility: "public", extra_system_prompt: null,
  default_effort: null, updated_at: new Date("2026-09-08T00:00:00Z"),
} as ModelPricing;

/** Run both attempts through the real per-account Sand encoder/translator. */
async function observeQuota(opts: {
  status?: number; first?: string; peer?: Partial<AccountRow>; rejectBoth?: boolean;
  abortDuringSelection?: boolean; failIntent?: boolean; sameCredential?: boolean; previous?: string; stream?: boolean
} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "cursor-external-quota-"));
  const box = await openCursorExternalApiOutbox({ directory: dir });
  const res = new TestResponse();
  const first = { id: 17n, provider: "cursor", group_id: 3n, runtime_channel: "v5", status: "active",
    cursor_sand_enabled: true, cursor_credential_kind: "api_key", cooldown_until: null,
    cursor_sand_usage_pct: 3, cursor_quota_class: "other_ok" } as AccountRow;
  const peer = { ...first, id: 18n, ...opts.peer };
  const admissions: string[] = [], sends: string[] = [], reports: string[] = [], intents: string[] = [];
  const charges: string[] = [], audits: string[] = [];
  const exhausted = '{"error":{"type":"quota_exhausted"}}';
  let reads = 0;
  const route = makeCursorExternalRoute({
    pgPool: {} as never, pricing: { get: () => pricing } as unknown as PricingCache, logger: quiet,
    outbox: { ...box, writeIntent: async record => {
      if (opts.failIntent && intents.length > 0) throw new Error("intent unavailable");
      intents.push(record.accountId);
      await box.writeIntent(record);
    } },
    listCursorAccounts: async () => {
      if (++reads === 1) return [first];
      if (opts.abortDuringSelection) res.emit("close");
      return [first, peer];
    },
    loadSnapshot: async id => ({ id, token: Buffer.from("crsr_fixture_" + (opts.sameCredential ? 17n : id)),
      credential_kind: "api_key", machine_id: null, refresh: null, expires_at: null }),
    readBalance: async () => 1_000_000n,
    reportAccountOutcome: async (id, outcome) => { reports.push(id + ":" + outcome.kind); },
    settle: async item => { charges.push(String(item.accountId)); return null; },
    recordMessageAudit: async item => { audits.push(String(item.accountId)); },
    fetchImpl: async (input, init) => {
      const auth = new Headers(init?.headers).get("authorization")!;
      if (String(input).endsWith("/auth/exchange_user_api_key")) {
        const id = auth.split("_").at(-1)!;
        admissions.push(id);
        return Response.json({ accessToken: "fixture-" + id });
      }
      assert.ok(String(input).endsWith("/aiserver.v1.InferenceService/Stream"));
      sends.push(auth);
      if (sends.length === 1 || opts.rejectBoth) {
        return new Response(opts.first ?? exhausted, { status: opts.status ?? 429 });
      }
      return new Response(Buffer.concat([
        frame("textPart", { text: "from-peer" }),
        frame("extendedUsage", { inputTokens: 44, outputTokens: 8 }),
        envelope(Buffer.from("{}"), 2),
      ]), { headers: { "content-type": "application/connect+proto" } });
    },
  });
  try {
    await route.handle({ req: { method: "POST", headers: {}, url: "/v1/messages" } as IncomingMessage,
      res: res as unknown as ServerResponse, requestId: "quota-handoff", uid: 3n,
      identity: { uid: 3n, containerId: null, apiKey: { id: 9n, creditLimit: null, spentCredits: 0n } } as ProxyIdentity,
      body: { model: MODEL, max_tokens: 64, stream: opts.stream ?? false, previous_response_id: opts.previous, messages: [{ role: "user", content: "synthetic" }] } as never,
      authorize: async () => {}, userLog: quiet });
    const ready = (await box.listBatch()).observations.filter(o => o.kind === "ready");
    return { account: ready.map(o => o.record.accountId), status: res.statusCode, wire: res.chunks.join(""),
      admissions, sends, reports, charges, audits, intents };
  } finally {
    await route.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("Cursor explicit quota: one alternate inference, one durable ready, debit and audit attributed to B", async () => {
  const r = await observeQuota();
  assert.deepEqual(r.sends, ["Bearer fixture-17", "Bearer fixture-18"]);
  assert.equal(r.status, 200);
  assert.match(r.wire, /from-peer/);
  assert.deepEqual(r.intents, ["17", "18"]);
  assert.deepEqual(r.reports, ["17:quota_exhausted"]);
  for (const rows of [r.account, r.charges, r.audits]) assert.deepEqual(rows, ["18"]);
});

test("Cursor replacement also exhausted: exactly two attempts and no third dispatch", async () => {
  const r = await observeQuota({ rejectBoth: true });
  assert.equal(r.status, 429);
  assert.deepEqual(r.admissions, ["17", "18"]);
  assert.deepEqual(r.reports, ["17:quota_exhausted", "18:quota_exhausted"]);
  assert.deepEqual(r.audits, ["18"]);
});

test("Cursor never retries generic rate limits, crossed pools, unavailable peers, abort, or failed outbox", async () => {
  for (const opts of [{ first: '{"error":{"type":"rate_limited"}}' }, { first: 'quota reached' },
    { peer: { group_id: 4n } }, { peer: { runtime_channel: "v3" as const } },
    { peer: { cursor_sand_access_state: "SAND_ACCESS_STATE_BLOCKED" } },
    { peer: { cursor_sand_usage_pct: 100 } }, { peer: { cursor_sand_enabled: false } },
    { previous: "old-state" }, { sameCredential: true }, { abortDuringSelection: true }, { failIntent: true }]) {
    const r = await observeQuota(opts);
    assert.deepEqual(r.admissions, ["17"]);
    assert.equal(r.status, 429);
    assert.deepEqual(r.audits, ["17"]);
  }
});

test("Cursor streaming 402 before headers may switch; generic 402 never switches", async () => {
  const ok = await observeQuota({ stream: true, status: 402 });
  assert.equal(ok.status, 200);
  assert.equal(ok.wire.split("event: message_stop").length - 1, 1);
  assert.deepEqual(ok.charges, ["18"]);
  const denied = await observeQuota({ stream: true, status: 402, first: "Payment Required" });
  assert.equal(denied.status, 402);
  assert.deepEqual(denied.admissions, ["17"]);
});
