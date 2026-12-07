/**
 * V3 CC 外接 plan Phase 1 — user_api_keys repo。
 *
 * 见 docs/V3_CC_EXTERNAL_ENDPOINT_PLAN_2026-05-18.md §3.2.1 / §3.2.2 / §4 / §7。
 *
 * 职责边界:
 *   - **只**负责 user_api_keys 的存取(create / findByPrefix / list / revoke / touchLastUsed)。
 *   - **不**负责认证 — secret hash 比对、错误码映射、log/metric 都在 Phase 2
 *     `ApiKeyIdentityStrategy` 里做。Phase 1 严格按"repo only" 收口,
 *     不偷渡 strategy 逻辑(Codex Phase 1 plan PASS 建议)。
 *
 * 关键不变量(plan §4):
 *   #1 No plaintext storage — `findByPrefix` 返 row 含 keyHash(strategy 内部用),
 *      但 `list` summary 严格剔除 keyHash 字段。明文 secret 只在 `create` 返一次。
 *   #3 Prefix collision retry — `create` ≤ 3 次 23505 重试,超出抛
 *      `PREFIX_COLLISION_RETRIES_EXHAUSTED`(理论上永不触发,熵 36^8 ≈ 2.82e12)。
 *
 * Hash 同型(关键):
 *   key_hash = SHA-256(Buffer.from(secretHex, "hex")) — 跟 containerIdentity.ts:111
 *   `hashSecret` 同型,绝不 hash UTF-8 hex 字符串。Phase 2 verify 必须用同样路径,
 *   否则跟容器实现长出第二套不一致行为。
 */

import { randomBytes, createHash } from "node:crypto";
import type { Pool } from "pg";

/** 8 字符 lowercase base36 字符集([0-9a-z],36 chars)。 */
const KEY_PREFIX_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * 用户面/strategy 直接吃的错误。
 *
 * code:
 *   LABEL_INVALID — 早 fail,DB CHECK 不必触发(repo 层 trim 后判 1..80)
 *   PREFIX_COLLISION_RETRIES_EXHAUSTED — 3 次 23505 仍未成功(理论上永不触发)
 */
export class ApiKeyRepoError extends Error {
  constructor(
    readonly code:
      | "LABEL_INVALID"
      | "LIMIT_INVALID"
      | "EXPIRES_INVALID"
      | "ALLOWED_MODELS_INVALID"
      | "RPM_LIMIT_INVALID"
      | "PREFIX_COLLISION_RETRIES_EXHAUSTED",
    message: string,
  ) {
    super(message);
    this.name = "ApiKeyRepoError";
  }
}

/**
 * `findByPrefix` 返回的完整 row。仅 Phase 2 strategy 内部消费(timing-safe hash 比对)。
 *
 * **不**对外(管理面)暴露 — 管理面用 `ApiKeySummary`,严格无 keyHash 字段。
 */
export interface ApiKeyRow {
  id: bigint;
  userId: bigint;
  label: string;
  keyPrefix: string;
  /** SHA-256(raw 24 bytes secret) = 32 字节 Buffer。**绝不**对外。 */
  keyHash: Buffer;
  createdAt: Date;
  lastUsedAt: Date | null;
  /** 0277:临时禁用时间;非 null → strategy 拒绝(401)。 */
  disabledAt: Date | null;
  /** 0277:单 key 名义积分上限;null = 不限。 */
  creditLimit: bigint | null;
  /** 0277:经该 key 已结算的名义积分累计(预检缓存)。 */
  spentCredits: bigint;
  /** OCV5-1117: 过期时间; null = 永不过期。 */
  expiresAt: Date | null;
  /** OCV5-1117: 允许调用的模型白名单; null = 全部已授权模型。 */
  allowedModels: string[] | null;
  /** OCV5-1117: 单 key 每分钟请求上限; null = 使用系统默认上限。 */
  rpmLimit: number | null;
}

/**
 * 管理面 GET /api/me/api-keys 列表返回(plan §3.3)。
 *
 * **没有** keyHash 字段 — invariant #1 的 TS 层强约束。
 */
