/** Identity and usage fields of an upstream request, independent of HTTP handling. */
/**
 * 从请求 metadata 提取 session_id,写入 usage_records.session_id 用于「按会话消耗」聚合。
 *
 * Anthropic API 标准 metadata schema 只有 `user_id: string` 一个字段。Claude Code CLI
 * 把多字段编码成 JSON 塞进 `user_id`(`device_id` / `account_uuid` / `session_id`),
 * 见 claude-code-best/src/services/api/claude.ts:485-510。如果只看顶层
 * `metadata.session_id`,所有 Claude Code 客户端都会落 NULL → 「按会话消耗」表永远空。
 *
 * 提取顺序:
 *   1. 显式顶层 `metadata.session_id`(优先,任何客户端可主动传)
 *   2. 解析 `metadata.user_id` 为 JSON,若是 plain object 且 `session_id` 是 string,提取
 *
 * 任何路径异常都返回 null:
 *   - JSON 不是 object / 是 array / parse 失败 / session_id 类型不对 / trim 后为空
 * trim 是因为 zod schema 已经允许 ≤256 字符,但中间空白不应阻断 fallback;truncate 到 256
 * 是兜底防御(zod schema 上限若被改大或绕过,DB 列也是 VARCHAR(256))。
 *
 * 安全:此函数只产出"分组键",最终 SQL 在 handlers.ts 始终先 `WHERE user_id = $1` 隔离,
 * 任何客户端伪造 session_id 也只影响自己的聚合视图。
 */
export function extractSessionId(
  metadata: { user_id?: string; session_id?: string } | undefined,
): string | null {
  return extractUsageAttribution(metadata).sessionId;
}

/** delegate 计费归因在 `metadata.user_id` JSON 里占用的键(gateway 经 CCB
 *  `CLAUDE_CODE_EXTRA_METADATA` env 注入;`oc_` 前缀 = OpenClaude 内部键命名空间,
 *  CCB 自有键 device_id/account_uuid/session_id 永不冲突)。 */
export const OC_ATTR_MODE_KEY = "oc_mode";
export const OC_ATTR_PARENT_SESSION_KEY = "oc_parent_session_id";
export const OC_ATTR_DELEGATE_AGENT_KEY = "oc_delegate_agent_id";
export const OC_ATTR_TURN_KEY = "oc_turn_key";
export const OC_ATTR_PARENT_TURN_KEY = "oc_parent_turn_key";

/**
 * 计费归因(usage_records 落库维度)。
 *
 * - `sessionId`:既有语义不变 —— 引擎原生会话 id(CCB UUID),
 *   用于会话聚合与 pending cost 折叠，**禁止**改成客户端会话 id。
 *   逻辑 turn 免单独立按 turnKey / parentTurnKey 归因。
 * - `mode`:'delegate' 当且仅当 user_id JSON 带 `oc_mode:"delegate"`(gateway 只对
 *   delegate 子会话注入);其余(普通 chat/cron/webhook/未打标旧容器)一律 'chat',
 *   与既有行为逐字节一致。
 * - `parentSessionId`:delegate 所属的父**客户端**会话 id(web-*;父会话不在内存时
 *   退化为容器内部 parentSessionKey,映射链见 gateway server.ts delegate 注入点)。
 * - `delegateAgentId`:委派目标 agent id(hidden-reviewer 同样打标)。
 *
 * 非 delegate 模式下 parent/delegateAgent 强制 null —— 防止客户端只伪造零散键
 * 造成"chat 行挂 delegate 归因"的脏组合。伪造整套 delegate 键的影响面与
 * extractSessionId 相同:只污染伪造者自己的聚合视图(settle SQL 恒 WHERE user_id)。
 */
export interface UsageAttribution {
  sessionId: string | null;
  mode: "chat" | "delegate" | "auto_dream";
  parentSessionId: string | null;
  delegateAgentId: string | null;
  turnKey: string | null;
  parentTurnKey: string | null;
}

