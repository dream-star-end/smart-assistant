/**
 * V3 CC 外接 plan Phase 2 — ApiKeyIdentityStrategy。
 *
 * 见 docs/V3_CC_EXTERNAL_ENDPOINT_PLAN_2026-05-18.md §3.2.3 / §4 / §7。
 *
 * 这是 `IdentityStrategy` 的第二个实现(容器 strategy 之外):
 *   - resolve:解析 Bearer `oc-cc.<prefix>.<secret>` → repo.findByPrefix
 *     → timing-safe hash 比对 → bump last_used_at(5min in-process 节流)
 *     → 返 `{ uid, containerId: null }`
 *   - authorize:**直接复用** `authorizeProxyIdentity`,确保两 strategy 的
 *     模型授权语义不分裂(plan §3.2.3 / Phase 2 Codex 反馈)
 *
 * 不变量(plan §4):
 *   #2 撤销立即生效  — repo.findByPrefix 过滤 revoked → strategy 见 null 直接抛
 *   #4 timing-safe   — crypto.timingSafeEqual,不用 === / Buffer.compare
 *   #6 不调 recordHostRequest — 本 strategy 根本不持该 dep(Phase 3 wiring 锁)
 *   #7(first half)invalid/revoked → IdentityError,不引入任何账务副作用
 *      (副作用 spy 在 Phase 3 integ test 锁)
 *
 * 错误码体系(三个 server-side code,handler 统一映射 401):
 *   MISSING_API_KEY     — 无 Authorization 头 / 空 token
 *   BAD_API_KEY_FORMAT  — 头存在但不匹配 `oc-cc.<8 base36>.<48 hex>`
 *   API_KEY_INVALID     — 格式 OK 但 prefix 不存在 / 已撤销 / secret 错
 *                         三种情况合并成单一错误码,防 enumeration attack
 *                         (攻击者无法靠错误码区分 "prefix 是否存在")。
 *                         子因写进 `IdentityError.message`(handler 当前只记
 *                         errcode,不外泄 message);如未来 ops 需要看 prefix,
 *                         由 handler 决定是否记录,本 strategy 不擅自扩大契约。
 *
 * Phase 6 临时门控 — admin-only rollout(Layer 2,见 plan §3.4):
 *   secret 验对后,fetch 该 uid 的 authz role;非 admin → 同一 API_KEY_INVALID
 *   错误码(与 unknown/revoked/secret-mismatch 同型,anti-enumeration 一致 ——
 *   攻击者拿合法 user-role 的 key 试探时无法靠错误码区分 "key 不存在 / 已撤销 /
 *   非 admin")。这是 Layer 1(管理面 403 ADMIN_ONLY)的兜底:即使 DB 残留 user
 *   role 的 key(SQL 直插 / 历史数据 / 未来 staff 协助创建),strategy 仍拒。
 *   去 gate 时整段 `admin gate` 注释包裹的代码删除即可,无外部 API 变化。
 */

import type { IncomingMessage } from "node:http";
import { timingSafeEqual } from "node:crypto";

import {
  IdentityError,
  type IdentityStrategy,
  type ProxyIdentity,
  authorizeProxyIdentity,
} from "./proxyIdentity.js";
import { type ApiKeyRepo, hashApiKeySecret } from "./apiKeyRepo.js";
import { isDeveloperApiPublic } from "./developerApiPolicy.js";
import type { PricingCache } from "../billing/pricing.js";
import type { Logger } from "../logging/logger.js";
import type { UserModelAuthzLoader } from "./userModelAuthz.js";

/** 5 分钟。SSE 长连接 + 频繁 /v1/messages 高峰下,这是 last_used_at 节流窗口。 */
const TOUCH_THROTTLE_MS = 5 * 60 * 1000;

/** Per-key LRU 上限。单进程上限 1k key 内存占用 ~80KB,远小于 OOM 阈值。 */
const TOUCH_LRU_CAP = 1000;

export interface ApiKeyIdentityStrategyDeps {
  /** user_api_keys 存取(见 auth/apiKeyRepo.ts) */
  repo: ApiKeyRepo;
  /** 价格表 — 共享 authz 用 */
  pricing: PricingCache;
  /** 服务端权威源 role + grants */
  loadUserModelAuthz: UserModelAuthzLoader;
  /**
   * `touchLastUsed` 失败时的 best-effort 日志。
   * Production 注入 strategy 装配处 logger;测试可注入 spy / no-op。
   * `Pick<Logger, "warn">` —— 我们只需要 warn,贴仓内 Logger 风格(Phase 2 Codex NIT 采纳)。
   */
  logger?: Pick<Logger, "warn">;
  /**
   * **测试 seam**:覆写当前时间戳源,用于验证 5min 节流逻辑与 expiresAt 检查。
   * Production 不传,默认 `() => Date.now()`。
   */
  now?: () => number;
  /**
   * OCV5-1117: 是否对普通已登录用户开放 Developer API。
   * 未传时走 `isDeveloperApiPublic()`（selfhost 默认 true，commercial 默认 false，env 可覆盖）。
   */
  isDeveloperApiPublic?: () => boolean;
  /**
   * 是否执行 legacy `^claude-cli/` UA 门控。OCV5-1117 起默认 false（开放所有标准 SDK / CLI / curl）。
   */
  enforceUserAgent?: boolean;
}