export interface ApiKeySummary {
  id: bigint;
  label: string;
  keyPrefix: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  disabledAt: Date | null;
  creditLimit: bigint | null;
  spentCredits: bigint;
  expiresAt: Date | null;
  allowedModels: string[] | null;
  rpmLimit: number | null;
}

/** POST /api/me/api-keys 可选创建参数(OCV5-1117)。 */
export interface ApiKeyCreateOptions {
  /** null/undefined → 不限; bigint 必须 > 0。 */
  creditLimit?: bigint | null;
  /** null/undefined → 永不过期。 */
  expiresAt?: Date | null;
  /** null/undefined → 全部模型; 非空 string[]。 */
  allowedModels?: string[] | null;
  /** null/undefined → 默认限流; 正整数 1..10000。 */
  rpmLimit?: number | null;
}

/** PATCH /api/me/api-keys/:id 允许修改的字段(0277 + OCV5-1117)。缺省字段不动。 */
export interface ApiKeyPatch {
  label?: string;
  /** true → disabled_at = now()(已禁用则保持原时间);false → NULL。 */
  disabled?: boolean;
  /** null → 清除上限;bigint 必须 > 0。 */
  creditLimit?: bigint | null;
  /** null → 永不过期; Date → 更新过期时间。 */
  expiresAt?: Date | null;
  /** null → 允许全部模型; 非空 string[] → 限制白名单。 */
  allowedModels?: string[] | null;
  /** null → 默认限流; 正整数 1..10000。 */
  rpmLimit?: number | null;
}

/**
 * `create` 返回 — 明文 token 仅此一次。
 *
 * `plaintext` 形如 `sk-oc.<8 base36>.<48 hex>`(OCV5-1117)。
 * 用户必须立即保存,后端永远无法重新构造该字符串。
 */
export interface CreatedApiKey {
  id: bigint;
  /** 完整明文 token,**仅创建时返一次** */
  plaintext: string;
  keyPrefix: string;
  label: string;
  createdAt: Date;
  creditLimit: bigint | null;
  expiresAt: Date | null;
  allowedModels: string[] | null;
  rpmLimit: number | null;
}

export interface ApiKeyRepo {
  /** 创建新 key。label trim 后 1..80 字符;prefix 碰撞自动重试 ≤ 3 次。 */
  create(userId: bigint, label: string, opts?: ApiKeyCreateOptions): Promise<CreatedApiKey>;

  /**
   * 按 prefix 查 **active**(未撤销)key。
   *
   * 返 null:prefix 不存在 OR 已撤销(`revoked_at IS NOT NULL`)。
   * 两种情况合并成单一返回路径 — Phase 2 strategy 统一抛同一类
   * `IdentityError("API_KEY_INVALID")`,不区分 "no such key" / "revoked"
   * (Codex Phase 1 plan PASS:目前两者错误码一致,保留区分无收益)。
   *
   * 严格格式 [0-9a-z]{8},不符合直接返 null,不查 DB。
   */
  findByPrefix(keyPrefix: string): Promise<ApiKeyRow | null>;

  /** 列当前用户**未撤销** key,按 created_at DESC。**不**返 keyHash。 */
  list(userId: bigint): Promise<ApiKeySummary[]>;

  /**
   * 软删除 — 设 `revoked_at = now()`。
   *
   * 返 true 表示成功撤销一行;false = 不存在 OR 已撤销 OR 不属于该 user
   * (`WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL`)。
   * caller 据此返 200 vs 404。
   */
  revoke(userId: bigint, id: bigint): Promise<boolean>;

  /**
   * 0277:改名 / 临时禁用 / 单 key 上限。`WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL`,
   * 返 null = 不存在 OR 已撤销 OR 不属于该 user(caller 404,不暴露存在性)。
   * 空 patch 不发 UPDATE,直接返当前行。label 校验与 create 同(trim 后 1..80);
   * creditLimit ≤ 0 → LIMIT_INVALID。
   */
  update(userId: bigint, id: bigint, patch: ApiKeyPatch): Promise<ApiKeySummary | null>;

  /**
   * 更新 `last_used_at = now()`。Phase 2 strategy fire-and-forget 调用。
   *
   * repo 内**不**catch 错误 — 让 caller 决定 best-effort 策略
   * (语义显式,且 strategy 层会接到错误 .catch 写 log.warn)。
   * Phase 2 策略会在 strategy 层加 5min in-process LRU 节流,避免 SSE 高频热写。
   */
  touchLastUsed(id: bigint): Promise<void>;
}

