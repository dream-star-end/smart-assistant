/**
 * OCV5-424 — /api/admin/pools: every service pool (subscription accounts and API
 * keys) under the one shared scheduling policy.
 *
 *   GET   /api/admin/pools                        all pools, members, policy constants
 *   POST  /api/admin/pools/keys                   {service, api_key, label?, tier?, weight?} add an API key
 *   PATCH /api/admin/pools/keys/:id               {status: 'active'|'disabled'}  admin enable/disable
 *
 * Reads: requireAdmin. Writes: requireAdminVerifyDb + admin_audit. No credential is
 * ever returned: API keys show a fingerprint prefix and the last 4 characters.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { writeAdminAuditBestEffort } from "../../admin/audit.js";
import { requireAdmin, requireAdminVerifyDb } from "../../admin/requireAdmin.js";
import { API_KEY_SERVICE_RE, setApiKeyAdminStatus, upsertApiKey } from "../../account-pool/apiKeyPool.js";
import { AUDIO_POOL } from "../../media-studio/orchestrator/googleAudio.js";
import { GEMINI_PLATFORM_POOL_SERVICE } from "../../gemini/geminiPlatformKey.js";
import { OPENAI_PLATFORM_POOL_SERVICE } from "../../openai/openAiPlatformKey.js";
import { DEFAULT_POLICY } from "../../account-pool/policy/decide.js";
import { listPoolAdapters, type PoolMemberView } from "../../account-pool/policy/registry.js";
import { affinityCounts } from "../../account-pool/policy/affinity.js";
import { FlowError } from "../../flow/protocol.js";
import { verifyMusic } from "../../flow/music.js";
import { validSlot, verifyMusicLogin } from "../../flow/servicePool.js";
import { collectBoxClaude } from "./boxClaudePool.js";
import { STATIC_PROVIDER_META } from "../proxy/staticProviderMeta.js";
import type { CommercialHttpDeps, RequestContext } from "../handlers.js";
import { HttpError, readJsonBody, sendJson } from "../util.js";

/** Services that take API keys in pool_api_keys. */
export function apiKeyServices(audio = false): string[] {
  return [
    "claude",
    "gemini",
    ...(audio ? [AUDIO_POOL] : []),
    GEMINI_PLATFORM_POOL_SERVICE,
    OPENAI_PLATFORM_POOL_SERVICE,
    "openai",
    "zcode",
    "anthropic",
    ...Object.keys(STATIC_PROVIDER_META),
  ];
}

/** Display order of the pools on the admin page. */
const SERVICE_ORDER = [
  "claude",
  "codex",
  "grok",
  "box",
  "gemini",
  GEMINI_PLATFORM_POOL_SERVICE,
  OPENAI_PLATFORM_POOL_SERVICE,
  "openai",
];

export interface PoolView {
  service: string;
  accepts_api_keys: boolean;
  members: PoolMemberView[];
  counts: { active: number; cooldown: number; disabled: number; total: number };
}

/** Affinity key a member's bindings live under (policy/affinity callers). */
function affinityServiceOf(m: PoolMemberView): string {
  if (m.memberKind === "api_key") return `apikey:${m.service}`;
  if (m.memberKind === "account" && m.service === "gemini") return "antigravity";
  return m.service;
}

export async function collectPools(audio = false): Promise<PoolView[]> {
  const members: PoolMemberView[] = [];
  for (const adapter of listPoolAdapters()) {
    if (adapter.listMembers) members.push(...(await adapter.listMembers()));
  }
  // OCV5-424 user affinity: live bound users per member (shown as "绑定 N 人").
  try {
    const bound = await affinityCounts();
    for (const m of members) {
      const n = bound.get(`${affinityServiceOf(m)}:${m.memberKind}:${m.id}`);
      if (n !== undefined) m.hints = { ...m.hints, bound_users: n };
    }
  } catch {
    /* counts are informational */
  }
  const keyServices = new Set(apiKeyServices(audio));
  const services = new Set<string>([...SERVICE_ORDER, ...keyServices, ...members.map((m) => m.service)]);
  const order = (s: string): number => {
    const i = SERVICE_ORDER.indexOf(s);
    return i === -1 ? SERVICE_ORDER.length : i;
  };
  return [...services].filter(s=>audio || s!==AUDIO_POOL)
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((service) => {
      const list = members.filter((m) => m.service === service);
      const count = (st: string): number => list.filter((m) => m.status === st).length;
      return {
        service,
        accepts_api_keys: keyServices.has(service),
        members: list,
        counts: {
          active: count("active"),
          cooldown: count("cooldown"),
          disabled: list.filter((m) => m.status === "disabled" || m.status === "banned").length,
          total: list.length,
        },
      };
    });
}

