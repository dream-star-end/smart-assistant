import { OFFICIAL_ACCOUNT_PROVIDERS, isCodexAccountProvider, isOfficialAccountProvider } from "../providers/accountCapabilities.js";
import { createHash, randomBytes } from "node:crypto";
import { classifyHttpOutcome, type PoolOutcome } from "./policy/outcome.js";
import { healthWeight, rankWRH } from "./policy/select.js";
import { applyTableMemberOutcome, RELAY_KEY_MEMBERS } from "./policy/tableMembers.js";
import type { PoolClient } from "pg";
import { CODEX_ASTRA_400K_ID, codexTransportModelId, isCodexLongContextModel } from "@openclaude/protocol";

import { encrypt, decryptToBuffer } from "../crypto/aead.js";
import { loadKmsKey, zeroBuffer } from "../crypto/keys.js";
import { query, tx, type QueryRunner } from "../db/queries.js";
import { getRuntimeChannel } from "../configRegistry/runtimeChannel.js";
import { activePoolWhere } from "./poolCandidates.js";

export const ACCOUNT_GROUP_KINDS = ["official_oauth", "api_relay"] as const;
export type AccountGroupKind = (typeof ACCOUNT_GROUP_KINDS)[number];

export const ACCOUNT_GROUP_PROVIDERS = [...OFFICIAL_ACCOUNT_PROVIDERS] as const;
export type AccountGroupProvider = (typeof ACCOUNT_GROUP_PROVIDERS)[number];

export const RELAY_CREDENTIAL_STATUSES = ["active", "disabled", "cooldown"] as const;
export type RelayCredentialStatus = (typeof RELAY_CREDENTIAL_STATUSES)[number];

const GROUP_LABEL_RE = /^.{1,120}$/u;
const MODEL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const PROVIDER_ID_RE = /^[A-Za-z0-9_-]+$/;
const ROUTE_TOKEN_RE = /^[0-9a-f]{64}$/;

export interface AccountGroupRow {
  id: bigint;
  label: string;
  kind: AccountGroupKind;
  provider: AccountGroupProvider;
  enabled: boolean;
  priority: number;
  models: string[];
  created_at: Date;
  updated_at: Date;
}

export interface RelayCredentialRow {
  id: bigint;
  group_id: bigint;
  label: string;
  base_url: string;
  model_provider: string;
  provider_name: string | null;
  wire_api: "responses" | "chat";
  preferred_auth_method: "apikey" | "chatgpt";
  disable_response_storage: boolean;
  status: RelayCredentialStatus;
  health_score: number;
  cooldown_until: Date | null;
  last_used_at: Date | null;
  last_error: string | null;
  success_count: bigint;
  fail_count: bigint;
  created_at: Date;
  updated_at: Date;
}

export interface CreateGroupInput {
  label: string;
  kind: AccountGroupKind;
  provider: AccountGroupProvider;
  enabled?: boolean;
  priority?: number;
  models?: string[];
}

export interface UpdateGroupInput {
  label?: string;
  enabled?: boolean;
  priority?: number;
}

export interface CreateRelayCredentialInput {
  group_id: bigint | string;
  label: string;
  base_url: string;
  model_provider: string;
  provider_name?: string | null;
  wire_api?: "responses" | "chat";
  preferred_auth_method?: "apikey" | "chatgpt";
  disable_response_storage?: boolean;
  api_key: string;
  status?: RelayCredentialStatus;
  health_score?: number;
}

export interface UpdateRelayCredentialInput {
  label?: string;
  base_url?: string;
  model_provider?: string;
  provider_name?: string | null;
  wire_api?: "responses" | "chat";
  preferred_auth_method?: "apikey" | "chatgpt";
  disable_response_storage?: boolean;
  api_key?: string;
  status?: RelayCredentialStatus;
  health_score?: number;
  cooldown_until?: Date | null;
  last_error?: string | null;
}

interface RawGroupRow {
  id: string;
  label: string;
  kind: AccountGroupKind;
  provider: AccountGroupProvider;
  enabled: boolean;
  priority: number;
  models: string[] | null;
  created_at: Date;
  updated_at: Date;
}

interface RawRelayCredentialRow {
  id: string;
  group_id: string;
  label: string;
  base_url: string;
  model_provider: string;
  provider_name: string | null;
  wire_api: "responses" | "chat";
  preferred_auth_method: "apikey" | "chatgpt";
  disable_response_storage: boolean;
  status: RelayCredentialStatus;
  health_score: number;
  cooldown_until: Date | null;
  last_used_at: Date | null;
  last_error: string | null;
  success_count: string;
  fail_count: string;
  created_at: Date;
  updated_at: Date;
}