/**
 * 生成新的 prefix + secret 组合。
 *
 * - prefix:8 字符 [0-9a-z],`randomBytes` 取字节后 `% 36`。
 *   小偏置(byte 256 mod 36 → 余数 0..3 多一次,熵从 41.36 bit 略降至 ~41 bit)
 *   可接受 — UNIQUE + retry 才是碰撞防线,不做拒绝采样换"纯度",见 Codex plan PASS。
 * - secret:24 字节随机 → 48 hex 字符。熵 192 bit,远超 NIST 128-bit 建议。
 * - plaintext:`oc-cc.<prefix>.<secretHex>`,跟容器 `oc-v3.<id>.<64hex>` 同型但 prefix 不同。
 */
function generateApiKeySecret(): { prefix: string; secretHex: string; plaintext: string } {
  const prefixBytes = randomBytes(8);
  let prefix = "";
  for (let i = 0; i < 8; i++) {
    prefix += KEY_PREFIX_ALPHABET[prefixBytes[i]! % 36];
  }
  const secretHex = randomBytes(24).toString("hex");
  const plaintext = `sk-oc.${prefix}.${secretHex}`;
  return { prefix, secretHex, plaintext };
}

/**
 * Hash secret — 入库(create)和 verify(Phase 2 strategy)都走这一个函数。
 *
 * **必须**对 `Buffer.from(secretHex, "hex")`(24 字节 raw)做 SHA-256,
 * **绝不**对 UTF-8 hex 字符串做 hash — 跟容器实现 `auth/containerIdentity.ts:111`
 * `hashSecret` 同型;两者必须一致,否则容器/外接两条认证路径会长出不一致行为。
 *
 * 暴露为命名 export(Phase 2 起):apiKeyIdentity strategy verify 时复用同函数,
 * 让 "存入的 hash" 和 "验签算的 hash" 永远走同一代码路径,杜绝实现漂移。
 */
export function hashApiKeySecret(secretHex: string): Buffer {
  return createHash("sha256").update(Buffer.from(secretHex, "hex")).digest();
}

interface DbRowSummary {
  id: string;
  label: string;
  key_prefix: string;
  created_at: Date;
  last_used_at: Date | null;
  disabled_at: Date | null;
  /** BIGINT 以十进制字符串返回(pg 默认),可能为 null。 */
  credit_limit: string | null;
  spent_credits: string;
  expires_at?: Date | string | null;
  allowed_models?: string[] | null;
  rpm_limit?: number | string | null;
}

interface DbRowFull extends DbRowSummary {
  user_id: string;
  key_hash: Buffer;
}

/** 0277 之前的 fake pool / 旧快照可能没这三列:缺省按 "未禁用 / 不限 / 0" 解释。 */
function optBigInt(v: string | number | bigint | null | undefined): bigint | null {
  if (v === null || v === undefined || v === "") return null;
  try {
    return BigInt(v);
  } catch {
    return null;
  }
}

function optDate(v: Date | string | null | undefined): Date | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function optStringArray(v: unknown): string[] | null {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v)) return null;
  const out = v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  return out.length > 0 ? out : null;
}

