/** Administrative account input, audit projections and PG preconditions.
 * The application owns orchestration of account-pool mutations. */
import { accountCapabilities } from "../providers/accountCapabilities.js";
import { getPool } from "../db/index.js";
import { query } from "../db/queries.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import type {
  AccountPlan, AccountProvider, AccountRow, AccountStatus, CursorCredentialKind,
} from "../account-pool/store.js";
import type { CursorQuotaClass } from "../account-pool/cursorQuota.js";
import { maskEgressProxy } from "./egressProxies.js";

export interface AdminAuditCtx {
  adminId: bigint | number | string;
  ip?: string | null;
  userAgent?: string | null;
  /** 可选:审计写失败回调(生产应挂监控)。默认 stderr。 */
  onAuditError?: (err: unknown) => void;
  /**
   * v1.0.120 feat/codex-disable-rebind:codex 账号被 admin 改成 disabled
   * 时主动触发 fanout actor —— 把仍绑该账号的活跃容器 rebind 到新 active 账号。
   *
   * 不在本模块直接 import `enqueueCodexDisableFanout` 是为了避免 admin 包反向
   * 依赖 account-pool 的运行时单例(fanout 依赖 selfHostId / putRemoteCodexAuth
   * 这些只能在 `registerCommercial` 启动期组装的 deps)。改由 index.ts wiring
   * 阶段闭包注入。
   *
   * 未注入 = 静默忽略(测试 / 单进程小型部署),由 acquire / M1 兜底。
   */
  triggerCodexDisableFanout?: (accountId: bigint) => void;
}

// bestEffortAudit 本地实现已收口到 audit.ts writeAdminAuditBestEffort(整改批:
// 五处复制粘贴的失败行为收敛为单一权威,action 收窄为注册表字面量类型)。

export { maskEgressProxy };

/** AccountRow 序列化到 audit 安全子集:固定字段,永远不含密文/nonce。 */
export function snapshotForAudit(r: AccountRow): Record<string, unknown> {
  const { usesSand } = accountCapabilities(r.provider);
  return {
    id: r.id.toString(),
    provider: r.provider,
    label: r.label,
    plan: r.plan,
    status: r.status,
    health_score: r.health_score,
    group_id: r.group_id !== null ? r.group_id.toString() : null,
    egress_proxy: maskEgressProxy(r.egress_proxy),
    egress_proxy_id: r.egress_proxy_id !== null ? r.egress_proxy_id.toString() : null,
    cursor_sand_enabled: usesSand ? r.cursor_sand_enabled : null,
    cursor_credential_kind: usesSand ? r.cursor_credential_kind : null,
  };
}

// ─── Create ────────────────────────────────────────────────────────

export interface AdminCreateAccountInput {
  /**
   * V3 provider(默认 'claude' 与 v2 行为一致)。
   * provider='codex' / 'grok' 必须有 oauth_refresh_token。
   */
  provider?: AccountProvider;
  label: string;
  plan: AccountPlan;
  oauth_token: string;
  oauth_refresh_token?: string | null;
  oauth_expires_at?: Date | string | null;
  oauth_principal_type?: string | null;
  oauth_principal_id?: string | null;
  /**
   * 0064 — Anthropic 订阅周期到期日(可选,管理员手填)。
   *   - undefined / null → 不设置(列保持 NULL,scheduler 按中性 1.0 对待)
   *   - Date / ISO string → 解析后写入
   */
  subscription_end_at?: Date | string | null;
  /**
   * 0055 — claude/codex/grok 必填代理池 entry id。
   * provider='cursor' 走容器内 CLI 直连,允许省略。
   */
  egress_proxy_id?: bigint | string | null;
  /** Optional V1 account group binding. Claude accounts default to the first official OAuth group. */
  group_id?: bigint | string | null;
  cursor_sand_enabled?: boolean;
  cursor_quota_class?: CursorQuotaClass;
  /**
   * 0257 — Cursor 凭据类型。默认 'api_key'(crsr_ key,走 exchange)。
   * 'session' = loginDeepControl PKCE 登录得到的账号 session
   * (oauth_token=accessToken JWT,oauth_refresh_token=refreshToken JWT),
   * 仅 Sand 平面可用,必须带登录时使用的 machine id。
   */
  cursor_credential_kind?: CursorCredentialKind;
  cursor_machine_id?: string | null;
  cursor_auth_id?: string | null;
}

