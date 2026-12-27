/** Admission rules shared by the create, patch and lifecycle paths. No admin or HTTP context. */
import {
  CURSOR_MACHINE_ID_PATTERN,
  CURSOR_SESSION_TOKEN_PATTERN,
  cursorSessionTokenExpiryMs,
} from "@openclaude/protocol";
import { accountCapabilities, hasCursorSession } from "../providers/accountCapabilities.js";
import { fetchAnthropicAccountUuid } from "./anthropicProfile.js";
import { normalizeCursorApiKey, scheduleCursorAuthSync } from "./cursorMaterializer.js";
import { isCursorQuotaClass, type CursorQuotaClass } from "./cursorQuota.js";
import { scheduleCursorSandPreparation } from "./cursorSandActor.js";
import { getPool } from "../db/index.js";
import { assertEligibleEgressHost, reassignEgressHost } from "./egressAssignment.js";
import { getDispatcherForAccount } from "./egressDispatcher.js";
import { getAccountGroup, listAccountGroups, type AccountGroupRow } from "./groups.js";
import {
  ACCOUNT_PLANS, ACCOUNT_STATUSES, isCursorCredentialKind,
  type AccountPlan, type AccountProvider, type AccountRow, type AccountStatus,
  type CursorCredentialKind, type UpdateAccountPatch,
} from "./store.js";

export function scheduleAccountSync(row: AccountRow, reason: string): void {
  if (!accountCapabilities(row.provider).usesSand) return;
  scheduleCursorAuthSync(reason);
  scheduleCursorSandPreparation(reason);
}

function isPositiveBigintId(id: unknown): id is string | number | bigint {
  if (typeof id === "bigint") return id > 0n;
  if (typeof id === "number") return Number.isInteger(id) && id > 0;
  if (typeof id === "string") return /^[1-9][0-9]{0,19}$/.test(id);
  return false;
}

function assertAccountGroupCompatible(group: AccountGroupRow, provider: AccountProvider): void {
  if (group.kind === "official_oauth" && group.provider === provider) return;
  throw new RangeError("unsupported_account_group_for_provider");
}

async function resolveDefaultOfficialOAuthGroupId(provider: AccountProvider): Promise<string | null> {
  const groups = await listAccountGroups();
  const g = groups.find((row) => row.kind === "official_oauth" && row.provider === provider);
  return g ? g.id.toString() : null;
}

export async function normalizeGroupIdForAccount(
  provider: AccountProvider,
  raw: bigint | string | number | null | undefined,
  opts: { defaultOfficialOAuthGroup?: boolean } = {},
): Promise<string | null | undefined> {
  if (raw === undefined) {
    if (opts.defaultOfficialOAuthGroup === true) return resolveDefaultOfficialOAuthGroupId(provider);
    return undefined;
  }
  if (raw === null || raw === "") return null;
  if (!isPositiveBigintId(raw)) throw new RangeError("invalid_group_id");
  const group = await getAccountGroup(String(raw));
  if (!group) throw new RangeError("group_not_found");
  assertAccountGroupCompatible(group, provider);
  return String(raw);
}

/** Both enrollment and rotation require a complete, session with more than one minute left. */
function parseSessionAccess(raw: string) {
  const token = raw.trim();
  if (!CURSOR_SESSION_TOKEN_PATTERN.test(token)) throw new RangeError("invalid_cursor_session_token");
  const expMs = cursorSessionTokenExpiryMs(token);
  if (expMs === null) throw new RangeError("invalid_cursor_session_token");
  if (expMs <= Date.now() + 60_000) throw new RangeError("cursor_session_token_expired");
  return { token, expMs };
}

function optionalCursorAuthId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw new RangeError("invalid_cursor_auth_id");
  }
  return value;
}

