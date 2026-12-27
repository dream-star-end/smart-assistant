/** Read-only DeepXiv provider settings. The skill query never requests encrypted columns. */
import { query } from "../db/queries.js";
import { decryptToBuffer } from "../crypto/aead.js";
import { loadKmsKey, zeroBuffer } from "../crypto/keys.js";

// ─── Row & view ────────────────────────────────────────────────────

/**
 * 给本模块以外消费者(主要是 literatureProxy)使用的 row 形状。
 * `token` 是**已解密的明文**;DB 列 `token_ct`/`token_nonce` 是内部细节,不外泄。
 */
export interface LiteratureDeepxivConfigRow {
  id: 1;
  enabled: boolean;
  base_url: string;
  token: string | null;
  daily_cap: number;
  default_size: number;
  timeout_sec: number;
  updated_at: Date;
  updated_by: string | null;
}

/** DB 行的原始投影,带密文列。仅本模块内部使用。 */
export interface LiteratureDeepxivConfigDbRow {
  id: 1;
  enabled: boolean;
  base_url: string;
  token_ct: Buffer | null;
  token_nonce: Buffer | null;
  daily_cap: number;
  default_size: number;
  timeout_sec: number;
  updated_at: Date;
  updated_by: string | null;
}

/** Admin API 暴露视图。token 永远是 mask。 */
export interface LiteratureDeepxivConfigView {
  enabled: boolean;
  base_url: string;
  token_set: boolean;
  /** mask 形式:`"****" + last 4 chars`,token 未设时为 null。 */
  token_hint: string | null;
  daily_cap: number;
  default_size: number;
  timeout_sec: number;
  updated_at: string;
  updated_by: string | null;
}

export const CONFIG_COLS = `
  id,
  enabled,
  base_url,
  token_ct,
  token_nonce,
  daily_cap,
  default_size,
  timeout_sec,
  updated_at,
  updated_by
`;
export const READ_CONFIG = `SELECT ${CONFIG_COLS} FROM literature_deepxiv_config WHERE id = 1`;

/**
 * 解密 token 列;失败/为空返 null。**调用方负责持有/用完明文 string** —— 我们这里
 * 通过 decryptToBuffer 拿 Buffer 后 toString,toString 完立刻清零 Buffer。
 * 与 crypto/aead.ts 的 decrypt() 同样的 fill(0) 套路。
 */
export function decryptTokenColumn(token_ct: Buffer | null, token_nonce: Buffer | null): string | null {
  if (token_ct === null || token_nonce === null) return null;
  const key = loadKmsKey();
  try {
    const pt = decryptToBuffer(token_ct, token_nonce, key);
    try {
      return pt.toString("utf8");
    } finally {
      zeroBuffer(pt);
    }
  } finally {
    zeroBuffer(key);
  }
}

/**
 * Mask token → `"****abcd"`。短于 4 字符的 token(几乎不可能合法)返 `"****"`。
 * 永远不返回明文片段长度信息。
 */
export function maskToken(token: string | null): string | null {
  if (token === null || token === "") return null;
  const last4 = token.length >= 4 ? token.slice(-4) : "";
  return `****${last4}`;
}

export function dbRowToView(
  r: LiteratureDeepxivConfigDbRow,
  decryptedToken: string | null,
): LiteratureDeepxivConfigView {
  return {
    enabled: r.enabled,
    base_url: r.base_url,
    token_set: r.token_ct !== null,
    token_hint: maskToken(decryptedToken),
    daily_cap: r.daily_cap,
    default_size: r.default_size,
    timeout_sec: r.timeout_sec,
    updated_at: r.updated_at.toISOString(),
    updated_by: r.updated_by,
  };
}

// ─── Skill-prompt read (no decrypt) ────────────────────────────────