function optInt(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizeAllowedModels(models: string[] | null | undefined): string[] | null {
  if (models === undefined || models === null) return null;
  if (!Array.isArray(models) || models.length === 0 || models.length > 100) {
    throw new ApiKeyRepoError(
      "ALLOWED_MODELS_INVALID",
      "allowed_models must be null or a non-empty array of 1..100 model IDs",
    );
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const m of models) {
    if (typeof m !== "string") {
      throw new ApiKeyRepoError("ALLOWED_MODELS_INVALID", "allowed_models entries must be strings");
    }
    const trimmed = m.trim();
    if (trimmed.length === 0 || trimmed.length > 120) {
      throw new ApiKeyRepoError(
        "ALLOWED_MODELS_INVALID",
        "allowed_models entries must be 1..120 chars",
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

function validateRpmLimit(rpm: number | null | undefined): number | null {
  if (rpm === undefined || rpm === null) return null;
  if (typeof rpm !== "number" || !Number.isInteger(rpm) || rpm < 1 || rpm > 10_000) {
    throw new ApiKeyRepoError("RPM_LIMIT_INVALID", "rpm_limit must be an integer between 1 and 10000");
  }
  return rpm;
}

function validateExpiresAt(d: Date | null | undefined): Date | null {
  if (d === undefined || d === null) return null;
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) {
    throw new ApiKeyRepoError("EXPIRES_INVALID", "expires_at must be a valid Date or null");
  }
  return d;
}

function mapSummaryRow(r: DbRowSummary): ApiKeySummary {
  return {
    id: BigInt(r.id),
    label: r.label,
    keyPrefix: r.key_prefix,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    disabledAt: r.disabled_at ?? null,
    creditLimit: optBigInt(r.credit_limit),
    spentCredits: optBigInt(r.spent_credits) ?? 0n,
    expiresAt: optDate(r.expires_at),
    allowedModels: optStringArray(r.allowed_models),
    rpmLimit: optInt(r.rpm_limit),
  };
}

function mapFullRow(r: DbRowFull): ApiKeyRow {
  return {
    ...mapSummaryRow(r),
    userId: BigInt(r.user_id),
    keyHash: r.key_hash,
  };
}

/** SELECT 列白名单(**不含 key_hash**),list / update RETURNING 共用。 */
const SUMMARY_COLUMNS =
  "id, label, key_prefix, created_at, last_used_at, disabled_at, credit_limit, spent_credits, expires_at, allowed_models, rpm_limit";

/**
 * Postgres 实现。注入 Pool 让单测能用 mock pool(同 Phase 0 baseline 风格)。
 */
export function makePgApiKeyRepo(pool: Pool): ApiKeyRepo {
  return {
    async create(userId, label, opts) {
      const trimmed = typeof label === "string" ? label.trim() : "";
      if (trimmed.length < 1 || trimmed.length > 80) {
        throw new ApiKeyRepoError(
          "LABEL_INVALID",
          "label must be 1..80 chars after trim",
        );
      }

      let creditLimit: bigint | null = null;
      if (opts?.creditLimit !== undefined && opts.creditLimit !== null) {
        if (opts.creditLimit <= 0n) {
          throw new ApiKeyRepoError("LIMIT_INVALID", "credit_limit must be a positive integer");
        }
        creditLimit = opts.creditLimit;
      }
      const expiresAt = validateExpiresAt(opts?.expiresAt);
      const allowedModels = normalizeAllowedModels(opts?.allowedModels);
      const rpmLimit = validateRpmLimit(opts?.rpmLimit);

      for (let attempt = 0; attempt < 3; attempt++) {
        const { prefix, secretHex, plaintext } = generateApiKeySecret();
        const keyHash = hashApiKeySecret(secretHex);
        try {
          const r = await pool.query<{ id: string; created_at: Date }>(
            `INSERT INTO user_api_keys(user_id, label, key_prefix, key_hash, credit_limit, expires_at, allowed_models, rpm_limit)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING id, created_at`,
            [
              userId.toString(),
              trimmed,
              prefix,
              keyHash,
              creditLimit === null ? null : creditLimit.toString(),
              expiresAt,
              allowedModels,
              rpmLimit,
            ],
          );
          const row = r.rows[0]!;
          return {
            id: BigInt(row.id),
            plaintext,
            keyPrefix: prefix,
            label: trimmed,
            createdAt: row.created_at,
            creditLimit,
            expiresAt,
            allowedModels,
            rpmLimit,
          };
        } catch (err) {
          // 仅 PG unique_violation(23505)且约束名匹配 key_prefix 才重试。
          // 其它错(FK / NOT NULL / 连接挂)直接 throw,绝不吞。
          const e = err as { code?: string; constraint?: string };
          const isPrefixCollision =
            e?.code === "23505" &&
            typeof e.constraint === "string" &&
            /key_prefix/.test(e.constraint);
          if (isPrefixCollision) continue;
          throw err;
        }
      }
      throw new ApiKeyRepoError(
        "PREFIX_COLLISION_RETRIES_EXHAUSTED",
        "failed to create unique key_prefix after 3 attempts",
      );
    },

    async findByPrefix(keyPrefix) {
      // 严格 [0-9a-z]{8} 格式校验;不符合直接返 null,不查 DB(节省查询)。
      if (!/^[0-9a-z]{8}$/.test(keyPrefix)) return null;
      const r = await pool.query<DbRowFull>(
        `SELECT ${SUMMARY_COLUMNS}, user_id, key_hash
         FROM user_api_keys
         WHERE key_prefix = $1 AND revoked_at IS NULL
         LIMIT 1`,
        [keyPrefix],
      );
      if (r.rows.length === 0) return null;
      return mapFullRow(r.rows[0]!);
    },

    async list(userId) {
      // 严格 SELECT 列白名单,**不** SELECT key_hash — invariant #1 SQL 层钉子。
      const r = await pool.query<DbRowSummary>(
        `SELECT ${SUMMARY_COLUMNS}
         FROM user_api_keys
         WHERE user_id = $1 AND revoked_at IS NULL
         ORDER BY created_at DESC`,
        [userId.toString()],
      );
      return r.rows.map(mapSummaryRow);
    },

    async update(userId, id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [userId.toString(), id.toString()];
      if (patch.label !== undefined) {
        const trimmed = typeof patch.label === "string" ? patch.label.trim() : "";
        if (trimmed.length < 1 || trimmed.length > 80) {
          throw new ApiKeyRepoError("LABEL_INVALID", "label must be 1..80 chars after trim");
        }
        params.push(trimmed);
        sets.push(`label = $${params.length}`);
      }
      if (patch.disabled !== undefined) {
        // 已禁用再禁用保持原 disabled_at(审计上"首次禁用时间"稳定)。
        sets.push(patch.disabled ? "disabled_at = COALESCE(disabled_at, now())" : "disabled_at = NULL");
      }
      if (patch.creditLimit !== undefined) {
        if (patch.creditLimit === null) {
          sets.push("credit_limit = NULL");
        } else {
          if (patch.creditLimit <= 0n) {
            throw new ApiKeyRepoError("LIMIT_INVALID", "credit_limit must be a positive integer");
          }
          params.push(patch.creditLimit.toString());
          sets.push(`credit_limit = $${params.length}`);
        }
      }
      if (patch.expiresAt !== undefined) {
        const exp = validateExpiresAt(patch.expiresAt);
        if (exp === null) {
          sets.push("expires_at = NULL");
        } else {
          params.push(exp);
          sets.push(`expires_at = $${params.length}`);
        }
      }
      if (patch.allowedModels !== undefined) {
        const allowed = normalizeAllowedModels(patch.allowedModels);
        if (allowed === null) {
          sets.push("allowed_models = NULL");
        } else {
          params.push(allowed);
          sets.push(`allowed_models = $${params.length}`);
        }
      }
      if (patch.rpmLimit !== undefined) {
        const rpm = validateRpmLimit(patch.rpmLimit);
        if (rpm === null) {
          sets.push("rpm_limit = NULL");
        } else {
          params.push(rpm);
          sets.push(`rpm_limit = $${params.length}`);
        }
      }
      if (sets.length === 0) {
        const cur = await pool.query<DbRowSummary>(
          `SELECT ${SUMMARY_COLUMNS} FROM user_api_keys
           WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL`,
          [userId.toString(), id.toString()],
        );
        return cur.rows.length === 0 ? null : mapSummaryRow(cur.rows[0]!);
      }
      const r = await pool.query<DbRowSummary>(
        `UPDATE user_api_keys SET ${sets.join(", ")}
         WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL
         RETURNING ${SUMMARY_COLUMNS}`,
        params,
      );
      return r.rows.length === 0 ? null : mapSummaryRow(r.rows[0]!);
    },

    async revoke(userId, id) {
      const r = await pool.query(
        `UPDATE user_api_keys
         SET revoked_at = now()
         WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL`,
        [userId.toString(), id.toString()],
      );
      return (r.rowCount ?? 0) > 0;
    },

    async touchLastUsed(id) {
      await pool.query(
        `UPDATE user_api_keys SET last_used_at = now() WHERE id = $1`,
        [id.toString()],
      );
    },
  };
}