export function prepareAccountCredential(provider: AccountProvider, input: {
  oauth_token: string;
  oauth_refresh_token?: string | null;
  cursor_credential_kind?: CursorCredentialKind;
  cursor_machine_id?: string | null;
  cursor_auth_id?: string | null;
  cursor_sand_enabled?: boolean;
}): {
  capabilities: ReturnType<typeof accountCapabilities>;
  oauthToken: string;
  cursorCredentialKind: CursorCredentialKind;
  cursorMachineId: string | null;
  cursorAuthId: string | null;
  cursorSessionExpiresAt: Date | null;
} {
  // 0257 — Cursor 凭据类型:api_key(默认)走 crsr_ 归一化;session 是账号
  // session JWT,不能过 normalizeCursorApiKey(会拒),改为校验 JWT 形状 + exp。
  const capabilities = accountCapabilities(provider);
  const cursorCredentialKind: CursorCredentialKind = input.cursor_credential_kind ?? "api_key";
  if (!isCursorCredentialKind(cursorCredentialKind)) throw new RangeError("invalid_cursor_credential_kind");
  if (cursorCredentialKind === "session" && !capabilities.usesSand) {
    throw new RangeError("cursor_credential_kind_requires_cursor_provider");
  }
  if (!capabilities.usesSand && (input.cursor_machine_id || input.cursor_auth_id)) {
    throw new RangeError("cursor_credential_kind_requires_cursor_provider");
  }
  let cursorMachineId: string | null = null;
  let cursorAuthId: string | null = null;
  let cursorSessionExpiresAt: Date | null = null;
  if (cursorCredentialKind === "session") {
    const { expMs } = parseSessionAccess(input.oauth_token);
    cursorSessionExpiresAt = new Date(expMs);
    if (typeof input.oauth_refresh_token !== "string" || !CURSOR_SESSION_TOKEN_PATTERN.test(input.oauth_refresh_token.trim())) {
      throw new RangeError("invalid_cursor_session_refresh_token");
    }
    if (typeof input.cursor_machine_id !== "string" || !CURSOR_MACHINE_ID_PATTERN.test(input.cursor_machine_id)) {
      throw new RangeError("invalid_cursor_machine_id");
    }
    cursorMachineId = input.cursor_machine_id;
    cursorAuthId = optionalCursorAuthId(input.cursor_auth_id);
    if (input.cursor_sand_enabled === false) throw new RangeError("cursor_session_requires_sand");
  } else if (input.cursor_machine_id || input.cursor_auth_id) {
    throw new RangeError("cursor_machine_id_requires_session_kind");
  }
  const oauthToken = capabilities.usesSand
    ? (cursorCredentialKind === "session" ? input.oauth_token.trim() : normalizeCursorApiKey(input.oauth_token))
    : input.oauth_token;
  return { capabilities, oauthToken, cursorCredentialKind, cursorMachineId, cursorAuthId, cursorSessionExpiresAt };
}

export function validateAccountPatch(patch: {
  cursor_quota_class?: CursorQuotaClass;
  plan?: AccountPlan;
  status?: AccountStatus;
  health_score?: number;
  label?: string;
  oauth_token?: string;
  oauth_refresh_token?: string | null;
}): void {
  if (patch.cursor_quota_class !== undefined && !isCursorQuotaClass(patch.cursor_quota_class)) {
    throw new RangeError("invalid_cursor_quota_class");
  }
  if (patch.plan !== undefined && !ACCOUNT_PLANS.includes(patch.plan)) {
    throw new RangeError("invalid_plan");
  }
  if (patch.status !== undefined && !ACCOUNT_STATUSES.includes(patch.status)) {
    throw new RangeError("invalid_status");
  }
  if (patch.health_score !== undefined) {
    if (!Number.isInteger(patch.health_score) || patch.health_score < 0 || patch.health_score > 100) {
      throw new RangeError("invalid_health_score");
    }
  }
  if (patch.label !== undefined) {
    if (typeof patch.label !== "string" || patch.label.trim().length === 0 || patch.label.length > 120) {
      throw new RangeError("invalid_label");
    }
  }
  validateTokenPatch(patch);
}

function validateTokenPatch(patch: {
  oauth_token?: string;
  oauth_refresh_token?: string | null;
}): void {
  if (patch.oauth_token !== undefined) {
    if (typeof patch.oauth_token !== "string" || patch.oauth_token.length === 0) {
      throw new RangeError("invalid_oauth_token");
    }
  }
  if (patch.oauth_refresh_token !== undefined && patch.oauth_refresh_token !== null) {
    if (typeof patch.oauth_refresh_token !== "string" || patch.oauth_refresh_token.length === 0) {
      throw new RangeError("invalid_oauth_refresh_token");
    }
  }
}

