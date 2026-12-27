/** Research configuration reads. Public consumers get only enabled and the typed JSON.
 * Secret decryption, keyed updates and audit remain in the admin module. */
import {
  DEFAULT_RESEARCH_CONFIG,
  type ResearchConfigJson,
  coerceConfigJson,
} from "../configRegistry/researchSettings.js";
import { query, type QueryRunner } from "./queries.js";

// ─── DB row ──────────────────────────────────────────────────────────

export interface ConfigDbRow {
  id: 1;
  enabled: boolean;
  config_version: number;
  config_json: unknown;
  secret_ct: Buffer | null;
  secret_nonce: Buffer | null;
  updated_at: Date;
  updated_by: string | null;
}

const COLS =
  "id, enabled, config_version, config_json, secret_ct, secret_nonce, updated_at, updated_by";
export const READ_RESEARCH = `SELECT ${COLS} FROM research_config WHERE id = 1`;

/** disabled 默认行:研究能力未开通时的安全语义(enabled=false → 代理 503)。 */
function disabledDefaultRow(): ConfigDbRow {
  return {
    id: 1,
    enabled: false,
    config_version: 1,
    config_json: DEFAULT_RESEARCH_CONFIG,
    secret_ct: null,
    secret_nonce: null,
    updated_at: new Date(0),
    updated_by: null,
  };
}

export async function readResearchConfigRow(runner?: QueryRunner): Promise<ConfigDbRow> {
  try {
    const r = await query<ConfigDbRow>(READ_RESEARCH, undefined, runner);
    if (r.rows.length > 0) return r.rows[0];
  } catch (err) {
    // 迁移(0095)未应用 → research_config 表不存在(PG SQLSTATE 42P01 undefined_table)。
    // 此情形下研究能力本就未开通,fail-soft 返回 disabled 默认,使"未迁移 = 干净的
    // 503 disabled"成立,而不是把"未开通"暴露成 500。仅吞 undefined_table;其它 DB
    // 错误(连接/权限/超时)照常上抛,由调用方转 500,避免静默掩盖真故障。
    if ((err as { code?: unknown } | null)?.code === "42P01") return disabledDefaultRow();
    throw err;
  }
  // 表存在但无行(0095 已 seed,理论永不到此);fail-closed 返 disabled 默认。
  return disabledDefaultRow();
}

// ─── 公共读(不解密) ─────────────────────────────────────────────────

export interface ResearchConfigPublic {
  enabled: boolean;
  config: ResearchConfigJson;
}

export async function getResearchConfigPublic(runner?: QueryRunner): Promise<ResearchConfigPublic> {
  const row = await readResearchConfigRow(runner);
  return { enabled: row.enabled, config: coerceConfigJson(row.config_json) };
}