function policySummary() {
  return {
    fail_threshold: DEFAULT_POLICY.failThreshold,
    rate_limit_ms: [DEFAULT_POLICY.rateLimitMinMs, DEFAULT_POLICY.rateLimitMaxMs],
    auth_backoff_ms: [DEFAULT_POLICY.authBaseMs, DEFAULT_POLICY.authMaxMs],
    credential_backoff_ms: [DEFAULT_POLICY.credentialBaseMs, DEFAULT_POLICY.credentialMaxMs],
    upstream_backoff_ms: [DEFAULT_POLICY.upstreamBaseMs, DEFAULT_POLICY.upstreamMaxMs],
    quota_default_ms: DEFAULT_POLICY.quotaDefaultMs,
  };
}

function isGoogleAudioPoolEnabled(deps: CommercialHttpDeps): boolean {
  return Boolean(deps.flowHub?.poolView() || deps.studioCreativeEnabled || deps.studio?.creative);
}

export async function handleAdminPoolsList(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await requireAdmin(req, deps.jwtSecret);
  const flow = deps.flowHub?.poolView() ?? null;
  const audioEnabled = Boolean(flow || deps.studioCreativeEnabled || deps.studio?.creative);
  const [pools, boxClaude] = await Promise.all([collectPools(audioEnabled), collectBoxClaude().catch(() => null)]);
  sendJson(res, 200, { pools, policy: policySummary(), box_claude: boxClaude, ...(flow ? { google_flow: flow } : {}) });
}

// Bind each mutation to its freshly verified administrator. Project request metadata
// only at the existing post-success audit sites (including no audit on login probes).
async function authorizePoolMutation(
  req: IncomingMessage,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
) {
  const admin = await requireAdminVerifyDb(req, deps.jwtSecret);
  return () => ({ adminId: admin.id, ip: ctx.clientIp, userAgent: ctx.userAgent });
}

export async function handleAdminFlowPoolPatch(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const auditActor = await authorizePoolMutation(req, ctx, deps);
  if (!deps.flowHub?.poolView()) {
    throw new HttpError(403, "FORBIDDEN", "当前实例未启用 Flow 服务账号池");
  }
  const body = (await readJsonBody(req)) as { slot?: unknown; active?: unknown; channel?: unknown; action?: unknown } | null;
  // Read-only, even when the matching video slot is busy. No configurePool,
  // queue mutation, credential transfer or generation on this branch.
  if (body?.action === "verify-music-login") {
    if (!validSlot(body.slot) || Object.keys(body).some(k => k !== "slot" && k !== "action")) {
      throw new HttpError(400, "VALIDATION", "只接受服务账号编号和音乐登录验证操作");
    }
    const member = deps.flowHub.poolView()?.members.find(m => m.slot === body.slot);
    if (!member || member.status === "empty") throw new HttpError(404, "FLOW_SLOT_MISSING", "服务账号不存在");
    const result = await verifyMusicLogin(body.slot, deps.flowHub.poolContainer);
    if (result === null) {
      throw new HttpError(409, "FLOW_MUSIC_WINDOW", "暂时无法读取音乐专窗。若其他标签页正在接管，请在该页点「仅交还」后重试，无需退出账号。");
    }
    if (!result) {
      throw new HttpError(409, "FLOW_MUSIC_LOGIN", "还未识别到音乐创作页。请等 Flow Music 加载完成后再验证；若页面提示登录，再登录账号。");
    }
    sendJson(res, 200, result);
    return;
  }
  if (!validSlot(body?.slot) || typeof body?.active !== "boolean" ||
      (body.channel !== undefined && body.channel !== "music") ||
      Object.keys(body).some((k) => k !== "slot" && k !== "active" && k !== "channel")) {
    throw new HttpError(400, "VALIDATION", "只接受服务账号编号和启停状态");
  }
  try {
    const before = deps.flowHub.poolView()?.members.find((m) => m.slot === body.slot);
    const poolContainer = deps.flowHub.poolContainer;
    const view = body.channel === "music"
      ? await deps.flowHub.configureMusic(body.slot, body.active, (slot) => verifyMusic(slot, poolContainer))
      : await deps.flowHub.configurePool(body.slot, body.active);
    await writeAdminAuditBestEffort(
      auditActor(),
      "flow_pool.patch", "flow_pool:" + body.slot, { status: before?.status, music: before?.music }, { active: body.active, channel: body.channel ?? "flow" },
    );
    sendJson(res, 200, view);
  } catch (err) {
    if (err instanceof FlowError) throw new HttpError(err.status, err.code, err.message);
    throw err;
  }
}