/**
 * 0055 — 代理池 entry 存在性预检。FK 23503 在 PG 层会变 500,提前 SELECT 给 400。
 * 不校验 status='active' / 不校验 url_enc 完整性 — 仅存在性。
 */
export async function ensureEgressProxyExistsOrThrow(id: string): Promise<void> {
  const r = await getPool().query<{ id: string }>(
    `SELECT id::text AS id FROM egress_proxies WHERE id = $1::bigint`,
    [id],
  );
  if (r.rowCount === 0) throw new RangeError("invalid_egress_proxy_id_not_found");
}

/**
 * 0070 — 判断 pg error 是否为 account_uuid 唯一索引冲突。
 *
 * unique partial index `idx_ca_account_uuid_uq`(0070 migration)在 admin 重复
 * 录入同一 Anthropic 账号时报 23505。本函数不读 message(可能含 uuid 明文),
 * 仅靠 code + constraint name 判断,避免日志/异常路径泄露 uuid。
 */
export function isAccountUuidUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; constraint?: unknown };
  if (e.code !== "23505") return false;
  // pg driver 在 unique index 冲突时把 index 名放 constraint
  return typeof e.constraint === "string" && e.constraint === "idx_ca_account_uuid_uq";
}

/**
 * 反封 #1 — 判断是否命中"claude 一号一代理"唯一索引(0250
 * idx_claude_accounts_egress_proxy_uniq)。命中 = 该住宅代理已被另一个 claude 账号占用。
 */
export function isEgressProxyUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; constraint?: unknown };
  return (
    e.code === "23505" &&
    typeof e.constraint === "string" &&
    e.constraint === "idx_claude_accounts_egress_proxy_uniq"
  );
}

/**
 * 反封 #1 — claude 一号一代理预检。必须与
 * `idx_claude_accounts_egress_proxy_uniq`(provider=claude AND status=active)
 * 一致:disabled/cooldown/banned 行可留审计,不占坑。
 */
export const CLAUDE_EGRESS_OCCUPIED_SQL = `SELECT COUNT(*)::text AS c FROM claude_accounts
      WHERE provider = 'claude' AND status = 'active' AND egress_proxy_id = $1::bigint`;

export async function ensureEgressProxyNotBoundToOtherClaude(proxyId: string): Promise<void> {
  const r = await getPool().query<{ c: string }>(CLAUDE_EGRESS_OCCUPIED_SQL, [proxyId]);
  if (r.rows[0] && r.rows[0].c !== "0") {
    throw new RangeError("egress_proxy_already_bound_to_claude");
  }
}

// ─── Patch ────────────────────────────────────────────────────────

export interface AdminPatchAccountInput {
  /**
   * provider 不可改 — admin layer 显式拒绝(决策 R);store 层 UpdateAccountPatch
   * 也未把 provider 列暴露,本字段仅用于让 HTTP 早期 reject。
   */
  provider?: never;
  label?: string;
  plan?: AccountPlan;
  status?: AccountStatus;
  health_score?: number;
  oauth_token?: string;
  oauth_refresh_token?: string | null;
  oauth_expires_at?: Date | string | null;
  /**
   * 0064 — 订阅周期到期日。
   *   - undefined → 不动
   *   - Date / ISO string → 解析后写入
   *   - null → 显式清空
   */
  subscription_end_at?: Date | string | null;
  /**
   * 0055 — undefined = 不动;bigint/string = 换池 entry id。
   * 不接受 null:CHECK constraint 要求账号生命周期内 egress_proxy_id 永远 NOT NULL。
   * raw `egress_proxy` 文本字段已不再支持(由 0055 锁死为 NULL)。
   */
  egress_proxy_id?: bigint | string;
  /** Optional group binding. undefined = no change; null = unassign. */
  group_id?: bigint | string | null;
  /**
   * 0038 — 重新分配 egress host。
   *   - undefined = 不动
   *   - null = 清空(账号 egress 由 dispatcher 决定:plain proxy > egress_target mTLS > master)
   *   - "auto" = 走 pickAndAssignEgressHost(选最少账号的合格 host)
   *   - "<uuid>" = 直接绑该 host(校验必须 ready+endpoint+cert+psk 齐全)
   */
  egress_host_uuid?: string | null;
  cursor_sand_enabled?: boolean;
  cursor_quota_class?: CursorQuotaClass;
}