/**
 * OCV5-392: a chat-attributed request carrying CCB's `cc_workload=auto-dream` tag
 * (extractCcWorkload) is background memory consolidation. Settlement still writes
 * mode / reason 'chat' and tags both rows workload='auto_dream' (0304). Delegate attribution wins:
 * it already names a parent session and agent. Only the label changes; the amount
 * and admission are the same as a chat call.
 */
export function applyWorkloadMode(attribution: UsageAttribution, workload: string | null): UsageAttribution {
  return attribution.mode === "chat" && workload === "auto-dream"
    ? { ...attribution, mode: "auto_dream" }
    : attribution;
}

const CHAT_ATTRIBUTION: Omit<UsageAttribution, "sessionId"> = {
  mode: "chat",
  parentSessionId: null,
  delegateAgentId: null,
  turnKey: null,
  parentTurnKey: null,
};

function cleanAttrString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed ? trimmed.slice(0, 256) : null;
}

function cleanTurnKey(v: unknown): string | null {
  return typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : null;
}

function attributionFields(uid: string | undefined): Record<string, unknown> | null {
  if (typeof uid !== "string" || !uid) return null;
  try {
    const p: unknown = JSON.parse(uid);
    return p && typeof p === "object" && !Array.isArray(p) ? p as Record<string, unknown> : null;
  } catch {
    // A non-JSON user_id is valid and carries no structured attribution.
    return null;
  }
}

export function extractUsageAttribution(
  metadata: { user_id?: string; session_id?: string } | undefined,
): UsageAttribution {
  // user_id JSON 只 parse 一次,session_id 与归因键同源提取。
  const parsed = attributionFields(metadata?.user_id)

  // session_id:1) 显式顶层优先 2) fallback 从 user_id JSON 提取(语义与旧
  // extractSessionId 逐字节一致)。
  const explicit = metadata?.session_id?.trim();
  const sessionId = explicit
    ? explicit.slice(0, 256)
    : cleanAttrString(parsed?.session_id);

  if (parsed?.[OC_ATTR_MODE_KEY] !== "delegate") {
    return {
      sessionId,
      ...CHAT_ATTRIBUTION,
      turnKey: cleanTurnKey(parsed?.[OC_ATTR_TURN_KEY]),
    };
  }
  return {
    sessionId,
    mode: "delegate",
    parentSessionId: cleanAttrString(parsed[OC_ATTR_PARENT_SESSION_KEY]),
    delegateAgentId: cleanAttrString(parsed[OC_ATTR_DELEGATE_AGENT_KEY]),
    turnKey: cleanTurnKey(parsed[OC_ATTR_TURN_KEY]),
    parentTurnKey: cleanTurnKey(parsed[OC_ATTR_PARENT_TURN_KEY]),
  };
}

/**
 * 把 `metadata.user_id` 这个 SDK 标准字段(CCB 那侧 jsonStringify 的 JSON 串)里的
 * `device_id` 改写为选号账号的 `pinned_user_id`。
 *
 * 反风控背景:CCB 在 `claude-code-best/src/services/api/claude.ts:501` 构造
 * `metadata.user_id = JSON.stringify({device_id, account_uuid, session_id, ...})`,
 * 其中 `device_id` 来自容器内 `~/.claude.json` userID(每个新容器随机生成 64 hex)。
 * 这条字符串随 POST body 直达 Anthropic 网关日志(`metadata` 是 Anthropic SDK 一级
 * 字段)。容器按需短命 → 同一 OAuth account_uuid 关联大量短命 device_id → 典型
 * 号商指纹。
 *
 * 修复策略:在 master 反代层把 device_id 锚定到账号身份(`pinned_user_id`, 0067
 * migration 注入 schema DEFAULT + NOT NULL + CHECK + UNIQUE),让 Anthropic 看到
 * "account_uuid ↔ device_id" 1:1 永久绑定。
 *
 * 行为(fail-open 全部场景保留可用性,不抹掉账号已有的 account_uuid/session_id):
 *   - `userIdStr` 为 undefined/空串 → 返回 `{"device_id": pinnedUserId}` 的最小 JSON
 *   - 合法 JSON plain object → 注入/覆盖 device_id,保留其他字段(account_uuid/session_id/extras)
 *   - 合法 JSON 但非 plain object(数组/primitive)→ 保持原值不动(对齐
 *     `extractSessionId` 既有口径,见本文件 line 311-334)
 *   - 非法 JSON → 保持原值不动(避免把诡异输入推到 Anthropic 网关引发新风控)
 */