/**
 * Prompt-slot 专用的窄配置视图。**不解密 token**,只给"该不该渲染 SKILLS_LITERATURE
 * 段落 + 该写多少默认 size"用。token plaintext 不进入这条调用链,符合最小权限。
 *
 * 设计要点(2026-05-19 Codex P1):prompt 路径只关心"配置是否完备",不需要 bearer。
 * 之前临时打算直接复用 {@link getLiteratureConfig}`(false)` 会顺带解密 token 物化到
 * 进程内存,既无必要也扩大了 KMS-key 访问面;改成本函数 + SQL `token_ct IS NOT NULL`
 * 算 token_set 布尔即可。
 *
 * Row missing(理论永不发生,0069 已 seed)→ 全 false 默认,等同于 disabled。
 */
export interface LiteratureSkillConfig {
  enabled: boolean;
  token_set: boolean;
  default_size: number;
}

export async function getLiteratureSkillConfig(): Promise<LiteratureSkillConfig> {
  const r = await query<{ enabled: boolean; token_set: boolean; default_size: number }>(
    `SELECT enabled,
            (token_ct IS NOT NULL AND token_nonce IS NOT NULL) AS token_set,
            default_size
       FROM literature_deepxiv_config
      WHERE id = 1`,
  );
  if (r.rows.length === 0) {
    return { enabled: false, token_set: false, default_size: 10 };
  }
  const row = r.rows[0];
  return {
    enabled: row.enabled,
    token_set: row.token_set,
    default_size: row.default_size,
  };
}

// ─── Read ──────────────────────────────────────────────────────────

/**
 * 读取当前配置。
 *
 * `forApi=true`(admin 端点用)→ 返 mask 视图(token_set + token_hint)。
 *   解密 token 仅用于派生 last4(明文不离本函数;toString 完密文 Buffer 清零)。
 * `forApi=false`(**仅** literatureProxy 用)→ 返 row,token 字段已解密明文。
 *
 * **永远**不要把 forApi=false 的结果通过 HTTP 暴露出去。
 *
 * 注:promptSlot 路径不应调本函数 —— bearer 在那条链上不应物化,改用
 * {@link getLiteratureSkillConfig}。详见本文件头注释"最小权限分流"段。
 */
export async function getLiteratureConfig(forApi: true): Promise<LiteratureDeepxivConfigView>;
export async function getLiteratureConfig(forApi: false): Promise<LiteratureDeepxivConfigRow>;
export async function getLiteratureConfig(
  forApi: boolean,
): Promise<LiteratureDeepxivConfigView | LiteratureDeepxivConfigRow> {
  const r = await query<LiteratureDeepxivConfigDbRow>(
    READ_CONFIG,
  );
  let dbRow: LiteratureDeepxivConfigDbRow;
  if (r.rows.length === 0) {
    // 0069 migration 已 INSERT id=1,理论永不到此分支。fail-closed 返 disabled 默认。
    dbRow = {
      id: 1,
      enabled: false,
      base_url: "https://data.rag.ac.cn",
      token_ct: null,
      token_nonce: null,
      daily_cap: 10000,
      default_size: 10,
      timeout_sec: 20,
      updated_at: new Date(0),
      updated_by: null,
    };
  } else {
    dbRow = r.rows[0];
  }
  // forApi=true:解密只为 last4;失败 fail-soft(token_hint=null + token_set 仍真实反映)
  // forApi=false:解密失败 → 直接抛(proxy 不应在解密坏密文情况下继续 fetch)
  if (forApi) {
    let plaintext: string | null = null;
    try {
      plaintext = decryptTokenColumn(dbRow.token_ct, dbRow.token_nonce);
    } catch {
      plaintext = null; // 解密失败时 hint 隐藏,view 仍返回(admin 可见 token_set=true 自行处理)
    }
    return dbRowToView(dbRow, plaintext);
  }
  const plaintext = decryptTokenColumn(dbRow.token_ct, dbRow.token_nonce);
  return {
    id: 1,
    enabled: dbRow.enabled,
    base_url: dbRow.base_url,
    token: plaintext,
    daily_cap: dbRow.daily_cap,
    default_size: dbRow.default_size,
    timeout_sec: dbRow.timeout_sec,
    updated_at: dbRow.updated_at,
    updated_by: dbRow.updated_by,
  };
}