/**
 * 解析 `sk-oc.<prefix>.<secret>` 或历史 `oc-cc.<prefix>.<secret>` token。
 *
 * 严格语法:
 *   - 可选 `Bearer ` 前缀(大小写不敏感)
 *   - `sk-oc.` 或 legacy `oc-cc.` 前缀
 *   - prefix = 8 字符 lowercase base36 `[0-9a-z]{8}`
 *   - secret = 48 hex 字符(24 字节 raw,熵 192-bit)
 */
function parseApiKeyToken(raw: string | undefined): {
  keyPrefix: string;
  secretHex: string;
} {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new IdentityError("MISSING_API_KEY", "missing api key");
  }
  const s = raw.trim();
  const trimmed = /^Bearer(?:\s+|$)/i.test(s) ? s.slice(6).trim() : s;
  if (trimmed.length === 0) {
    throw new IdentityError("MISSING_API_KEY", "missing api key");
  }
  const m = /^(?:sk-oc|oc-cc)\.([0-9a-z]{8})\.([0-9a-f]{48})$/.exec(trimmed);
  if (!m) {
    throw new IdentityError(
      "BAD_API_KEY_FORMAT",
      "token does not match sk-oc.<prefix>.<secret> or oc-cc.<prefix>.<secret>",
    );
  }
  return { keyPrefix: m[1]!, secretHex: m[2]! };
}

/** 只看"像不像本站 key"的宽松形态判断,用于多凭据载体之间的择优,不替代严格 parse。 */
const OC_KEY_SHAPE_RE = /^(?:Bearer\s+)?(?:sk-oc|oc-cc)\./i;