export function rewriteMetadataDeviceId(
  userIdStr: string | undefined,
  pinnedUserId: string,
): string {
  if (!userIdStr) {
    return JSON.stringify({ device_id: pinnedUserId });
  }
  try {
    const parsed: unknown = JSON.parse(userIdStr);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify({
        ...(parsed as Record<string, unknown>),
        device_id: pinnedUserId,
      });
    }
    // 不是 plain object(含数组、primitive):保持原值不改
    return userIdStr;
  } catch {
    // 非 JSON:保持原值
    return userIdStr;
  }
}

/**
 * Phase 6 配套:把 `metadata.user_id` 里的 `account_uuid` 重写为该请求选中
 * OAuth account 在 Anthropic 端的真 UUID(0070 migration `claude_accounts.account_uuid`)。
 *
 * 背景:Phase 5 builder 在 pickUpstream 之前跑(input token 估算锁),不知道
 * 哪个 OAuth account 会被选中 → account_uuid 用 HMAC 占位。容器路径里 CCB
 * 写本地 `~/.claude.json` 的 account_uuid 也可能跟 master 后续 pick 选的号
 * 不同号。本 hook 在 master applyUpstreamAuth 选号后统一对齐到真 UUID。
 *
 * **strict 双态(Codex round 1 BLOCKER 1)**:
 *   - `strict=false`(fail_open / off):malformed / 非 object 输入 → 保持原值,
 *     避免把诡异输入推到 Anthropic 网关引发新风控(fail-open 全场景可用性)。
 *     与 `rewriteMetadataDeviceId` 同型。
 *   - `strict=true`(fail_closed):H6 invariant **强保证**,无论客户端发什么
 *     形态都 normalize 到含 account_uuid 的最小 JSON object;malformed / 非
 *     object → 用 `{"account_uuid": pinnedAccountUuid}` 整个替换。这是 fail_closed
 *     语义的关键 — "我们承诺上游永远看到对齐的 account_uuid",字符串层不再
 *     fail-open。容器路径下客户端可能发任意形态 metadata.user_id,
 *     不能因为客户端 misbehavior 就让 H6 漏出。
 *
 * 分支表:
 *
 *   userIdStr      | strict=false (fail_open)              | strict=true (fail_closed)
 *   ---------------+---------------------------------------+---------------------------
 *   undefined/""   | {"account_uuid": pinnedAccountUuid}   | 同 fail_open
 *   JSON object    | spread + 覆盖 account_uuid            | 同 fail_open
 *   JSON array     | 保持原值                              | {"account_uuid": pinnedAccountUuid}
 *   JSON primitive | 保持原值                              | {"account_uuid": pinnedAccountUuid}
 *   非法 JSON      | 保持原值                              | {"account_uuid": pinnedAccountUuid}
 */
export function rewriteMetadataAccountUuid(
  userIdStr: string | undefined,
  pinnedAccountUuid: string,
  strict = false,
): string {
  if (!userIdStr) {
    return JSON.stringify({ account_uuid: pinnedAccountUuid });
  }
  try {
    const parsed: unknown = JSON.parse(userIdStr);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return JSON.stringify({
        ...(parsed as Record<string, unknown>),
        account_uuid: pinnedAccountUuid,
      });
    }
    // 非 object JSON(数组 / primitive)— strict 下强 normalize,否则保持原值
    if (strict) {
      return JSON.stringify({ account_uuid: pinnedAccountUuid });
    }
    return userIdStr;
  } catch {
    // 非法 JSON — strict 下强 normalize,否则保持原值
    if (strict) {
      return JSON.stringify({ account_uuid: pinnedAccountUuid });
    }
    return userIdStr;
  }
}