// ─── Delete ──────────────────────────────────────────────────────

/**
 * 删除被 active per-container codex 容器引用的 codex 账号会让容器进无法访问的
 * 死状态(plan v3 决策 B / migration 0054 RESTRICT 兜底说明)。
 * adminDeleteAccount 抛此 Error 时,HTTP 应返 409。
 */
export class AccountHasActiveCodexBindingsError extends Error {
  readonly code = "ACCOUNT_HAS_ACTIVE_CODEX_BINDINGS";
  readonly active_binding_count: number;
  constructor(active_binding_count: number) {
    super(`codex account has ${active_binding_count} active container binding(s); cannot delete`);
    this.name = "AccountHasActiveCodexBindingsError";
    this.active_binding_count = active_binding_count;
  }
}

/** The binding test and the optional non-active cleanup stay in the same
 * channel and SQL owner. Active bindings always win over force. */
export async function checkAccountRemoval(
  before: AccountRow,
  id: bigint | string,
  opts: { force?: boolean },
): Promise<void> {
  // 决策 B + migration 0054:codex 账号若有 active 容器绑定,先返 409 阻止
  if (accountCapabilities(before.provider).managesContainerBindings) {
    // P1d 防御:删 codex 账号的绑定计数 + force 清绑都按本实例 channel —— 否则 v3 admin 删账号
    // 会被 v5 active 绑定阻塞、force 还会清掉 v5 非 active 行的 codex_account_id(跨 channel 变更)。
    const activeCount = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c
       FROM agent_containers
       WHERE codex_account_id = $1 AND state = 'active' AND runtime_channel = $2
         AND runtime_kind = 'docker'`,
      [String(id), getRuntimeChannel()],
    );
    const n = Number(activeCount.rows[0]?.c ?? "0");
    if (n > 0) {
      throw new AccountHasActiveCodexBindingsError(n);
    }
    // force=true:把 stopped/vanished 容器的 codex_account_id 置 NULL,
    // 让 RESTRICT FK 不再阻挡 DELETE。
    if (opts.force === true) {
      await query(
        `UPDATE agent_containers
         SET codex_account_id = NULL
         WHERE codex_account_id = $1 AND state <> 'active' AND runtime_channel = $2
           AND runtime_kind = 'docker'`,
        [String(id), getRuntimeChannel()],
      );
    }
  }
}

// ─── Recent users (cross-tab deeplink) ─────────────────────────────

export interface AccountRecentUserView {
  user_id: string;
  email: string | null;
  request_count: number;
  last_used_at: string;
}

/**
 * 列出最近 `hours` 小时内"使用过这个账号"的用户(按请求量倒序)。
 *
 * 走 idx_ur_account (account_id, created_at DESC)(0002 建)。
 * COUNT(*) 在 PG 是 int8 — node-pg 默认转字符串,这里 ::int 强制返回 number,
 * 避免前端 `=== 0` 严格比较失效。
 */
export async function getAccountRecentUsers(
  accountId: bigint | string,
  hours = 24,
  limit = 20,
): Promise<AccountRecentUserView[]> {
  const id = typeof accountId === "bigint" ? accountId.toString() : accountId;
  if (!/^[1-9][0-9]{0,19}$/.test(id)) {
    throw new RangeError("invalid_account_id");
  }
  const h = Number.isInteger(hours) && hours > 0 && hours <= 24 * 30 ? hours : 24;
  const lim = Number.isInteger(limit) && limit > 0 && limit <= 100 ? limit : 20;
  const r = await query<{
    user_id: string;
    email: string | null;
    request_count: number;
    last_used_at: Date;
  }>(
    `SELECT u.id::text AS user_id,
            u.email,
            COUNT(*)::int AS request_count,
            MAX(ur.created_at) AS last_used_at
       FROM usage_records ur
       JOIN users u ON u.id = ur.user_id
      WHERE ur.account_id = $1::bigint
        AND ur.created_at > NOW() - ($2::int || ' hours')::interval
   GROUP BY u.id, u.email
   ORDER BY request_count DESC
      LIMIT $3::int`,
    [id, h, lim],
  );
  return r.rows.map((row) => ({
    user_id: row.user_id,
    email: row.email,
    request_count: Number(row.request_count),
    last_used_at: row.last_used_at.toISOString(),
  }));
}