const GROUP_COLS = `
  g.id::text AS id,
  g.label,
  g.kind,
  g.provider,
  g.enabled,
  g.priority,
  COALESCE(array_agg(gm.model_id ORDER BY gm.model_id) FILTER (WHERE gm.model_id IS NOT NULL), ARRAY[]::text[]) AS models,
  g.created_at,
  g.updated_at
`;

const RELAY_COLS = `
  id::text AS id,
  group_id::text AS group_id,
  label,
  base_url,
  model_provider,
  provider_name,
  wire_api,
  preferred_auth_method,
  disable_response_storage,
  status,
  health_score,
  cooldown_until,
  last_used_at,
  last_error,
  success_count::text AS success_count,
  fail_count::text AS fail_count,
  created_at,
  updated_at
`;

function parseGroup(row: RawGroupRow): AccountGroupRow {
  return {
    id: BigInt(row.id),
    label: row.label,
    kind: row.kind,
    provider: row.provider,
    enabled: row.enabled,
    priority: row.priority,
    models: row.models ?? [],
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseRelay(row: RawRelayCredentialRow): RelayCredentialRow {
  return {
    id: BigInt(row.id),
    group_id: BigInt(row.group_id),
    label: row.label,
    base_url: row.base_url,
    model_provider: row.model_provider,
    provider_name: row.provider_name,
    wire_api: row.wire_api,
    preferred_auth_method: row.preferred_auth_method,
    disable_response_storage: row.disable_response_storage,
    status: row.status,
    health_score: row.health_score,
    cooldown_until: row.cooldown_until,
    last_used_at: row.last_used_at,
    last_error: row.last_error,
    success_count: BigInt(row.success_count),
    fail_count: BigInt(row.fail_count),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// Subscription bindings and API relay groups share the same provider namespace,
// but only API groups additionally require the api_relay kind.
export { isCodexAccountProvider };

/** Relay credential management, initial routing and handoff must agree on the
 * same group class. Enabled/status checks remain specific to each operation. */
export function isCodexRelayGroup(group: Pick<AccountGroupRow, "kind" | "provider">): boolean {
  return group.kind === "api_relay" && isCodexAccountProvider(group.provider);
}

export function assertSupportedGroupCombo(kind: AccountGroupKind, provider: AccountGroupProvider): void {
  if (kind === "official_oauth" && isOfficialAccountProvider(provider)) return;
  if (isCodexRelayGroup({ kind, provider })) return;
  throw new RangeError("unsupported_group_kind_provider");
}

function normalizeLabel(label: string): string {
  const out = label.trim();
  if (!GROUP_LABEL_RE.test(out)) throw new RangeError("invalid_label");
  return out;
}

function normalizePriority(priority: number | undefined): number {
  if (priority === undefined) return 100;
  if (!Number.isInteger(priority) || priority < -1_000_000 || priority > 1_000_000) {
    throw new RangeError("invalid_priority");
  }
  return priority;
}

function normalizeModelId(modelId: string): string {
  const out = modelId.trim();
  if (!MODEL_ID_RE.test(out)) throw new RangeError("invalid_model_id");
  return out;
}

function normalizeUrl(baseUrl: string): string {
  const out = baseUrl.trim().replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(out);
  } catch {
    throw new RangeError("invalid_base_url");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new RangeError("invalid_base_url");
  return out;
}

function normalizeProviderId(id: string): string {
  const out = id.trim();
  if (!PROVIDER_ID_RE.test(out)) throw new RangeError("invalid_model_provider");
  return out;
}

function normalizeStatus(status: RelayCredentialStatus | undefined): RelayCredentialStatus {
  if (status === undefined) return "active";
  if (!RELAY_CREDENTIAL_STATUSES.includes(status)) throw new RangeError("invalid_status");
  return status;
}

function normalizeHealthScore(score: number | undefined): number {
  if (score === undefined) return 100;
  if (!Number.isInteger(score) || score < 0 || score > 100) throw new RangeError("invalid_health_score");
  return score;
}

export async function listAccountGroups(): Promise<AccountGroupRow[]> {
  const res = await query<RawGroupRow>(
    `SELECT ${GROUP_COLS}
       FROM account_groups g
       LEFT JOIN account_group_models gm ON gm.group_id = g.id
      GROUP BY g.id
      ORDER BY g.priority ASC, g.id ASC`,
  );
  return res.rows.map(parseGroup);
}

export async function getAccountGroup(id: bigint | string): Promise<AccountGroupRow | null> {
  const res = await query<RawGroupRow>(
    `SELECT ${GROUP_COLS}
       FROM account_groups g
       LEFT JOIN account_group_models gm ON gm.group_id = g.id
      WHERE g.id = $1
      GROUP BY g.id`,
    [String(id)],
  );
  return res.rows[0] ? parseGroup(res.rows[0]) : null;
}

/**
 * Codex 1M twins (e.g. gpt-6.1-sol-1m) are billing tiers only: migrations
 * 0238/0288/0292 deliberately bind just the standard id in
 * account_group_models. Group lookup must therefore use the standard
 * transport id, otherwise a 1M turn gets no route, the container spawns
 * Codex without the official_oauth provider override, and Codex 0.159.2
 * fails every turn with "workspace routing discovery failed".
 */
export function groupLookupModelId(modelId: string, provider?: AccountGroupProvider): string {
  const id = normalizeModelId(modelId);
  if (!isCodexAccountProvider(provider) || !isCodexLongContextModel(id)) return id;
  return normalizeModelId(codexTransportModelId(id) ?? id);
}

export async function listEnabledGroupsForModel(args: {
  modelId: string;
  kind?: AccountGroupKind;
  provider?: AccountGroupProvider;
  runner?: QueryRunner;
}): Promise<AccountGroupRow[]> {
  // ChatGPT-signed-in Codex has no long-context multiplier. Never fall through
  // to API-key pricing above 272K for the same-price Astra 400K tier.
  const oauthOnly = isCodexAccountProvider(args.provider) && args.modelId.trim() === CODEX_ASTRA_400K_ID;
  if (oauthOnly && args.kind && args.kind !== "official_oauth") return [];
  const params: unknown[] = [groupLookupModelId(args.modelId, args.provider)];
  const where = ["g.enabled = TRUE", "gm.model_id = $1"];
  const kind = oauthOnly ? "official_oauth" : args.kind;
  if (kind !== undefined) {
    params.push(kind);
    where.push(`g.kind = $${params.length}`);
  }
  if (args.provider !== undefined) {
    params.push(args.provider);
    where.push(`g.provider = $${params.length}`);
  }
  const res = await query<RawGroupRow>(
    `SELECT ${GROUP_COLS}
       FROM account_groups g
       JOIN account_group_models gm ON gm.group_id = g.id
      WHERE ${where.join(" AND ")}
      GROUP BY g.id
      ORDER BY g.priority ASC, g.id ASC`,
    params,
    args.runner,
  );
  return res.rows.map(parseGroup);
}

export async function createAccountGroup(input: CreateGroupInput): Promise<AccountGroupRow> {
  assertSupportedGroupCombo(input.kind, input.provider);
  const label = normalizeLabel(input.label);
  const priority = normalizePriority(input.priority);
  const enabled = input.enabled ?? true;
  const res = await query<{ id: string }>(
    `INSERT INTO account_groups(label, kind, provider, enabled, priority)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id::text AS id`,
    [label, input.kind, input.provider, enabled, priority],
  );
  const id = res.rows[0]!.id;
  if (input.models !== undefined) await setAccountGroupModels(id, input.models);
  const group = await getAccountGroup(id);
  if (!group) throw new Error("created account group vanished");
  return group;
}

export async function updateAccountGroup(id: bigint | string, patch: UpdateGroupInput): Promise<AccountGroupRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (col: string, value: unknown) => {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  };
  if (patch.label !== undefined) push("label", normalizeLabel(patch.label));
  if (patch.enabled !== undefined) push("enabled", patch.enabled);
  if (patch.priority !== undefined) push("priority", normalizePriority(patch.priority));
  if (sets.length > 0) {
    push("updated_at", new Date());
    params.push(String(id));
    const idIdx = params.length;
    await query(`UPDATE account_groups SET ${sets.join(", ")} WHERE id = $${idIdx}`, params);
  }
  return getAccountGroup(id);
}

export async function setAccountGroupModels(id: bigint | string, modelIds: string[]): Promise<string[]> {
  const models = [...new Set(modelIds.map(normalizeModelId))];
  await tx(async (client) => {
    await query("DELETE FROM account_group_models WHERE group_id = $1", [String(id)], client);
    for (const model of models) {
      await query(
        `INSERT INTO account_group_models(group_id, model_id)
         VALUES ($1,$2)`,
        [String(id), model],
        client,
      );
    }
  });
  return models;
}

export async function deleteAccountGroup(id: bigint | string): Promise<boolean> {
  const res = await query("DELETE FROM account_groups WHERE id = $1", [String(id)]);
  return (res.rowCount ?? 0) > 0;
}

export async function listRelayCredentials(groupId?: bigint | string): Promise<RelayCredentialRow[]> {
  const params: unknown[] = [];
  const where = groupId === undefined ? "" : "WHERE group_id = $1";
  if (groupId !== undefined) params.push(String(groupId));
  const res = await query<RawRelayCredentialRow>(
    `SELECT ${RELAY_COLS}
       FROM api_relay_credentials
       ${where}
      ORDER BY group_id, health_score DESC, id ASC`,
    params,
  );
  return res.rows.map(parseRelay);
}

export async function createRelayCredential(input: CreateRelayCredentialInput): Promise<RelayCredentialRow> {
  const group = await getAccountGroup(input.group_id);
  if (!group) throw new RangeError("group_not_found");
  assertSupportedGroupCombo(group.kind, group.provider);
  if (!isCodexRelayGroup(group)) throw new RangeError("group_not_api_relay_codex");

  const key = loadKmsKey();
  let apiKeyBuf: Buffer | null = Buffer.from(input.api_key, "utf8");
  try {
    const enc = encrypt(apiKeyBuf, key);
    const res = await query<RawRelayCredentialRow>(
      `INSERT INTO api_relay_credentials(
         group_id, label, base_url, model_provider, provider_name, wire_api,
         preferred_auth_method, disable_response_storage, api_key_enc,
         api_key_nonce, status, health_score
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING ${RELAY_COLS}`,
      [
        String(input.group_id),
        normalizeLabel(input.label),
        normalizeUrl(input.base_url),
        normalizeProviderId(input.model_provider),
        input.provider_name?.trim() || null,
        input.wire_api ?? "responses",
        input.preferred_auth_method ?? "apikey",
        input.disable_response_storage ?? true,
        enc.ciphertext,
        enc.nonce,
        normalizeStatus(input.status),
        normalizeHealthScore(input.health_score),
      ],
    );
    return parseRelay(res.rows[0]!);
  } finally {
    key.fill(0);
    apiKeyBuf?.fill(0);
    apiKeyBuf = null;
  }
}

export async function updateRelayCredential(
  id: bigint | string,
  patch: UpdateRelayCredentialInput,
): Promise<RelayCredentialRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (col: string, value: unknown) => {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  };
  if (patch.label !== undefined) push("label", normalizeLabel(patch.label));
  if (patch.base_url !== undefined) push("base_url", normalizeUrl(patch.base_url));
  if (patch.model_provider !== undefined) push("model_provider", normalizeProviderId(patch.model_provider));
  if (patch.provider_name !== undefined) push("provider_name", patch.provider_name?.trim() || null);
  if (patch.wire_api !== undefined) push("wire_api", patch.wire_api);
  if (patch.preferred_auth_method !== undefined) push("preferred_auth_method", patch.preferred_auth_method);
  if (patch.disable_response_storage !== undefined) push("disable_response_storage", patch.disable_response_storage);
  if (patch.status !== undefined) push("status", normalizeStatus(patch.status));
  if (patch.health_score !== undefined) push("health_score", normalizeHealthScore(patch.health_score));
  if (patch.cooldown_until !== undefined) push("cooldown_until", patch.cooldown_until);
  if (patch.last_error !== undefined) push("last_error", patch.last_error);
  if (patch.api_key !== undefined) {
    const key = loadKmsKey();
    let apiKeyBuf: Buffer | null = Buffer.from(patch.api_key, "utf8");
    try {
      const enc = encrypt(apiKeyBuf, key);
      push("api_key_enc", enc.ciphertext);
      push("api_key_nonce", enc.nonce);
    } finally {
      key.fill(0);
      apiKeyBuf?.fill(0);
      apiKeyBuf = null;
    }
  }
  if (sets.length === 0) return getRelayCredential(id);
  push("updated_at", new Date());
  params.push(String(id));
  const idIdx = params.length;
  const res = await query<RawRelayCredentialRow>(
    `UPDATE api_relay_credentials SET ${sets.join(", ")}
      WHERE id = $${idIdx}
      RETURNING ${RELAY_COLS}`,
    params,
  );
  return res.rows[0] ? parseRelay(res.rows[0]) : null;
}

export async function getRelayCredential(id: bigint | string): Promise<RelayCredentialRow | null> {
  const res = await query<RawRelayCredentialRow>(
    `SELECT ${RELAY_COLS} FROM api_relay_credentials WHERE id = $1`,
    [String(id)],
  );
  return res.rows[0] ? parseRelay(res.rows[0]) : null;
}

export async function deleteRelayCredential(id: bigint | string): Promise<boolean> {
  const res = await query("DELETE FROM api_relay_credentials WHERE id = $1", [String(id)]);
  return (res.rowCount ?? 0) > 0;
}


export async function hasActiveOfficialOAuthAccountInGroup(
  groupId: bigint | string,
  provider: AccountGroupProvider,
  runner?: QueryRunner,
): Promise<boolean> {
  const group = await getAccountGroup(groupId);
  if (!group || !group.enabled || group.kind !== "official_oauth" || group.provider !== provider) return false;
  // Same routable-row predicate as the pickers (poolCandidates.activePoolWhere):
  // codex/grok rows are channel-partitioned, claude/cursor rows are shared.
  const { clauses, params } = activePoolWhere({ provider, groupId });
  const res = await query<{ ok: number }>(
    `SELECT 1 AS ok
       FROM claude_accounts
      WHERE ${clauses.join(" AND ")}
      LIMIT 1`,
    params,
    runner,
  );
  return res.rows.length > 0;
}

export async function pickRelayCredentialForGroup(
  groupId: bigint | string,
  runner?: QueryRunner,
  replacing?: RelayCredentialRow,
): Promise<RelayCredentialRow | null> {
  const res = await query<RawRelayCredentialRow>(
    `SELECT ${RELAY_COLS}
       FROM api_relay_credentials
      WHERE group_id = $1
        AND status = 'active'
        AND (cooldown_until IS NULL OR cooldown_until <= NOW())
      ORDER BY id ASC`,
    [String(groupId)],
    runner,
  );
  // OCV5-424:与其它服务池同一套选号(policy/select:按 health 加权的 WRH)。
  const ranked = rankWRH(res.rows.map(parseRelay), {
    key: `relay-group:${String(groupId)}`,
    id: (r) => String(r.id),
    weight: (r) => healthWeight(r.health_score),
  });
  if (!replacing) return ranked[0] ?? null;
  return ranked.find((c) =>
    c.id !== replacing.id && c.group_id === replacing.group_id && c.health_score > 0 &&
    c.model_provider === replacing.model_provider && c.base_url === replacing.base_url &&
    c.wire_api === replacing.wire_api && c.preferred_auth_method === replacing.preferred_auth_method &&
    c.disable_response_storage === replacing.disable_response_storage
  ) ?? null;
}

export function hashRouteToken(token: string): string {
  if (!ROUTE_TOKEN_RE.test(token)) throw new RangeError("invalid_route_token");
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function mintRouteToken(): string {
  return randomBytes(32).toString("hex");
}

export interface CodexRouteContextCreated {
  token: string;
  group: AccountGroupRow;
  credential: RelayCredentialRow;
  expiresAt: Date;
}

export async function createCodexRouteContextForModel(args: {
  containerId: number;
  userId: bigint;
  modelId: string;
  ttlMs?: number;
  groupId?: bigint | string;
  runner?: PoolClient;
}): Promise<CodexRouteContextCreated | null> {
  const runner = args.runner;
  const groups = await listEnabledGroupsForModel({
    modelId: args.modelId,
    kind: "api_relay",
    provider: "codex",
    runner,
  });
  const eligibleGroups = args.groupId === undefined
    ? groups
    : groups.filter((g) => g.id === BigInt(String(args.groupId)));
  for (const group of eligibleGroups) {
    const credential = await pickRelayCredentialForGroup(group.id, runner);
    if (!credential) continue;
    const token = mintRouteToken();
    const expiresAt = new Date(Date.now() + (args.ttlMs ?? 2 * 60 * 60 * 1000));
    await query(
      `INSERT INTO codex_route_contexts(
         token_hash, container_id, user_id, model_id, group_id, credential_id, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        hashRouteToken(token),
        String(args.containerId),
        String(args.userId),
        normalizeModelId(args.modelId),
        String(group.id),
        String(credential.id),
        expiresAt,
      ],
      runner,
    );
    return { token, group, credential, expiresAt };
  }
  return null;
}

export interface ResolvedCodexRouteContext {
  modelId: string;
  group: AccountGroupRow;
  credential: RelayCredentialRow;
  apiKey: Buffer;
}

export async function resolveCodexRouteContext(args: {
  token: string;
  containerId: number;
  userId: bigint;
  runner?: QueryRunner;
  keyFn?: () => Buffer;
}): Promise<ResolvedCodexRouteContext | null> {
  const tokenHash = hashRouteToken(args.token);
  const res = await query<{
    model_id: string;
    group_id: string;
    credential_id: string;
  }>(
    `SELECT model_id, group_id::text AS group_id, credential_id::text AS credential_id
       FROM codex_route_contexts
      WHERE token_hash = $1
        AND container_id = $2
        AND user_id = $3
        AND status = 'active'
        AND expires_at > NOW()`,
    [tokenHash, String(args.containerId), String(args.userId)],
    args.runner,
  );
  const ctx = res.rows[0];
  if (!ctx) return null;

  const group = await getAccountGroup(ctx.group_id);
  const credential = await getRelayCredential(ctx.credential_id);
  if (!group || !credential) return null;
  if (!group.enabled || !isCodexRelayGroup(group)) return null;
  if (credential.status !== "active") return null;
  if (credential.cooldown_until && credential.cooldown_until > new Date()) return null;

  const sec = await query<{ api_key_enc: Buffer; api_key_nonce: Buffer }>(
    `SELECT api_key_enc, api_key_nonce FROM api_relay_credentials WHERE id = $1`,
    [String(credential.id)],
    args.runner,
  );
  const row = sec.rows[0];
  if (!row) return null;
  const key = (args.keyFn ?? loadKmsKey)();
  try {
    const apiKey = decryptToBuffer(row.api_key_enc, row.api_key_nonce, key);
    await query(
      `UPDATE codex_route_contexts SET last_used_at = NOW(), expires_at = GREATEST(expires_at, NOW() + INTERVAL '2 hours') WHERE token_hash = $1`,
      [tokenHash],
      args.runner,
    );
    return { modelId: ctx.model_id, group, credential, apiKey };
  } finally {
    zeroBuffer(key);
  }
}

export async function expireCodexRouteContext(token: string): Promise<boolean> {
  const res = await query(
    `UPDATE codex_route_contexts
        SET status = 'expired',
            expires_at = NOW()
      WHERE token_hash = $1
        AND status = 'active'`,
    [hashRouteToken(token)],
  );
  return (res.rowCount ?? 0) > 0;
}

export interface GrokRouteContextCreated {
  token: string;
  group: AccountGroupRow;
  accountId: bigint;
  expiresAt: Date;
}

// Route expiry is an orphaned-secret cleanup boundary, not a turn duration cap.
// Live requests slide it forward; normal terminal/error paths expire immediately.
const GROK_ROUTE_ORPHAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Delegate (container-local turn) grok leases have no bridge billing terminal
 * frame: if the gateway crashes between mint and release, nobody ever expires
 * the row. Instead of the 7-day orphan slide, delegate rows live on a short
 * lease that the gateway heartbeat (60s) and every relay request re-extend;
 * a dead gateway lets the row lapse within minutes and the account cap heals
 * on the next allocation's restore pass.
 */
export const GROK_DELEGATE_ROUTE_TTL_MS = 10 * 60 * 1000;

/**
 * Per-container cap on concurrently held delegate grok leases. A container's
 * gateway mints one route per delegate turn; parallel delegates are bounded
 * far below this. The cap only exists so a misbehaving/compromised container
 * cannot mint-loop the shared subscription pool full for everyone else.
 */
export const MAX_DELEGATE_GROK_LEASES_PER_CONTAINER = 4;

/** Thrown by createGrokRouteContextForModel when a container is over the delegate lease cap. */
export class GrokDelegateLeaseLimitError extends Error {
  constructor(containerId: number, limit: number) {
    super(`container ${containerId} already holds ${limit} active delegate grok route leases`);
    this.name = "GrokDelegateLeaseLimitError";
  }
}

export async function createGrokRouteContextForModel(args: {
  containerId: number;
  userId: bigint;
  modelId: string;
  accountId: bigint;
  slotId: string;
  groupId: bigint;
  runner: PoolClient;
  maxConcurrent: number;
  ttlMs?: number;
  /** Lease origin; decides TTL semantics (see GROK_DELEGATE_ROUTE_TTL_MS). Default bridge. */
  kind?: "bridge" | "delegate";
  /** kind='delegate' only: reject when the container already holds this many active delegate leases. */
  maxDelegatePerContainer?: number;
}): Promise<GrokRouteContextCreated | null> {
  const groups = await listEnabledGroupsForModel({
    modelId: args.modelId,
    kind: "official_oauth",
    provider: "grok",
    runner: args.runner,
  });
  const group = groups.find((candidate) => candidate.id === args.groupId);
  if (!group) return null;
  // The route row, rather than a browser/WebSocket-local timer, is the durable
  // Grok concurrency lease. Serialize count+insert per subscription account so
  // split egress, bridge reconnects, Master restarts, and concurrent Masters
  // cannot exceed the configured account cap.
  await args.runner.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('grok-route:' || $1::text, 0))`,
    [String(args.accountId)],
  );
  const kind = args.kind ?? "bridge";
  if (kind === "delegate" && args.maxDelegatePerContainer !== undefined) {
    // Second-level lock (account first, container second — consistent order,
    // no cycle): serialize concurrent delegate mints from the same container
    // so two racing mints cannot both pass the count below.
    await args.runner.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('grok-route-container:' || $1::text, 0))`,
      [String(args.containerId)],
    );
    const held = await args.runner.query<{ held: string }>(
      `SELECT COUNT(*)::text AS held
         FROM grok_route_contexts
        WHERE container_id = $1 AND kind = 'delegate'
          AND status = 'active' AND expires_at > NOW()`,
      [String(args.containerId)],
    );
    if (BigInt(held.rows[0]?.held ?? "0") >= BigInt(args.maxDelegatePerContainer)) {
      throw new GrokDelegateLeaseLimitError(args.containerId, args.maxDelegatePerContainer);
    }
  }
  const capacity = await args.runner.query<{ active_count: string }>(
    `SELECT COUNT(*)::text AS active_count
       FROM grok_route_contexts
      WHERE account_id = $1 AND status = 'active' AND expires_at > NOW()`,
    [String(args.accountId)],
  );
  if (BigInt(capacity.rows[0]?.active_count ?? "0") >= BigInt(args.maxConcurrent)) return null;
  const token = mintRouteToken();
  const expiresAt = new Date(
    Date.now() +
      (args.ttlMs ?? (kind === "delegate" ? GROK_DELEGATE_ROUTE_TTL_MS : GROK_ROUTE_ORPHAN_TTL_MS)),
  );
  const inserted = await args.runner.query(
      `INSERT INTO grok_route_contexts(
         token_hash, container_id, user_id, account_id, slot_id, model_id, expires_at, kind
       )
       SELECT $1,$2,$3,a.id,$5,$6,$7,$10
         FROM claude_accounts a
        WHERE a.id = $4
          AND a.provider = 'grok'
          AND a.runtime_channel = $8
          AND a.status = 'active'
          AND a.group_id = $9`,
    [
      hashRouteToken(token),
      String(args.containerId),
      String(args.userId),
      String(args.accountId),
      args.slotId,
      normalizeModelId(args.modelId),
      expiresAt,
      getRuntimeChannel(),
      String(group.id),
      kind,
    ],
  );
  return (inserted.rowCount ?? 0) > 0
    ? { token, group, accountId: args.accountId, expiresAt }
    : null;
}

export interface ResolvedGrokRouteContext {
  modelId: string;
  accountId: bigint;
  slotId: string;
  /** 'delegate' rows are container-minted; the relay only serves them under an admitted bill. */
  kind?: "bridge" | "delegate";
}

export async function resolveGrokRouteContext(args: {
  token: string;
  containerId: number;
  userId: bigint;
  runner?: QueryRunner;
}): Promise<ResolvedGrokRouteContext | null> {
  const tokenHash = hashRouteToken(args.token);
  // Kind-dependent slide: bridge rows keep the 7-day orphan-cleanup boundary
  // (terminal billing frames expire them explicitly); delegate rows only ever
  // extend their short heartbeat lease, so a crashed gateway can never park a
  // route in the account cap for a week.
  const res = await query<{ model_id: string; account_id: string; slot_id: string; kind: string }>(
    `UPDATE grok_route_contexts c
        SET last_used_at = NOW(),
            expires_at = GREATEST(
              c.expires_at,
              NOW() + CASE WHEN c.kind = 'delegate'
                           THEN make_interval(secs => $5)
                           ELSE make_interval(secs => $6) END)
       FROM claude_accounts a
      WHERE c.token_hash = $1
        AND c.container_id = $2
        AND c.user_id = $3
        AND c.status = 'active'
        AND c.expires_at > NOW()
        AND a.id = c.account_id
        AND a.provider = 'grok'
        AND a.runtime_channel = $4
        AND a.status = 'active'
      RETURNING c.model_id, c.account_id::text AS account_id, c.slot_id, c.kind`,
    [
      tokenHash,
      String(args.containerId),
      String(args.userId),
      getRuntimeChannel(),
      GROK_DELEGATE_ROUTE_TTL_MS / 1000,
      GROK_ROUTE_ORPHAN_TTL_MS / 1000,
    ],
    args.runner,
  );
  const row = res.rows[0];
  return row
    ? {
        modelId: row.model_id,
        accountId: BigInt(row.account_id),
        slotId: row.slot_id,
        kind: row.kind === "delegate" ? "delegate" : "bridge",
      }
    : null;
}

/**
 * A delegate route is only usable while a delegate billing admission for it is in flight
 * (delegateEngineBillingRuntime admit binds routeTokenHash into the journal ctx). Without
 * this a container could mint a route and skip admission, running Grok unbilled.
 */
export async function hasInflightDelegateGrokBilling(args: {
  token: string;
  containerId: number;
  userId: bigint;
  runner?: QueryRunner;
}): Promise<boolean> {
  const res = await query(
    `SELECT 1 FROM request_finalize_journal
      WHERE user_id = $2 AND container_id = $3 AND state = 'inflight'
        AND ctx->'grokExecutionDescriptor'->>'routeTokenHash' = $1
      LIMIT 1`,
    [hashRouteToken(args.token), String(args.userId), String(args.containerId)],
    args.runner,
  );
  return (res.rowCount ?? 0) > 0;
}

export async function expireGrokRouteContext(token: string): Promise<boolean> {
  const res = await query(
    `UPDATE grok_route_contexts
        SET status = 'expired', expires_at = NOW()
      WHERE token_hash = $1 AND status = 'active'`,
    [hashRouteToken(token)],
  );
  return (res.rowCount ?? 0) > 0;
}

export interface ActiveGrokRouteLease {
  accountId: bigint;
  slotId: string;
}

/** Durable active Grok leases used to rebuild the scheduler's local cap mirror. */
export async function listActiveGrokRouteLeases(
  runner?: QueryRunner,
): Promise<ActiveGrokRouteLease[]> {
  const res = await query<{ account_id: string; slot_id: string }>(
    `SELECT c.account_id::text AS account_id, c.slot_id
       FROM grok_route_contexts c
       JOIN claude_accounts a ON a.id = c.account_id
      WHERE c.status = 'active' AND c.expires_at > NOW()
        AND a.provider = 'grok' AND a.runtime_channel = $1`,
    [getRuntimeChannel()],
    runner,
  );
  return res.rows.map((row) => ({ accountId: BigInt(row.account_id), slotId: row.slot_id }));
}

/** Terminal billing cleanup by durable lease identity (idempotent). */
export async function expireGrokRouteContextByLease(
  accountId: bigint,
  slotId: string,
  runner?: QueryRunner,
  releaseMirror?: (accountId: bigint, slotId: string) => void,
): Promise<boolean> {
  const res = await query<{ account_id: string; slot_id: string }>(
    `UPDATE grok_route_contexts
        SET status = 'expired', expires_at = NOW()
      WHERE ((account_id = $1 AND slot_id = $2) OR slot_id = $3) AND status = 'active'
      RETURNING account_id::text AS account_id, slot_id`,
    [String(accountId), slotId, `hop:${accountId}:${slotId}`],
    runner,
  );
  for (const row of res.rows) {
    const origin = /^hop:([1-9][0-9]*):(.+)$/.exec(row.slot_id);
    if (!origin) continue;
    releaseMirror?.(BigInt(row.account_id), row.slot_id);
    releaseMirror?.(BigInt(origin[1]!), origin[2]!);
  }
  return (res.rowCount ?? 0) > 0;
}

/**
 * Drop durable Grok leases that can no longer belong to a live turn:
 * containers that are no longer active, or a journal already
 * committed/aborted for that slot with no open grok-build dispatch still
 * holding it.
 *
 * allocate() restores every active row into the in-process cap before
 * pick(); without this reap, a billed-and-finished turn occupies the
 * 10-slot account cap for the 7-day orphan TTL. (Delegate rows additionally
 * carry a short heartbeat TTL — see GROK_DELEGATE_ROUTE_TTL_MS — so a crashed
 * gateway on a still-active container heals within minutes without needing a
 * journal match here.)
 */
export async function expireSettledGrokRouteLeases(
  runner?: QueryRunner,
): Promise<number> {
  const res = await query(
    `UPDATE grok_route_contexts c
        SET status = 'expired', expires_at = NOW()
      WHERE c.status = 'active' AND c.expires_at > NOW()
        AND (
          NOT EXISTS (
            SELECT 1 FROM agent_containers ac
             WHERE ac.id = c.container_id
               AND ac.state = 'active'
               AND ac.runtime_kind = 'docker'
          )
          OR (
            EXISTS (
              SELECT 1 FROM request_finalize_journal j
               WHERE ((j.ctx->>'grokSlotId' = c.slot_id AND j.ctx->>'grokAccountId' = c.account_id::text)
                      OR 'hop:' || (j.ctx->>'grokAccountId') || ':' || (j.ctx->>'grokSlotId') = c.slot_id)
                 AND j.state IN ('committed', 'finalizing', 'aborted')
            )
            AND NOT EXISTS (
              SELECT 1 FROM turn_dispatches d
              JOIN request_finalize_journal j2 ON j2.request_id = d.billing_request_id
               WHERE d.model IN ('grok-build', 'grok-build-fast')
                 AND d.status = ANY(ARRAY['admitted','accepted','rejecting'])
                 AND (j2.ctx->>'grokSlotId' = c.slot_id
                      OR 'hop:' || (j2.ctx->>'grokAccountId') || ':' || (j2.ctx->>'grokSlotId') = c.slot_id)
            )
          )
        )`,
    [],
    runner,
  );
  return res.rowCount ?? 0;
}

/**
 * OCV5-424:relay key 的结果交共享策略(429 按 Retry-After 冷却、401 进 auth 冷却并自动
 * 探测、5xx 3 连败冷却),不再只累加 fail_count。未给 outcome 时按 err 推断
 * (`http_<status>` → 按状态分类,其余视为网络故障,不扣分)。
 */
export async function markRelayCredentialFailure(
  id: bigint | string,
  err: string,
  outcome?: PoolOutcome,
): Promise<void> {
  const m = /^http_(\d{3})$/.exec(err);
  const o: PoolOutcome =
    outcome ?? (m ? classifyHttpOutcome(Number(m[1]), null, new Date()) : { kind: "network", detail: err.slice(0, 80) });
  await applyTableMemberOutcome(RELAY_KEY_MEMBERS, String(id), o, err.slice(0, 500));
}

export async function markRelayCredentialSuccess(id: bigint | string): Promise<void> {
  await applyTableMemberOutcome(RELAY_KEY_MEMBERS, String(id), { kind: "success" });
}