export function patchAccountCredential(
  before: AccountRow,
  patch: { oauth_token?: string; oauth_refresh_token?: string | null; cursor_sand_enabled?: boolean },
  expiresAt: Date | null | undefined,
  storePatch: UpdateAccountPatch,
): void {
  // 0257 — session 凭据行:token 是 Cursor session JWT,不能过 crsr_ 归一化;
  // 只能换成另一条合法 session JWT(同 machine id 下的重新登录),且不可关 Sand。
  const isCursorSession = hasCursorSession(before);
  if (isCursorSession && patch.cursor_sand_enabled === false) {
    throw new RangeError("cursor_session_requires_sand");
  }
  if (patch.oauth_token !== undefined) {
    if (isCursorSession) {
      const { token, expMs } = parseSessionAccess(patch.oauth_token);
      storePatch.token = token;
      if (expiresAt === undefined) storePatch.oauth_expires_at = new Date(expMs);
    } else {
      storePatch.token = accountCapabilities(before.provider).usesSand ? normalizeCursorApiKey(patch.oauth_token) : patch.oauth_token;
    }
  }
  if (patch.oauth_refresh_token !== undefined) {
    if (isCursorSession) {
      if (typeof patch.oauth_refresh_token !== "string" || !CURSOR_SESSION_TOKEN_PATTERN.test(patch.oauth_refresh_token.trim())) {
        throw new RangeError("invalid_cursor_session_refresh_token");
      }
      storePatch.refresh = patch.oauth_refresh_token.trim();
    } else {
      storePatch.refresh = patch.oauth_refresh_token;
    }
  }
}

/** New accounts have no id: isolate the profile dispatcher's cache and never fall back to direct. */
export async function resolveNewAccountUuid(
  oauthToken: string, egressProxyId: string, proxyUrl: string | null,
): Promise<string> {
  if (proxyUrl === null) {
    throw new RangeError("egress_proxy_not_active");
  }
  const dispatcher = await getDispatcherForAccount(
    `admin-create:${egressProxyId}`,
    proxyUrl,
    null,
  );
  if (dispatcher === undefined) {
    // egressDispatcher 已 log warn(URL 解析挂);admin 路径不能 fall back 到默认
    // 出口(会造成 profile/chat IP 分叉),直接 400。
    throw new RangeError("egress_proxy_invalid");
  }
  const r = await fetchAnthropicAccountUuid(oauthToken, dispatcher, {
    retryOnTransient: true,
  });
  if (r.kind !== "ok") {
    // detail 已脱敏但不外露(避免泄露内部 kind 细节给 admin UI 之外的层);
    // 仅 kind 上 UI:token_invalid / http_4xx / http_5xx / network / bad_shape。
    throw new RangeError(`uuid_fetch_failed:${r.kind}`);
  }
  return r.uuid;
}

/** Explicit assignments are preflighted before token or label changes. */
export async function validateEgressChange(hostId: string): Promise<void> {
  if (typeof hostId !== "string" || hostId.length === 0) throw new RangeError("invalid_egress_host_uuid");
  if (hostId === "auto") return;
  if (!/^[0-9a-fA-F-]{36}$/.test(hostId)) throw new RangeError("invalid_egress_host_uuid");
  await assertEligibleEgressHost(hostId);
}

/** Keep the audit projection paired with the actual reassignment, after store update. */
export async function applyEgressChange(id: bigint | string, hostId: string | null) {
  const beforeRow = await getPool().query<{ egress_host_uuid: string | null }>(
    "SELECT egress_host_uuid FROM claude_accounts WHERE id = $1",
    [String(id)],
  );
  const before = beforeRow.rowCount === 0 ? null : beforeRow.rows[0]!.egress_host_uuid;
  const after = await reassignEgressHost(id, hostId);
  return { before, after };
}