function extractQueryKey(reqUrl: string | undefined): string | undefined {
  if (!reqUrl || !reqUrl.includes("?")) return undefined;
  try {
    const u = new URL(reqUrl, "http://x.invalid");
    const k = u.searchParams.get("key");
    return k && k.trim().length > 0 ? k.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从入站请求提取 API key 凭据串，支持 4 种标准载体（绝不记录明文 key）：
 *   1. `Authorization: Bearer <key>` — OpenAI / Anthropic SDK
 *   2. `x-api-key: <key>`            — Anthropic SDK / Claude Code
 *   3. `x-goog-api-key: <key>`       — Google Gemini SDK
 *   4. `?key=<key>` query 参数       — Google Gemini REST 约定
 *
 * 多载体同时存在时，优先选择形态匹配 `/^(?:Bearer\s+)?(?:sk-oc|oc-cc)\./i` 的凭据；
 * 都匹配或都不匹配时按上述顺序取首个非空项。
 */
export function apiKeyCredentialFromHeaders(req: IncomingMessage): string | undefined {
  const candidates: string[] = [];
  const pushStr = (raw: string | string[] | undefined): void => {
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (typeof val === "string" && val.trim().length > 0) {
      candidates.push(val);
    }
  };
  pushStr(req.headers.authorization);
  pushStr(req.headers["x-api-key"]);
  pushStr(req.headers["x-goog-api-key"]);
  const queryKey = extractQueryKey(req.url);
  if (queryKey !== undefined) {
    candidates.push(queryKey);
  }
  if (candidates.length === 0) return undefined;
  for (const c of candidates) {
    if (OC_KEY_SHAPE_RE.test(c.trim())) return c;
  }
  return candidates[0];
}

export interface ResolveApiKeyIdentityOptions {
  /**
   * 是否执行 legacy `^claude-cli/` UA 入站门控。OCV5-1117 起默认 false。
   */
  enforceUserAgent?: boolean;
  /** 可选时间戳源覆写（测试用）。 */
  now?: () => number;
}

/**
 * 解析一条携带 `sk-oc.*` / `oc-cc.*` key 的请求 → ProxyIdentity。
 *
 * 失败一律 throw IdentityError(handler 统一 401 通用文案,防枚举)。
 */
export async function resolveApiKeyIdentity(
  deps: Pick<
    ApiKeyIdentityStrategyDeps,
    "repo" | "loadUserModelAuthz" | "logger" | "now" | "isDeveloperApiPublic"
  >,
  req: IncomingMessage,
  opts: ResolveApiKeyIdentityOptions = {},
  bumpLastUsed: (keyId: bigint) => void = () => {},
): Promise<ProxyIdentity> {
  if (opts.enforceUserAgent === true) {
    const uaRaw = req.headers["user-agent"];
    const ua = typeof uaRaw === "string" ? uaRaw : "";
    if (!/^claude-cli\//i.test(ua)) {
      deps.logger?.warn("api_key_ua_gate_blocked", {
        reason: "ua_mismatch",
        uaPreview: ua.slice(0, 80),
      });
      throw new IdentityError(
        "API_KEY_INVALID",
        "user-agent not allowed for CC external endpoint",
      );
    }
  }

  const { keyPrefix, secretHex } = parseApiKeyToken(apiKeyCredentialFromHeaders(req));

  const row = await deps.repo.findByPrefix(keyPrefix);
  if (!row) {
    throw new IdentityError(
      "API_KEY_INVALID",
      `unknown or revoked api key prefix=${keyPrefix}`,
    );
  }

  const candidate = hashApiKeySecret(secretHex);
  if (
    candidate.length !== row.keyHash.length ||
    !timingSafeEqual(candidate, row.keyHash)
  ) {
    throw new IdentityError(
      "API_KEY_INVALID",
      `secret mismatch for prefix=${keyPrefix}`,
    );
  }

  if (row.disabledAt !== null) {
    throw new IdentityError(
      "API_KEY_DISABLED",
      `api key id=${row.id} is temporarily disabled (prefix=${keyPrefix})`,
    );
  }

  const nowMs = (opts.now ?? deps.now ?? Date.now)();
  if (row.expiresAt !== null && row.expiresAt !== undefined && row.expiresAt.getTime() <= nowMs) {
    throw new IdentityError(
      "API_KEY_EXPIRED",
      `api key id=${row.id} has expired (prefix=${keyPrefix})`,
    );
  }

  bumpLastUsed(row.id);

  const isPublic = deps.isDeveloperApiPublic
    ? deps.isDeveloperApiPublic()
    : isDeveloperApiPublic();
  if (!isPublic) {
    const authz = await deps.loadUserModelAuthz(row.userId);
    if (authz.role !== "admin") {
      throw new IdentityError(
        "API_KEY_INVALID",
        `non-admin uid=${row.userId} attempted developer API endpoint (admin-only gate)`,
      );
    }
  }

  return {
    uid: row.userId,
    containerId: null,
    apiKey: {
      id: row.id,
      keyPrefix: row.keyPrefix,
      creditLimit: row.creditLimit,
      spentCredits: row.spentCredits,
      expiresAt: row.expiresAt ?? null,
      allowedModels: row.allowedModels ?? null,
      rpmLimit: row.rpmLimit ?? null,
    },
  };
}

/**
 * `makeApiKeyIdentityStrategy` factory。
 *
 * 行为契约:
 *   - resolve 失败 → throw `IdentityError`(handler 401)
 *   - resolve 成功 → 返 `{ uid, containerId: null }` + fire-and-forget bump last_used_at
 *   - authorize → 走 `authorizeProxyIdentity`,跟 container strategy 行为完全一致
 *
 * **LRU 节流缓存放在 closure scope**(Phase 2 Codex MINOR 采纳):
 *   - production 仅一个 strategy 实例,行为不变
 *   - 测试天然隔离(每次 makeApiKeyIdentityStrategy 拿全新 Map),无需 reset 后门
 *   - now seam 在 deps 里,跟 cache 配对清晰
 */
export function makeApiKeyIdentityStrategy(
  deps: ApiKeyIdentityStrategyDeps,
): IdentityStrategy {
  const nowFn = deps.now ?? (() => Date.now());
  /** keyId → 上次写 DB 的时间戳(ms)。Map 插入序即 LRU 序。 */
  const lastTouchedAt = new Map<bigint, number>();

  /** 5min 节流 + LRU evict + fire-and-forget bump last_used_at。 */
  function bumpLastUsedThrottled(keyId: bigint): void {
    const now = nowFn();
    const last = lastTouchedAt.get(keyId);
    if (last !== undefined && now - last < TOUCH_THROTTLE_MS) return;

    // 先 delete 再 set:把 keyId 移到 Map 尾部(LRU "most recent")。
    // 注意:即使 touchLastUsed 失败,我们也写入 throttle cache —— DB 抖动时
    // 继续压写比 5min 内狂重试更符合 best-effort 字段定位(Codex Phase 2 NIT)。
    lastTouchedAt.delete(keyId);
    lastTouchedAt.set(keyId, now);

    if (lastTouchedAt.size > TOUCH_LRU_CAP) {
      // Map.keys().next().value = 最旧 keyId(最早插入的,迭代序保证)
      const oldest = lastTouchedAt.keys().next().value as bigint | undefined;
      if (oldest !== undefined) lastTouchedAt.delete(oldest);
    }

    deps.repo.touchLastUsed(keyId).catch((err) => {
      deps.logger?.warn("api_key_touch_last_used_failed", {
        keyId: keyId.toString(),
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  return {
    async resolve(
      req: IncomingMessage,
      _ctx: { hostUuid: string; boundIp: string },
    ): Promise<ProxyIdentity> {
      return resolveApiKeyIdentity(
        deps,
        req,
        { enforceUserAgent: deps.enforceUserAgent ?? false, now: nowFn },
        bumpLastUsedThrottled,
      );
    },

    async authorize(identity, _pricing, model, requiredEpoch) {
      // 共享 authz 业务规则(plan §3.2.3 + Phase 2 Codex):任何 strategy
      // 走同一份 loadUserModelAuthz + canUseModel,authz 不允许分裂。
      await authorizeProxyIdentity(
        { pricing: deps.pricing, loadUserModelAuthz: deps.loadUserModelAuthz },
        identity,
        model,
        requiredEpoch,
      );
    },
  };
}