export async function handleAdminPoolKeyCreate(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const auditActor = await authorizePoolMutation(req, ctx, deps);
  const body = (await readJsonBody(req)) as {
    service?: unknown;
    api_key?: unknown;
    label?: unknown;
    tier?: unknown;
    weight?: unknown;
  } | null;
  const service = typeof body?.service === "string" ? body.service.trim() : "";
  if (!API_KEY_SERVICE_RE.test(service) || !apiKeyServices(isGoogleAudioPoolEnabled(deps)).includes(service)) {
    throw new HttpError(400, "VALIDATION", "service does not take API keys");
  }
  if (typeof body?.api_key !== "string") throw new HttpError(400, "VALIDATION", "api_key required");
  const label = typeof body.label === "string" ? body.label : "";
  const tier = body.tier === undefined ? undefined : Number(body.tier);
  const weight = body.weight === undefined ? undefined : Number(body.weight);
  if (tier !== undefined && !(Number.isInteger(tier) && tier >= 0 && tier <= 9)) {
    throw new HttpError(400, "VALIDATION", "tier must be 0-9");
  }
  if (weight !== undefined && !(Number.isInteger(weight) && weight >= 1 && weight <= 1000)) {
    throw new HttpError(400, "VALIDATION", "weight must be 1-1000");
  }
  let created: { id: string; created: boolean };
  try {
    created = await upsertApiKey({ service, apiKey: body.api_key, label, source: "admin", tier, weight });
  } catch (err) {
    if (err instanceof RangeError) throw new HttpError(400, "VALIDATION", err.message);
    throw err;
  }
  await writeAdminAuditBestEffort(
    auditActor(),
    "pool_key.create",
    `pool_key:${created.id}`,
    null,
    { service, label, tier: tier ?? null, weight: weight ?? null, created: created.created },
  );
  sendJson(res, created.created ? 201 : 200, { id: created.id, created: created.created });
}

export async function handleAdminPoolKeyPatch(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const auditActor = await authorizePoolMutation(req, ctx, deps);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const m = /^\/api\/admin\/pools\/keys\/([1-9][0-9]{0,18})$/.exec(url.pathname);
  if (!m) throw new HttpError(404, "NOT_FOUND", "not found");
  const body = (await readJsonBody(req)) as { status?: unknown } | null;
  if (body?.status !== "active" && body?.status !== "disabled") {
    throw new HttpError(400, "VALIDATION", "status must be active or disabled");
  }
  const row = await setApiKeyAdminStatus(m[1], body.status, isGoogleAudioPoolEnabled(deps) ? undefined : AUDIO_POOL);
  if (!row) throw new HttpError(404, "NOT_FOUND", "key not found");
  await writeAdminAuditBestEffort(
    auditActor(),
    "pool_key.patch",
    `pool_key:${row.id}`,
    null,
    { status: row.status, service: row.service },
  );
  sendJson(res, 200, { id: row.id, status: row.status });
}
