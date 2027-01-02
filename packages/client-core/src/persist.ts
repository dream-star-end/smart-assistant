/**
 * v5 会话本地持久层 —— IndexedDB 封装（按 user 命名空间）+ 历史合并纯函数。
 *
 * 设计取舍（系统架构视角）：
 *  - **权威分层**：server（gateway listSessions/getSession）是会话历史的 canonical 源；
 *    IndexedDB 只是「reload 不丢本地会话」的镜像缓存与断点续传游标载体。合并策略
 *    server-wins / 按 id 幂等（见 mergeFullServerWins / applyServerIncremental）。
 *  - **隐私按 user 命名空间**：每个用户一个独立 DB（dbNameForUser），换账号天然隔离
 *    （用户 B 永远读不到用户 A 的 DB），登出再额外 wipe 当前 user 的 DB（类比 P5 媒体
 *    缓存按 authKey 失效）。
 *  - **优雅降级**：无 IndexedDB 实现（SSR / jsdom 测试 / 隐私模式 / 存储被禁）时所有
 *    I/O 解析为 no-op/空，绝不抛——持久化是增强项，缺失不阻断对话。
 *  - **可测性**：IDBFactory 可注入（默认 globalThis.indexedDB），合并/命名空间为纯函数，
 *    无需真实 IndexedDB 即可单测核心逻辑。
 */
import { latestAgentInput, nativeGroup } from "./chat/nativeDelegation";
import { TEAM_CARD_CLIENT_DISPLAY_FIELDS } from "@openclaude/protocol/teamCards";
import { normalizeTurnErrorCode } from "@openclaude/protocol/turnErrorTaxonomy";
import type {
  BashTail,
  ChatMessage,
  ChildBlock,
  TimelineBashTailEvidence,
} from "./chat/model";
import { agentGroupRunId, isServerAuthoredRow } from "./chat/model";
import { repairPostFinalProcessOrder } from "./chat/order";
import {
  collapsedAnchorTerminalKind,
  isSealedDispatchFailure,
  isStaleSoftBoxReplaySnapshot,
  isTurnTapeProcessControl,
} from "./chat/render";
import { friendlyDelegateResultPreview } from "./chat/reducer";
import type {
  SessionPutResult,
  StoredPendingControl,
  StoredPendingDispatch,
  StoredPendingDispatchRecord,
  StoredSession,
} from "./chat/sessionStoreTypes";
import { isActiveTurnLiveRow, repositionActiveTurnRowsAfterOwner } from "./persistActiveTurn";
import { observeTimelineShadow } from "./timeline/shadowLifecycle";

export type {
  SessionPutResult,
  StoredPendingControl,
  StoredPendingDispatch,
  StoredPendingDispatchRecord,
  StoredSession,
};

/** turn 终态收敛(RFC §5 M5):server 载荷自证的 turn 终态类别。 */
export type ServerTurnTerminal = "completed" | "error" | "interrupted";

/**
 * 从 server 载荷推导「已收尾 turn → 终态类别」映射(clientMessageId 键)。socket.applyServerMessages
 * 据此**显式收敛**:清发送态 + user 行置 replied/error(不依赖 completion-evidence 巧合路径)。
 *  - error:verified turn status 或任何带 _errorCode 的 server 终态行。
 *  - completed:真 lossless tape(finalize 时原子落库)展开的 server-authored 生成行
 *    (assistant/thinking/tool、无 _errorCode)—— 单行即证明整 turn 已收尾。
 * **completed 覆盖 error**:同 cmid 若迟到真 tape 已出现,以真内容为准。
 */
export function detectServerTerminalTurns(
  serverRows: readonly ChatMessage[],
): Map<string, ServerTurnTerminal> {
  const errored = new Set<string>();
  const interrupted = new Set<string>();
  const completed = new Set<string>();
  for (const m of serverRows) {
    const cmid = m?._clientMessageId;
    if (typeof cmid !== "string" || cmid.length === 0) continue;
    // A finalized tape's real rows carry the same non-display outcome as the
    // old process control. This is terminal evidence even when the tape only
    // contains plan/goal/agent-group/runtime-event records. It never creates
    // a substitute row or changes how the genuine record is rendered.
    if (m._turnTapeComplete === true || isTurnTapeProcessControl(m)) {
      const kind = collapsedAnchorTerminalKind(m._dispatchOutcome);
      if (kind === "completed") completed.add(cmid);
      else if (kind === "error") {
        if (normalizeTurnErrorCode(m._errorCode) === "service_restart") interrupted.add(cmid);
        else errored.add(cmid);
      }
      if (kind !== null) continue;
    }
    if (
      m._turnStatusRecord === true ||
      (typeof m._errorCode === "string" && m._errorCode.length > 0)
    ) {
      if (normalizeTurnErrorCode(m._errorCode) === "service_restart") interrupted.add(cmid);
      else errored.add(cmid);
    } else if (
      isServerAuthoredRow(m) &&
      // An in-flight timeline unit is not the finalized tape. Only a sealed
      // tape (handled above) or a pre-timeline srv-* row proves the turn ended.
      // Otherwise a refresh mid-reply treats the open turn as finished and the
      // process fold changes. OCV5-272
      m._timelineRecord !== true &&
      (m.role === "assistant" || m.role === "thinking" || m.role === "tool")
    ) {
      completed.add(cmid);
    }
  }
  const out = new Map<string, ServerTurnTerminal>();
  for (const cmid of interrupted) out.set(cmid, "interrupted");
  for (const cmid of errored) out.set(cmid, "error");
  for (const cmid of completed) out.set(cmid, "completed");
  return out;
}

/**
 * full（server canonical 整带）合并：server 为权威在前，保留两类 local-only 消息：
 *  ① **末尾连续的乐观尾消息**（用户刚发出、server 尚未持久化的那一截：从尾部回溯到第一条
 *     server 认识的消息为止）——含流式中的 assistant/tool 等，它们尚未被 server 重写。
 *  ② **本地独有的 user 气泡**（出现在中段、非尾部那段）——用户消息是客户端权威，server 端
 *     永不以另一 id 重写它们；但 v5 当前不把用户消息 PUT 到 server（server 历史只含
 *     server-authored 的助手/委派/工具）。若像旧逻辑那样只保尾部，重连 server-wins 会丢掉
 *     夹在助手轮之前的用户输入（boss 报"会话不显示用户输入"的根因）。故额外保留这些 user 行。
 *  ③ **本地独有的团队/委派卡**（agent-group / delegate-progress，中段）——团队卡是
 *     client-owned 展示结构，v5 server-authored 通道只写 assistant|thinking|tool 三种
 *     role、从不产出团队行（ccbMessageParser 显式把 Agent 卡排除在 durable 快照外），
 *     所以「中段 server 不认识的团队行」不是被取代的脏数据，而是 server 端根本没有的
 *     内容；旧逻辑只保尾部会在「团队轮之后又有新轮」的 reopen 场景整卡丢失。保留后由
 *     normalizeDelegateCards（loadStored/applyServerMessages 收口处）按 blockId/runId
 *     兜底折叠,不会与 server 带回的 delegate 工具行形成重复卡。
 *  ⑦ **本地 permission 卡**（中段）——CCB/Codex 引擎权限卡仍只在 reducer 生成；
 *     detached Cursor ask_user 卡现在会作为 server-authored `role:'permission'` 行
 *     出现在 getSession/full-sync 里（与 requestId 同 id）。同 id 走 server-wins；
 *     本地独有的引擎权限卡仍须保留，否则断线重连会丢卡或漂到 final 后。
 *
 * 其余角色（assistant/thinking/tool）乐观消息可能已被 server 以 `srv-*` 重写，中段保留
 * 会出现重复卡片，故仍只保尾部（非尾部=已被取代→丢弃）。
 * 合并时先按 local 原槽位放回 server 同 id 行与 client-owned 行，再追加 local 尚未见到的
 * server 行，最后按 `(anchorOrderSeq, ts, index)` 真全序：耐久行位置冻结，本地乐观窗只在
 * 原槽位前一条耐久行的锚点内用 ts/index 排列，server echo 后自然收敛到 `_orderSeq`。
 *
 * **债A 偿还(server-authored 团队卡)**：server 现会带回 agent-group 骨架行(id `srv-*`、
 * `_source:'server'`、无 childBlocks),用于跨设备/清缓存场景保住团队结构+终态。去重按 runId:
 *  - 本地富卡(m-*)同 runId 存在 → **local-wins**:丢弃 server 骨架行(它没有过程树,渲染会
 *    退化),本地富卡经下方 team-owned 保留逻辑存活 → 富卡不被吞、childBlocks 不丢(2c73030d);
 *  - 本地缺席(跨设备/清缓存)→ 采用 server 骨架行,渲染成无 childBlocks 的骨架卡。
 * server 骨架行与本地行按 id 天然不同(srv-* vs m-*),故 id 维度的 server-wins 覆盖路径
 * 碰不到它们;唯一的去重维度是 runId,收口在这里 + normalizeDelegateCards(reducer)。
 *
 * **热尾巴适配(archivedThroughSeq)**:行体积到顶前 server 会把最老的一截消息搬进归档 chunk,
 * full 同步返回的 `server` 可能**只含热尾巴**(`_orderSeq > archivedThroughSeq`)。此时本地缓存
 * 里 `_orderSeq ≤ archivedThroughSeq` 的行是"已归档的 server 行"——server 不再带回不代表它们被取代,
 * 只是被搬走了。故第三参 `archivedThroughSeq` 传入后,这些行**无条件保留**(④),绝不当"中段
 * server 不认识的陈旧数据"丢弃(否则 reopen 长会话整段旧历史蒸发,本次改造的主雷)。默认 0 =
 * 未归档,行为与旧版完全一致。
 *
 * **client-owned system 行(⑤)**:context_rebuilt 上下文重建提示是 role:'system' 的客户端行,
 * v5 server-authored 通道只写 assistant|thinking|tool、从不产出 system 行,故中段 system 行同
 * user/团队卡一样是"server 端根本没有的内容",一并保留(否则下次 sync 就把重建提示抹掉)。
 */
/**
 * 完成证据去重的删除判据:本地这一轮被 server 权威 tape 取代、应从本地移除的**生成内容行**。
 * 三要素全满足才删:
 *  ① 非 server-authored 本地行——权威标记是 `_source !== 'server'`,**不是** id 前缀 `srv-`。
 *     v7 起主 agent 的 live text/thinking/tool 直接采用引擎 messageId(形如 `srv-<peer>-<agent>-tN`),
 *     它们是 reducer 本地铸的乐观行(无 `_source`)却带 `srv-` 前缀 → `isServerAuthoredRow()` 因
 *     srv- 前缀兜底会把它们**误判成 server-authored**。若按 `isServerAuthoredRow=false` 过滤,恰好
 *     漏掉这批「采用引擎 messageId 的本地行」——而它们正是要清的重复源(turn finalize 后 server 把
 *     该轮展开成 `srv-…-tN-s{idx}` 分段行,id 不同 → server-wins 按 id 漏)。故这里用权威源 `_source`
 *     精确区分:server-loaded 行必带 `_source:'server'`(见 commercial pgSessionsBackend),本地乐观
 *     行永不带。
 *  ② `_clientMessageId` 命中已完成轮(由调用方 hasExactCompletionEvidence 断言 server 已回该轮的
 *     server-authored 行;server 未回完成证据时本地行必须保留,不误删落库失败降级场景)。
 *  ③ 角色 ∈ {assistant, thinking, tool}——只清生成内容行;user/system/agent-group/goal/
 *     delegate-progress 等 client-owned 行**绝不**因 `_clientMessageId` 命中被删(server-authored
 *     通道从不产出它们,server 无副本,删了就真丢)。
 */
function isSupersededLocalTurnRow(m: ChatMessage, completedClientMessageId: string): boolean {
  return (
    m._source !== "server" &&
    m._clientMessageId === completedClientMessageId &&
    (m.role === "assistant" || m.role === "thinking" || m.role === "tool")
  );
}

function isGeneratedRole(role: ChatMessage["role"] | undefined): boolean {
  return role === "assistant" || role === "thinking" || role === "tool";
}

/** Live presentation rows that have a one-for-one durable counterpart in a
 * finalized Agent tape. User/permission/system rows are deliberately absent:
 * they are not replaceable Agent-process UI. */
export function isTapeBackedAgentProcessRole(role: ChatMessage["role"] | undefined): boolean {
  return role === "assistant" || role === "thinking" || role === "tool" ||
    role === "plan" || role === "goal" || role === "agent-group" ||
    role === "delegate-progress" || role === "runtime-event";
}

export function turnOwnerId(message: ChatMessage): string | undefined {
  return typeof message._turnOwnerId === "string" && message._turnOwnerId
    ? message._turnOwnerId
    : typeof message._clientMessageId === "string" && message._clientMessageId
      ? message._clientMessageId
      : undefined;
}

/** Deferred exact-tape locators are not a positive replacement for live
 * process. `_payloadDeferred` is the authority bit; empty text is the usual
 * stub body and is not a separate signal. */
export function isDeferredExactProcessStub(message: ChatMessage | null | undefined): boolean {
  return message?._payloadDeferred === true;
}

/** A deferred locator that would otherwise count as its owner+role's
 *  displayable exact process row (same shape `isDisplayableExactProcessRow`
 *  accepts, minus the deferred exclusion). Its payload is still on the wire,
 *  so the role is only partially readable and must not be reported as fully
 *  arrived — another segment of the same role may still need its live copy.
 *  INC-20260905-TURNEND-DEFERRED-STUB-SWALLOW */
function isDeferredExactProcessArrivalStub(message: ChatMessage): boolean {
  if (!isDeferredExactProcessStub(message)) return false;
  if (isIncompleteDurableToolRow(message)) return false;
  if (!isTapeBackedAgentProcessRole(message.role)) return false;
  if (message._displayDegradeReason === "records_unpublished") return false;
  return message._timelineRecord === true ||
    (message._source === "server" &&
      message._turnTapeComplete === true &&
      typeof message._turnTapeId === "string" &&
      message._turnTapeId.length > 0);
}

/** Phase-B can land one assistant segment as a `_payloadDeferred` locator
 *  stub (>1MiB record bodies defer): timeline record + deferred bit + empty
 *  body. It is an address, not content — it must not blank a readable local
 *  segment that already streamed into the same id. */
function isDeferredExactAssistantStub(message: ChatMessage): boolean {
  return message.role === "assistant" &&
    message._timelineRecord === true &&
    isDeferredExactProcessStub(message) &&
    (typeof message.text !== "string" || message.text.length === 0);
}

function ownerRoleKey(owner: string, role: ChatMessage["role"] | undefined): string {
  return `${owner}\0${role ?? ""}`;
}

function isPhaseBExactAssistant(message: ChatMessage): boolean {
  if (message.role !== "assistant") return false;
  if (message._displayDegradeReason === "records_unpublished") return false;
  if (isDeferredExactProcessStub(message)) return false;
  if (message._timelineRecord === true) return true;
  return message._source === "server" &&
    message._turnTapeComplete === true &&
    typeof message._turnTapeId === "string" &&
    message._turnTapeId.length > 0;
}

function toolIdentity(message: ChatMessage): string | undefined {
  if (typeof message.blockId === "string" && message.blockId.length > 0) return message.blockId;
  const extra = message as ChatMessage & { toolUseId?: string; toolUseBlockId?: string };
  if (typeof extra.toolUseId === "string" && extra.toolUseId.length > 0) return extra.toolUseId;
  if (typeof extra.toolUseBlockId === "string" && extra.toolUseBlockId.length > 0) {
    return extra.toolUseBlockId;
  }
  return undefined;
}

function toolRowHasResult(message: ChatMessage): boolean {
  if (typeof message.output === "string" && message.output.length > 0) return true;
  if (message.error === true) return true;
  return false;
}

function isLocalAgentToolName(name: string | undefined): boolean {
  return typeof name === "string" && /^(Agent|Task)$/i.test(name);
}

function agentGroupHasResult(message: ChatMessage): boolean {
  if (message.role !== "agent-group") return false;
  if (typeof message.output === "string" && message.output.length > 0) return true;
  if (message.error === true || message._isError === true) return true;
  return false;
}

function processIdentityKey(message: ChatMessage): string | undefined {
  if (message.role !== "tool" && message.role !== "agent-group") return undefined;
  const id = toolIdentity(message);
  if (!id) return undefined;
  return `${turnOwnerId(message) ?? ""}::${id}`;
}

function foldResultIntoAgentGroup(group: ChatMessage, donor: ChatMessage): ChatMessage {
  const donorOutput = typeof donor.output === "string" ? donor.output : "";
  const groupOutput = typeof group.output === "string" ? group.output : "";
  const output = groupOutput.length > 0 ? groupOutput : donorOutput;
  const error = group.error === true || group._isError === true
    || donor.error === true || donor._isError === true;
  const completed = group._completed === true || donor._completed === true || error || output.length > 0;
  return {
    ...group,
    role: "agent-group",
    output: output.length > 0 ? output : group.output,
    error,
    _isError: error || group._isError,
    _completed: completed,
    _partial: completed ? false : group._partial,
    childBlocks: Array.isArray(group.childBlocks) ? group.childBlocks : [],
    toolName: group.toolName || donor.toolName || "Agent",
    ...(nativeGroup(group) || nativeGroup(donor) ? { inputJson: latestAgentInput(group.inputJson, donor.inputJson) } : {}),
    ...(output.length > 0 && !group._resultPreview
      ? { _resultPreview: output.slice(0, 200) }
      : {}),
  };
}

function asAgentGroupDisplay(row: ChatMessage): ChatMessage {
  if (row.role === "agent-group") return row;
  return foldResultIntoAgentGroup({
    ...row,
    role: "agent-group",
    childBlocks: Array.isArray(row.childBlocks) ? row.childBlocks : [],
  }, row);
}

function pickCanonicalProcessRow(members: ChatMessage[]): ChatMessage {
  const withResult = members.filter((m) => toolRowHasResult(m) || agentGroupHasResult(m));
  const considered = withResult.length > 0
    ? members.filter((m) => !isIncompleteDurableToolRow(m) || withResult.includes(m))
    : members;
  const groups = considered.filter((m) => m.role === "agent-group");
  const tools = considered.filter((m) => m.role === "tool");
  const agentNamed = [...groups, ...tools].some((m) => isLocalAgentToolName(m.toolName));

  if (groups.length > 0) {
    let canonical = groups.find(agentGroupHasResult) ?? groups[0]!;
    for (const donor of considered) {
      if (donor === canonical) continue;
      canonical = foldResultIntoAgentGroup(canonical, donor);
    }
    return canonical;
  }
  if (agentNamed) {
    const donor = tools.find(toolRowHasResult) ?? tools[0] ?? considered[0]!;
    let canonical = asAgentGroupDisplay(donor);
    for (const extra of considered) {
      if (extra === donor) continue;
      canonical = foldResultIntoAgentGroup(canonical, extra);
    }
    return canonical;
  }
  return tools.find(toolRowHasResult) ?? considered[0]!;
}

/**
 * Live CCB Agent is role=agent-group; tape persists Agent/Task as role=tool.
 * Same owner+blockId must collapse to one row. Prefer agent-group (matches
 * AgentGroupCard). Incomplete tape tool rows are dropped when a live/result
 * counterpart exists.
 */
export function coalesceProcessIdentities(rows: ChatMessage[]): ChatMessage[] {
  const groups = new Map<string, ChatMessage[]>();
  for (const message of rows) {
    const key = processIdentityKey(message);
    if (!key) continue;
    const list = groups.get(key);
    if (list) list.push(message);
    else groups.set(key, [message]);
  }
  const replacement = new Map<ChatMessage, ChatMessage | null>();
  for (const members of groups.values()) {
    if (members.length === 1) {
      const only = members[0]!;
      if (only.role === "tool" && isLocalAgentToolName(only.toolName) && !isIncompleteDurableToolRow(only)) {
        replacement.set(only, asAgentGroupDisplay(only));
      }
      continue;
    }
    const canonical = pickCanonicalProcessRow(members);
    const first = members[0]!;
    for (const member of members) {
      replacement.set(member, member === first ? canonical : null);
    }
  }
  if (replacement.size === 0) return rows;
  const out: ChatMessage[] = [];
  for (const message of rows) {
    if (!replacement.has(message)) {
      out.push(message);
      continue;
    }
    const next = replacement.get(message);
    if (next) out.push(next);
  }
  return out;
}

/** Tape tool rows frozen at streaming tool_use (partial + empty output) are
 *  not a positive replacement for a live tool_result. */
export function isIncompleteDurableToolRow(message: ChatMessage | null | undefined): boolean {
  if (!message || message.role !== "tool") return false;
  if (toolRowHasResult(message)) return false;
  const extra = message as ChatMessage & { partial?: boolean; completed?: boolean };
  return extra._partial === true || extra.partial === true || extra._completed === false || extra.completed === false;
}

/** Exact, displayable tape process — not unpublished, not a deferred stub.
 *  Segmented exact assistants count so live text fragments can be replaced. */
export function isDisplayableExactProcessRow(message: ChatMessage): boolean {
  if (!message || isDeferredExactProcessStub(message)) return false;
  if (isIncompleteDurableToolRow(message)) return false;
  if (!isTapeBackedAgentProcessRole(message.role)) return false;
  if (message._displayDegradeReason === "records_unpublished") return false;
  if (message._timelineRecord === true) return true;
  return message._source === "server" &&
    message._turnTapeComplete === true &&
    typeof message._turnTapeId === "string" &&
    message._turnTapeId.length > 0;
}

function isExactTimelineProcessRow(message: ChatMessage): boolean {
  return isDisplayableExactProcessRow(message);
}

function hasDisplayableExactRole(
  displayableExactByOwnerRole: ReadonlySet<string>,
  unownedDisplayableRoles: ReadonlySet<string>,
  role: ChatMessage["role"] | undefined,
  owner?: string,
  deferredArrivalByOwnerRole?: ReadonlySet<string>,
  unownedDeferredArrivalRoles?: ReadonlySet<string>,
): boolean {
  // A deferred stub of the same owner+role means the exact tape for that role
  // is only partially readable: another segment's payload is still on the
  // wire, so the role must not count as positively arrived (segment
  // granularity; owner+role alone over-reports completion when one turn has
  // several records of the same role and only some hydrated).
  // INC-20260905-TURNEND-DEFERRED-STUB-SWALLOW
  if (typeof owner === "string" && deferredArrivalByOwnerRole?.has(ownerRoleKey(owner, role))) {
    return false;
  }
  if (typeof role === "string" && unownedDeferredArrivalRoles?.has(role)) return false;
  if (typeof owner === "string" && displayableExactByOwnerRole.has(ownerRoleKey(owner, role))) {
    return true;
  }
  return typeof role === "string" && unownedDisplayableRoles.has(role);
}

/**
 * Live tape-backed process — including interleaved assistant fragments —
 * that must stay visible until exact tape rows of the same role positively
 * supersede them. `authorityRows` is the server payload during merge, or the
 * current transcript during journal reset.
 *
 * Hits when:
 *  - the owner matches a `records_unpublished` assistant, or
 *  - the authority page has an unpublished assistant without `_clientMessageId`
 *    and this owner still has no displayable exact process rows, or
 *  - Phase-B already landed a non-degrade assistant, but this live row's role
 *    still has no non-deferred exact process (thinking/tool/plan/agent-group/
 *    delegate-progress/runtime-event/assistant). Deferred stubs do not count;
 *    a deferred stub of the same owner+role keeps the role un-arrived even
 *    when a sibling segment of that role is already readable.
 *
 * Default is false: ordinary P2 / completion replacement still drops live
 * copies once a displayable exact row of the same role is present.
 *
 * INC-20260831-TURNEND-ORDER-COLLAPSE: live assistant fragments are pending
 * until a displayable exact assistant (timeline record / tape ordinal) arrives.
 */
export function isLiveProcessPendingExactTape(
  message: ChatMessage,
  authorityRows: readonly ChatMessage[],
): boolean {
  if (
    !message ||
    !isTapeBackedAgentProcessRole(message.role) ||
    message._timelineRecord === true
  ) {
    return false;
  }
  const unpublishedOwners = new Set<string>();
  let hasUnownedUnpublishedAssistant = false;
  const phaseBOwners = new Set<string>();
  let hasUnownedPhaseBAssistant = false;
  const exactProcessOwners = new Set<string>();
  const displayableExactByOwnerRole = new Set<string>();
  const unownedDisplayableRoles = new Set<string>();
  const deferredArrivalByOwnerRole = new Set<string>();
  const unownedDeferredArrivalRoles = new Set<string>();
  for (const row of authorityRows) {
    if (!row) continue;
    if (row.role === "assistant" && row._displayDegradeReason === "records_unpublished") {
      const unpublishedOwner = turnOwnerId(row);
      if (typeof unpublishedOwner === "string") unpublishedOwners.add(unpublishedOwner);
      else hasUnownedUnpublishedAssistant = true;
    }
    if (isPhaseBExactAssistant(row)) {
      const phaseBOwner = turnOwnerId(row);
      if (typeof phaseBOwner === "string") phaseBOwners.add(phaseBOwner);
      else hasUnownedPhaseBAssistant = true;
    }
    if (isExactTimelineProcessRow(row)) {
      const exactOwner = turnOwnerId(row);
      if (typeof exactOwner === "string") {
        exactProcessOwners.add(exactOwner);
        displayableExactByOwnerRole.add(ownerRoleKey(exactOwner, row.role));
      } else if (typeof row.role === "string") {
        unownedDisplayableRoles.add(row.role);
      }
    } else if (isDeferredExactProcessArrivalStub(row)) {
      const stubOwner = turnOwnerId(row);
      if (typeof stubOwner === "string") deferredArrivalByOwnerRole.add(ownerRoleKey(stubOwner, row.role));
      else if (typeof row.role === "string") unownedDeferredArrivalRoles.add(row.role);
    }
  }
  const owner = turnOwnerId(message);
  if (message.role === "tool") {
    const liveId = toolIdentity(message);
    const exactSameTool = liveId
      ? authorityRows.some((row) =>
          isDisplayableExactProcessRow(row) &&
          row.role === "tool" &&
          toolIdentity(row) === liveId &&
          (typeof owner !== "string" || turnOwnerId(row) === owner),
        )
      : false;
    // Once this exact tool identity has a non-deferred displayable tape row,
    // supersede the live copy immediately even if a sibling tool in the same
    // turn is still `_payloadDeferred: true`.
    if (exactSameTool) return false;
    if (toolRowHasResult(message)) {
      if (typeof owner === "string") {
        if (unpublishedOwners.has(owner)) return true;
        if (hasUnownedUnpublishedAssistant && !exactProcessOwners.has(owner)) return true;
        if (phaseBOwners.has(owner) || hasUnownedPhaseBAssistant) return true;
      } else if (hasUnownedUnpublishedAssistant || hasUnownedPhaseBAssistant) {
        return true;
      }
    }
  }
  if (typeof owner === "string") {
    if (unpublishedOwners.has(owner)) return true;
    if (hasUnownedUnpublishedAssistant && !exactProcessOwners.has(owner)) return true;
    if (!phaseBOwners.has(owner) && !hasUnownedPhaseBAssistant) return false;
    return !hasDisplayableExactRole(
      displayableExactByOwnerRole,
      unownedDisplayableRoles,
      message.role,
      owner,
      deferredArrivalByOwnerRole,
      unownedDeferredArrivalRoles,
    );
  }
  if (hasUnownedUnpublishedAssistant && exactProcessOwners.size === 0) return true;
  // Phase-B keep-alive is owner-scoped. Unowned leftover cache from a previous
  // generation must still be purged when the first unified exact page arrives.
  return false;
}

/** Journal/units owner-reset: keep pending live process unless incoming units
 * already carry a replacement process row for the same owner+role. Owner-only
 * keys remain accepted for callers that do not distinguish roles. Deferred
 * stubs must not be added to `incomingProcessOwners`. */
export function shouldRetainLiveProcessOnOwnerReset(
  message: ChatMessage,
  authorityRows: readonly ChatMessage[],
  incomingProcessOwners: ReadonlySet<string>,
): boolean {
  if (!isLiveProcessPendingExactTape(message, authorityRows)) return false;
  const owner = turnOwnerId(message);
  if (typeof owner !== "string") return true;
  if (incomingProcessOwners.has(ownerRoleKey(owner, message.role))) return false;
  return !incomingProcessOwners.has(owner);
}

/** Unresolved permission prompts are user-blocking control state owned by the
 * runtime, not replayable message blocks. An owner reset driven by the durable
 * journal must never delete them: the journal cursor may already be past the
 * request frame, so nothing would re-materialize the card while the engine
 * (waitingForUserInput) waits forever. Resolved or expired cards fall back to
 * the ordinary owner-reset rules. INC-20260903-PENDING-PERMISSION-LOST */
export function isUnresolvedPermissionPrompt(message: ChatMessage, nowMs: number = Date.now()): boolean {
  if (message.role !== "permission" || message._resolved === true) return false;
  const expiresAt = (message as ChatMessage & { _askUserExpiresAt?: unknown })._askUserExpiresAt;
  if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt <= nowMs) return false;
  return true;
}

function isLiveAssistantFragment(message: ChatMessage): boolean {
  return message.role === "assistant"
    && message._source !== "server"
    && message._timelineRecord !== true
    && message._displayDegradeReason !== "records_unpublished";
}

/** The readable final-segment text a local row can lend to a same-id server
 *  row (Phase-A fallback or deferred Phase-B stub): either the live fragment's
 *  own streamed text, or the text a previous merge already carried onto the
 *  id. Concatenated fallback blobs are deliberately NOT acceptable — only the
 *  segment text belongs in this slot. */
function readableLocalAssistantSegmentText(localMsg: ChatMessage): string | undefined {
  if (isLiveAssistantFragment(localMsg) && typeof localMsg.text === "string" && localMsg.text.length > 0) {
    return localMsg.text;
  }
  if (
    typeof localMsg._unpublishedFallbackLiveText === "string" &&
    localMsg._unpublishedFallbackLiveText.length > 0
  ) {
    return localMsg._unpublishedFallbackLiveText;
  }
  return undefined;
}

function normalizeFallbackCoverageText(text: string): string {
  return text.replace(/\s+/g, "");
}

function trimDisplayedPrefixSeparator(remainder: string): string {
  const withoutLeadingBlankLines = remainder.replace(/^(?:[ \t]*\r?\n)+/, "");
  return withoutLeadingBlankLines.length < remainder.length
    ? withoutLeadingBlankLines
    : remainder.trimStart();
}

/** Whether the owner's local live assistant fragments already cover the
 *  Phase-A fallback blob (so hiding the blob cannot lose an unseen final
 *  segment). Whitespace differences between segment joins are ignored. */
function isFallbackCoveredByLiveAssistants(
  rawServerText: string,
  finalSegmentText: string | undefined,
  liveFragments: readonly ChatMessage[],
): boolean {
  const normServer = normalizeFallbackCoverageText(rawServerText);
  if (normServer.length === 0) return true;
  const normLiveParts = liveFragments
    .map((fragment) => normalizeFallbackCoverageText(fragment.text ?? ""))
    .filter((part) => part.length > 0);
  if (normLiveParts.length === 0) return false;
  const normLiveJoined = normLiveParts.join("");
  if (normLiveJoined.includes(normServer)) return true;
  const hasUnseenSuffix =
    normServer.startsWith(normLiveJoined) && normServer.length > normLiveJoined.length;
  const normFinalSeg =
    typeof finalSegmentText === "string" ? normalizeFallbackCoverageText(finalSegmentText) : "";
  if (normFinalSeg.length > 0) {
    return normLiveJoined.endsWith(normFinalSeg) && !hasUnseenSuffix;
  }
  return normServer.endsWith(normLiveJoined) && !hasUnseenSuffix;
}

/** Safely strip the prefix already rendered by local live assistant fragments
 *  so an old server (without `_visibleHeadFinalSegmentText`) only renders the
 *  unseen tail on the Phase-A fallback row. */
function stripDisplayedLivePrefix(
  rawServerText: string,
  liveFragments: readonly ChatMessage[],
  target: ChatMessage,
): string | undefined {
  let pos = 0;
  let matchedAny = false;
  let matchedAll = true;
  for (const fragment of liveFragments) {
    const fragText = typeof fragment.text === "string" ? fragment.text : "";
    let fragPos = 0;
    while (fragPos < fragText.length) {
      while (fragPos < fragText.length && /\s/.test(fragText[fragPos]!)) fragPos += 1;
      if (fragPos >= fragText.length) break;
      while (pos < rawServerText.length && /\s/.test(rawServerText[pos]!)) pos += 1;
      if (pos >= rawServerText.length || rawServerText[pos] !== fragText[fragPos]) {
        matchedAll = false;
        break;
      }
      matchedAny = true;
      pos += 1;
      fragPos += 1;
    }
    if (!matchedAll) break;
  }
  if (matchedAll && matchedAny) {
    const tail = trimDisplayedPrefixSeparator(rawServerText.slice(pos));
    if (tail.trim().length > 0) return tail;
  }
  const targetTrimmed = (target.text ?? "").trim();
  if (targetTrimmed.length >= 4) {
    const idx = rawServerText.indexOf(targetTrimmed);
    if (idx >= 0) {
      const tail = trimDisplayedPrefixSeparator(rawServerText.slice(idx + targetTrimmed.length));
      if (tail.trim().length > 0) return tail;
    }
  }
  return undefined;
}

function resolveVisibleUnpublishedFallbackText(
  rawServerText: string,
  row: ChatMessage,
  liveFragments: readonly ChatMessage[],
  target: ChatMessage,
): string {
  const finalSeg =
    typeof row._visibleHeadFinalSegmentText === "string" ? row._visibleHeadFinalSegmentText : "";
  if (
    finalSeg.trim().length > 0 &&
    normalizeFallbackCoverageText(finalSeg) !== normalizeFallbackCoverageText(target.text ?? "")
  ) {
    return finalSeg;
  }
  return stripDisplayedLivePrefix(rawServerText, liveFragments, target) ?? rawServerText;
}

/** Phase-A unpublished fallback is one concatenated visible_head blob. Keep it
 *  visible when there are no live assistant fragments (reload / other device).
 *  When interleaved live text is still pending exact tape:
 *   - if the fallback shares its id with a local final segment, keep that
 *     segment text visible (`_unpublishedFallbackLiveText`, INC-20260903);
 *   - if local live fragments already cover the fallback text, hide the blob so
 *     it cannot pile up at the end of the turn and fold usage onto the last
 *     live fragment (INC-20260831);
 *   - if the server fallback contains unseen tail text (local missed the final
 *     segment after reconnect/truncation), keep the fallback visible (preferring
 *     `_visibleHeadFinalSegmentText`, then stripped unseen suffix, then full
 *     text) and keep `usage` on the fallback row instead of folding it onto an
 *     incomplete earlier fragment. */
export function omitUnpublishedFallbackWhenLiveAssistantsExist(
  rows: ChatMessage[],
): ChatMessage[] {
  const liveByOwner = new Map<string, ChatMessage[]>();
  const unownedLive: ChatMessage[] = [];
  for (const row of rows) {
    if (!isLiveAssistantFragment(row)) continue;
    const owner = turnOwnerId(row);
    if (typeof owner === "string") {
      const list = liveByOwner.get(owner);
      if (list) list.push(row);
      else liveByOwner.set(owner, [row]);
    } else {
      unownedLive.push(row);
    }
  }
  if (liveByOwner.size === 0 && unownedLive.length === 0) return rows;

  const replace = new Map<ChatMessage, ChatMessage>();
  for (const row of rows) {
    if (row.role !== "assistant" || row._displayDegradeReason !== "records_unpublished") {
      continue;
    }
    const owner = turnOwnerId(row);
    const liveFragments = typeof owner === "string" ? liveByOwner.get(owner) : unownedLive;
    const target = liveFragments && liveFragments.length > 0 ? liveFragments[liveFragments.length - 1] : undefined;
    if (!target || !liveFragments) continue;
    // INC-20260903-TURNEND-LAST-SEGMENT-FLASH: this fallback replaced (by id)
    // the live row of the final segment. The earlier fragments stay live rows;
    // this slot must keep showing the final segment text, not go blank.
    const liveText = row._unpublishedFallbackLiveText;
    if (typeof liveText === "string" && liveText.length > 0) {
      if (row.text !== liveText || row._hideUnpublishedFallback) {
        replace.set(row, { ...row, text: liveText, _hideUnpublishedFallback: false });
      }
      continue;
    }
    const rawServerText =
      typeof row._unpublishedFallbackServerText === "string"
        ? row._unpublishedFallbackServerText
        : (typeof row.text === "string" ? row.text : "");
    if (isFallbackCoveredByLiveAssistants(rawServerText, row._visibleHeadFinalSegmentText, liveFragments)) {
      if (row.text !== "" || row._hideUnpublishedFallback !== true) {
        replace.set(row, {
          ...row,
          text: "",
          _hideUnpublishedFallback: true,
        });
      }
      if (!target.usage && row.usage && !replace.has(target)) {
        replace.set(target, { ...target, usage: row.usage });
      }
      continue;
    }
    const displayText = resolveVisibleUnpublishedFallbackText(
      rawServerText,
      row,
      liveFragments,
      target,
    );
    const nextServerText = rawServerText.length > 0 ? rawServerText : undefined;
    if (
      row.text !== displayText ||
      row._hideUnpublishedFallback !== false ||
      row._unpublishedFallbackServerText !== nextServerText
    ) {
      replace.set(row, {
        ...row,
        text: displayText,
        _hideUnpublishedFallback: false,
        ...(nextServerText !== undefined ? { _unpublishedFallbackServerText: nextServerText } : {}),
      });
    }
  }
  if (replace.size === 0) return rows;
  return rows.map((row) => replace.get(row) ?? row);
}

function validHistoryOrder(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Lazily loaded process rows carry `_turnTapeProcessLoadedFrom` and are absent from ordinary timeline refreshes.
 * server 只回惰性游标、**从不回这些已加载页**,故它们在 full 载荷里"缺席"是**预期**而非删除信号 ——
 * 必须豁免 P1 缺席删除,否则每次 full sync 都把当前视口页清掉。(它们是 `_source:'server'`,天然不入
 * P2 的 isCoveredStaleLocalRow 非 server 行删除;此处只需闭合 P1。)
 */
function isLocallyExpandedTapeRow(m: ChatMessage): boolean {
  return typeof m._turnTapeProcessLoadedFrom === "string" && m._turnTapeProcessLoadedFrom.length > 0;
}

/**
 * Full merge 的排序轴信任边界：本地 reducer / IndexedDB 铸的行不得携带 `_orderSeq` 进入
 * durable axis；即使缓存被旧版本污染，也只能按原槽位锚定。显式 `_source:'server'` 的行是
 * 热尾归档或 tape 展开留下的 server-derived durable cache，必须保留冻结轴（不能退回客户端 ts）。
 */
function sanitizePreservedLocalRow(m: ChatMessage): ChatMessage {
  if (m._source === "server" || !("_orderSeq" in m)) return m;
  const { _orderSeq: _untrustedOrderSeq, ...safe } = m;
  void _untrustedOrderSeq;
  return safe as ChatMessage;
}

/**
 * **同步权威传播**(07-17 tail 洪水事故收尾根治):从 server 载荷自身推导"已被权威 tape 覆盖的
 * turn 集",据此删除本地残留的过期副本。此前完成证据只认调用方传入的 completedClientMessageId
 * (仅"刚完成的那一轮"),事故期间落进 IndexedDB 的历史脏行(旧代码铸的 live 行:无
 * _clientMessageId、id 为裸引擎 messageId)在老会话重开时**永远删不掉**——合并的尾段整段保留 +
 * 无序轴行锚到末尾 = "响应结束标记之后重现 turn 开头内容"。
 *
 * 证据构造是**证据为正**(presence-based):只有载荷里出现某 turn 的 server 生成行才认定该 turn
 * 被权威 tape 覆盖 —— 旧 full 快照缺某 turn 只会"不清理",绝不会误删(与 P1 的缺席判定不同,
 * 不需要版本护栏)。server 落库失败的降级场景(某 turn 服务端零行)自然无证据 → 本地行保留,
 * "已计费内容不得整条丢弃"红线不破。
 *
 * 双通道(命中其一即为过期副本):
 *  a. `_clientMessageId` ∈ 证据集(限定携带 `_turnTapeId` 的 v2 tape 展开行:单行即证明整 turn
 *     已原子落库;v1 逐行 writer 不具备该性质,不入证据集);
 *  b. id 落在证据 turn 前缀命名空间内。前缀**只从 assistant/thinking 展开行的受控后缀文法反推**
 *     (`<prefix>-s<idx>` / `<prefix>-thinking-s<idx>`,后缀完全受平台控制,无歧义);tool 展开行
 *     的 blockId 内容任意、不可靠反解析,**不参与前缀推导**。本地行匹配用"id === 前缀 或
 *     id.startsWith(前缀 + '-')"的成员判定 —— 不解析本地 id,turn 号数字边界(t1- vs t12)
 *     天然防跨 turn 误伤。
 * 活跃轮守卫:行的 `_clientMessageId` 等于当前活跃轮 → 双通道都不删(REST 已回终态、WS delta
 * 仍在途的竞态窗口);新代码给所有本地生成行盖 clientMessageId,活跃轮不存在无章行。
 * 角色守卫:user/system/agent-group/plan/goal 等 client-owned 行绝不触碰。
 */
interface ServerTurnEvidence {
  clientMessageIds: Set<string>;
  turnPrefixes: Set<string>;
}
const ASSISTANT_EXPANSION_ID_RE = /^(srv-.+-t\d+)-s\d+$/;
const THINKING_EXPANSION_ID_RE = /^(srv-.+-t\d+)-thinking-s\d+$/;

function buildServerTurnEvidence(serverRows: readonly ChatMessage[]): ServerTurnEvidence {
  const clientMessageIds = new Set<string>();
  const turnPrefixes = new Set<string>();
  for (const m of serverRows) {
    if (!m || m._source !== "server") continue;
    if (m._displayDegradeReason === "records_unpublished") continue;
    // 只有 **complete tape** 的展开行才有资格作证:_turnTapeId 在 rolling per-record 兼容路径
    // (pre-release 逐行 refs)上也会被盖,单独存在不构成"整 turn 已原子落库"证明(Codex R2
    // MAJOR);_turnTapeComplete 仅由 hydration 的 complete-anchor 分支盖章。
    if (typeof m._turnTapeId !== "string" || m._turnTapeId.length === 0) continue;
    if (m._turnTapeComplete !== true) continue;
    if (typeof m._clientMessageId === "string" && m._clientMessageId.length > 0) {
      clientMessageIds.add(m._clientMessageId);
    }
    if (!isGeneratedRole(m.role)) continue;
    if (typeof m.id === "string") {
      const hit =
        (m.role === "assistant" && ASSISTANT_EXPANSION_ID_RE.exec(m.id)) ||
        (m.role === "thinking" && THINKING_EXPANSION_ID_RE.exec(m.id));
      if (hit) turnPrefixes.add(hit[1]);
    }
  }
  return { clientMessageIds, turnPrefixes };
}

function matchesEvidenceTurnPrefix(id: unknown, turnPrefixes: Set<string>): boolean {
  if (typeof id !== "string" || !id.startsWith("srv-")) return false;
  for (const prefix of turnPrefixes) {
    if (id === prefix || id.startsWith(prefix + "-")) return true;
  }
  return false;
}

function isCoveredStaleLocalRow(
  m: ChatMessage,
  evidence: ServerTurnEvidence,
  activeClientMessageId: string | undefined,
): boolean {
  if (m._source === "server" || !isTapeBackedAgentProcessRole(m.role)) return false;
  const ownerId = turnOwnerId(m);
  if (
    activeClientMessageId !== undefined &&
    ownerId === activeClientMessageId
  ) {
    return false;
  }
  if (
    typeof ownerId === "string" &&
    evidence.clientMessageIds.has(ownerId)
  ) {
    return true;
  }
  return matchesEvidenceTurnPrefix(m.id, evidence.turnPrefixes);
}


/** 实时 m-* 行和 tape 的 srv-* 行不是同一个 id。已提交的错误卡按 clientMessageId 迁到权威行上。 */
/** Rejection feedback is separate from the immutable error-card snapshot.
 * Preserve it only for the exact failed turn and normalized error kind. */
function carryRecoverySkippedNotice(server: ChatMessage, local?: ChatMessage): ChatMessage {
  if (!local || server.role !== "assistant" || local.role !== "assistant") return server;
  if (Object.prototype.hasOwnProperty.call(server, "_recoverySkippedNotice")) return server;
  if (typeof server._clientMessageId !== "string" || !server._clientMessageId ||
      server._clientMessageId !== local._clientMessageId) return server;
  if (typeof server._errorCode !== "string" || !server._errorCode.trim() ||
      typeof local._errorCode !== "string" || !local._errorCode.trim() ||
      normalizeTurnErrorCode(server._errorCode) !== normalizeTurnErrorCode(local._errorCode)) return server;
  if (typeof local._recoverySkippedNotice !== "string" || !local._recoverySkippedNotice.trim()) return server;
  return { ...server, _recoverySkippedNotice: local._recoverySkippedNotice };
}

function transplantCommittedErrorCards(server: ChatMessage[], local: ChatMessage[]): ChatMessage[] {
  const snaps = new Map<string, NonNullable<ChatMessage["_errorCardSnapshot"]>>();
  const notices = new Map<string, ChatMessage>();
  for (const row of local) {
    if (row?.role === "assistant" && typeof row._clientMessageId === "string" && row._clientMessageId.trim() &&
        typeof row._errorCode === "string" && row._errorCode.trim() &&
        typeof row._recoverySkippedNotice === "string" && row._recoverySkippedNotice.trim()) {
      notices.set(`${row._clientMessageId}\0${normalizeTurnErrorCode(row._errorCode)}`, row);
    }
    if (
      row?.role === "assistant" &&
      row._errorCardSnapshot &&
      typeof row._clientMessageId === "string" &&
      row._clientMessageId.length > 0
    ) {
      snaps.set(row._clientMessageId, row._errorCardSnapshot);
    }
  }
  if (snaps.size === 0 && notices.size === 0) return server;
  return server.map((row) => {
    if (!row || row.role !== "assistant") return row;
    const noticeSource = typeof row._clientMessageId === "string" && typeof row._errorCode === "string"
      ? notices.get(`${row._clientMessageId}\0${normalizeTurnErrorCode(row._errorCode)}`)
      : undefined;
    row = carryRecoverySkippedNotice(row, noticeSource);
    if (row._errorCardSnapshot) return row;
    if (typeof row._errorCode !== "string" || row._errorCode.length === 0) return row;
    if (typeof row._clientMessageId !== "string") return row;
    const snap = snaps.get(row._clientMessageId);
    // A sealed failure is not still resolving. Do not bring the soft
    // "结果正在收尾" promise back onto that row. Other snapshots stay put.
    if (snap && isSealedDispatchFailure(row) && isStaleSoftBoxReplaySnapshot(snap)) return row;
    return snap ? { ...row, _errorCardSnapshot: snap } : row;
  });
}

/** Live substitute still on screen. Exact timeline/tape rows are the other projection. */
function isLiveOwnedProcessRow(message: ChatMessage, ownerId: string): boolean {
  if (message._timelineRecord === true) return false;
  if (!isTapeBackedAgentProcessRole(message.role)) return false;
  if (turnOwnerId(message) !== ownerId) return false;
  if (message._source === "server" && message._turnTapeComplete === true) return false;
  return true;
}

function isExactProcessRowForOwner(message: ChatMessage, ownerId: string): boolean {
  if (turnOwnerId(message) !== ownerId) return false;
  if (!isTapeBackedAgentProcessRole(message.role)) return false;
  return message._timelineRecord === true ||
    (message._source === "server" && message._turnTapeComplete === true);
}

/**
 * While a turn is still in flight, keep the rows the open tab already painted.
 * Exact tape rows for that owner are a second count and must wait until the
 * turn is no longer active. OCV5-272
 */
function holdLiveProcessRows(
  server: ChatMessage[],
  local: ChatMessage[],
  activeClientMessageId: string | undefined,
): ChatMessage[] {
  if (!activeClientMessageId) return server;
  if (!local.some((message) => isLiveOwnedProcessRow(message, activeClientMessageId))) return server;
  return server.filter((message) => !isExactProcessRowForOwner(message, activeClientMessageId));
}

export function mergeFullServerWins(
  server: ChatMessage[],
  local: ChatMessage[],
  archivedThroughSeq = 0,
  completedClientMessageId?: string,
  opts?: {
    /** P1 缺席删除授权:仅当调用方已过版本护栏(载荷带 updatedAt 且 ≥ 已应用水位;被证明过期
     *  的载荷在 applyServerMessages 已整体丢弃,不会走到这里)时为 true。fresh full 的缺席权威
     *  = 版本护栏 + id 缺席 + 归档水位保护,不做行级 seq 豁免(maxSeq 非单调且与 _orderSeq
     *  跨轴,Codex R2 BLOCKER;"增量先到旧 full 晚到"竞态由整体丢弃闭合)。 */
    deletionAuthority?: boolean;
    /** 当前活跃轮 clientMessageId(REST/WS 竞态守卫,活跃轮的行绝不被载荷自证清除)。 */
    activeClientMessageId?: string;
    /** A history revision change invalidates persisted rows absent from
     * the full payload. Archived rows are dropped for later rehydration;
     * hot rows with `_seq` propagate cross-device deletion. */
    invalidateHistoryCache?: boolean;
    /** First adoption of the unified timeline after an old bundle/IndexedDB
     * cache. Historical client process cards are refetchable substitutes and
     * must not coexist with exact rows; only the genuinely active turn stays. */
    adoptUnifiedTimeline?: boolean;
  },
): ChatMessage[] {
  server = transplantCommittedErrorCards(server, local);
  const activeOwner = opts?.activeClientMessageId;
  server = holdLiveProcessRows(server, local, activeOwner);
  const shadowInput = [...server, ...local];
  const shadowStarted = typeof performance !== "undefined" ? performance.now() : Date.now();
  const finishShadow = (result: ChatMessage[]): ChatMessage[] => {
    const visible = omitUnpublishedFallbackWhenLiveAssistantsExist(result);
    const oldMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - shadowStarted;
    observeTimelineShadow({ entry: "full", input: shadowInput, oldOutput: visible, oldMs });
    return visible;
  };
  // In-flight order is the live order. Repair would pull process cards in
  // front of a partial assistant and the refresh would not match the open tab.
  const settle = (rows: ChatMessage[], preOverrides?: ReadonlyMap<ChatMessage, number>) => finishShadow(
    activeOwner ? repositionActiveTurnRowsAfterOwner(rows, activeOwner, turnOwnerId, (pre) => stableSortByTs(pre, preOverrides)) : coalesceProcessIdentities(repairPostFinalProcessOrder(rows)),
  );
  local = activeOwner ? local : repairPostFinalProcessOrder(local);
  const legacyActiveRows = new Set<ChatMessage>();
  if (opts?.adoptUnifiedTimeline === true && opts.activeClientMessageId) {
    let insideActiveTurn = false;
    local = local.map((message) => {
      if (message.role === "user") {
        insideActiveTurn = message.id === opts.activeClientMessageId;
      } else if (insideActiveTurn && isTapeBackedAgentProcessRole(message.role)) {
        // A predecessor bundle did not stamp plan/goal/team rows with an
        // owner. Preserve the genuinely active segment during first adoption,
        // but attach its user id now so the exact terminal tape can remove
        // every temporary live card instead of leaving permanent duplicates.
        const owned = turnOwnerId(message) === opts.activeClientMessageId
          ? message
          : { ...message, _turnOwnerId: opts.activeClientMessageId };
        legacyActiveRows.add(owned);
        return owned;
      }
      return message;
    });
  }
  const unpublishedFinalOwners = new Set<string>();
  for (const m of server) {
    if (
      m?._displayDegradeReason === "records_unpublished" &&
      m.role === "assistant" &&
      typeof m._clientMessageId === "string" &&
      m._clientMessageId.length > 0
    ) {
      unpublishedFinalOwners.add(m._clientMessageId);
    }
  }
  const isUnpublishedProcessRow = (message: ChatMessage): boolean =>
    isLiveProcessPendingExactTape(message, server);
  const hasExactCompletionEvidence =
    !!completedClientMessageId &&
    server.some(
      (m) =>
        isServerAuthoredRow(m) &&
        m._clientMessageId === completedClientMessageId &&
        m._displayDegradeReason !== "records_unpublished" &&
        (m.role === "assistant" || m.role === "thinking" || m.role === "tool"),
    );
  if (hasExactCompletionEvidence) {
    local = local.filter((m) =>
      isLiveProcessPendingExactTape(m, server) ||
      !isSupersededLocalTurnRow(m, completedClientMessageId),
    );
  }
  const serverIdsForAuthority = new Set<string>();
  for (const m of server) if (m?.id) serverIdsForAuthority.add(m.id);
  const evidence = buildServerTurnEvidence(server);
  const exactTimelineAgentGroupRunIds = collectExactTimelineAgentGroupRunIds(server);
  // 同步权威传播(见 buildServerTurnEvidence docstring):
  //  P1(缺席判定,需 deletionAuthority=调用方已过版本护栏)—— `_source:'server'` 的本地行,
  //    full 载荷不带且高于归档水位 → server 已删除(事故清理/终态行离场),本地跟删,否则
  //    服务端清理永远传播不到端上。无行级 seq 豁免(maxSeq 非单调且与 _orderSeq 跨轴;
  //    "增量先到旧 full 晚到"由 applyServerMessages 整体丢弃过期载荷闭合)。无授权时跳过:
  //    旧 full 快照的缺席不是删除证明(BLOCKER:晚到旧快照会把新行永久删丢——_maxSeq 游标
  //    单调,删了就再也增量不回来)。
  //  P2(证据为正,无需版本护栏)—— 已被载荷作证覆盖 turn 的本地过期副本 → 删。
  local = local.filter((m) => {
    if (!m) return false;
    if (
      opts?.adoptUnifiedTimeline === true &&
      m._timelineRecord !== true &&
      isTapeBackedAgentProcessRole(m.role)
    ) {
      const ownerId = turnOwnerId(m);
      const belongsToActiveTurn =
        typeof opts.activeClientMessageId === "string" &&
        (ownerId === opts.activeClientMessageId || legacyActiveRows.has(m));
      const unpublishedProcess = isUnpublishedProcessRow(m);
      // Adjacent-user owner stamping (repairPostFinalProcessOrder) must not
      // keep predecessor team/progress cache. Keep only when this row's owner
      // is the Phase-A unpublished turn or the Phase-B exact assistant turn.
      const pendingOwnerMatchesTurn = typeof ownerId === "string" && (
        unpublishedFinalOwners.has(ownerId) ||
        server.some((row) => isPhaseBExactAssistant(row) && turnOwnerId(row) === ownerId)
      );
      if (!belongsToActiveTurn && !(unpublishedProcess && pendingOwnerMatchesTurn)) return false;
    }
    if (
      m._timelineRecord !== true &&
      m.role === "agent-group" &&
      exactTimelineAgentGroupRunIds.has(agentGroupRunId(m) ?? "")
    ) return false;
    const belongsToActiveTurn =
      typeof opts?.activeClientMessageId === "string" &&
      (m.id === opts.activeClientMessageId ||
        m._clientMessageId === opts.activeClientMessageId ||
        turnOwnerId(m) === opts.activeClientMessageId);
    if (opts?.invalidateHistoryCache === true) {
      if (isArchivedServerRow(m, archivedThroughSeq)) return false;
      const persisted = typeof m._seq === "number" && Number.isSafeInteger(m._seq) && m._seq > 0;
      if (persisted && m.id && !serverIdsForAuthority.has(m.id) && !belongsToActiveTurn) return false;
    }
    if (
      opts?.deletionAuthority === true &&
      m._source === "server" &&
      m.id &&
      !serverIdsForAuthority.has(m.id) &&
      !isArchivedServerRow(m, archivedThroughSeq) &&
      // 惰性过程记录不随会话首读返回，其缺席是预期。
      !isLocallyExpandedTapeRow(m) &&
      // Phase-A unpublished page is not absence proof for this turn's process rows.
      !isUnpublishedProcessRow(m) &&
      // 活跃轮（例如 WS 刚领养但尚未落入旧 full 快照的自动恢复/定时回调 user 行）绝不被缺席判定误删。
      !belongsToActiveTurn
    ) {
      return false;
    }
    // Phase-B deferred stubs are not exact process; keep the live copy until a
    // displayable row of the same role arrives.
    return isUnpublishedProcessRow(m) ||
      !isCoveredStaleLocalRow(m, evidence, opts?.activeClientMessageId);
  });
  // 债A：本地富卡拥有的 run → 丢弃 server 同 run 骨架行(local-wins,保住 childBlocks)。
  server = dropServerTeamSkeletonsOwnedLocally(server, local);
  const localById = new Map<string, ChatMessage>();
  for (const m of local) if (m?.id) localById.set(m.id, m);
  const serverMerged = server.map((m) => mergeLocalClientFields(
    m,
    m?.id ? localById.get(m.id) : undefined,
    opts?.invalidateHistoryCache !== true,
  ));
  const serverChanged = serverMerged.some((m, idx) => m !== server[idx]);
  const serverIds = new Set<string>();
  for (const m of server) if (m?.id) serverIds.add(m.id);
  let i = local.length;
  while (i > 0 && local[i - 1]?.id && !serverIds.has(local[i - 1].id)) i--;
  const tail = local.slice(i);
  const preservedMid = local
    .slice(0, i)
    .filter(
      (m) =>
        m?.id &&
        !serverIds.has(m.id) &&
        // ④ 已归档的 server 行(server 只回热尾巴时 _orderSeq ≤ 水位):无条件保留。
        (isArchivedServerRow(m, archivedThroughSeq) ||
          // ① user 行=客户端权威;② 团队卡=client-owned(见 docstring ③),被 adopt 吸收的
          // standalone progress 行(_adoptedInto)已并入 group,不重复保留。
          m.role === "user" ||
          (isTeamOwnedRole(m.role) && !m._adoptedInto) ||
          // ⑦ 引擎权限卡仍是 client-owned；detached ask_user 若已在 server 同 id 则走 server-wins。
          m.role === "permission" ||
          // ⑤ client-owned system 行(context_rebuilt 重建提示):server-authored 通道从不产出。
          (m.role === "system" && !isServerAuthoredRow(m)) ||
          // ⑥ Lazy process rows:the ordinary timeline returns the control + narrative, not fetched process pages.
          //    中段)时,须与 P1 缺席豁免一致地保留,否则 full sync 把中段展开态打回折叠。
          isLocallyExpandedTapeRow(m) ||
          // Repeated Phase-A pages move live process rows into the middle once
          // the fallback assistant is already the durable tail. Preserve them
          // until Phase-B exact tape rows positively supersede the live copy.
          isUnpublishedProcessRow(m) ||
          isActiveTurnLiveRow(m, activeOwner, turnOwnerId)),
    );
  if (!tail.length && !preservedMid.length) {
    return settle(stableSortByTs(serverChanged ? serverMerged : server));
  }
  const safeByOriginal = new Map<ChatMessage, ChatMessage>();
  for (const m of [...preservedMid, ...tail]) safeByOriginal.set(m, sanitizePreservedLocalRow(m));
  const safePreservedMid = preservedMid.map((m) => safeByOriginal.get(m)!);
  const safeTail = tail.map((m) => safeByOriginal.get(m)!);
  const hasDurableOrderAxis = serverMerged.some(
    (m) => typeof m._orderSeq === "number" && Number.isSafeInteger(m._orderSeq) && m._orderSeq > 0,
  );
  if (!hasDurableOrderAxis) {
    // 兼容尚无 `_orderSeq` 的旧 server 快照：沿用 server→mid→tail 插入序，再按 ts 排列。
    return settle(stableSortByTs([...serverMerged, ...safePreservedMid, ...safeTail]));
  }
  // 中段 client-owned 行若在拼接时离开本地原槽，会错误继承 server 尾行的排序锚点。
  // 一方面按原 local 插入序重建槽位；另一方面保留一次性 anchor override，明确冻结其
  // 最近一条可信耐久行。override 以去掉本地伪造 `_orderSeq` 后的对象为 key，不写回消息。
  const preservedMidSet = new Set(preservedMid);
  const preserved = new Set<ChatMessage>([...preservedMid, ...tail]);
  const serverMergedById = new Map<string, ChatMessage>();
  for (const m of serverMerged) if (m?.id) serverMergedById.set(m.id, m);
  const durableBounds = buildDurableSlotBounds([...serverMerged, ...safePreservedMid, ...safeTail]);
  const anchorOverrides = new Map<ChatMessage, number>();
  let localCarry = 0;
  for (let localIndex = 0; localIndex < i; localIndex++) {
    const original = local[localIndex]!;
    const safe = safeByOriginal.get(original) ?? original;
    const peer = original?.id ? serverMergedById.get(original.id) : undefined;
    const ownOrPeer = validHistoryOrder(peer?._orderSeq)
      ? peer._orderSeq
      : validHistoryOrder(safe?._orderSeq)
        ? safe._orderSeq
        : null;
    if (ownOrPeer !== null) localCarry = ownOrPeer;
    if (preservedMidSet.has(original) && !validHistoryOrder(safe._orderSeq) && localCarry > 0) {
      const resolvedCarry =
        safe.role === "user" && validPositiveTs(safe.ts)
          ? healPoisonedUserAnchor(localCarry, safe.ts, durableBounds)
          : localCarry;
      anchorOverrides.set(safe, resolvedCarry);
    }
  }
  const emittedServerIds = new Set<string>();
  const inLocalOrder: ChatMessage[] = [];
  for (const m of local) {
    const serverRow = m?.id ? serverMergedById.get(m.id) : undefined;
    if (serverRow) {
      if (!emittedServerIds.has(serverRow.id)) {
        inLocalOrder.push(serverRow);
        emittedServerIds.add(serverRow.id);
      }
    } else if (preserved.has(m)) {
      inLocalOrder.push(safeByOriginal.get(m)!);
    }
  }
  // Full sync 可能首次带回 final；放到原 local 槽位重建之后，再由 durable order axis 归位。
  for (const m of serverMerged) {
    if (!m?.id || !emittedServerIds.has(m.id)) {
      inLocalOrder.push(m);
      if (m?.id) emittedServerIds.add(m.id);
    }
  }
  return settle(activeOwner ? inLocalOrder : stableSortByTs(inLocalOrder, anchorOverrides), anchorOverrides);
}

/**
 * 增量合并（getSession ?since 返回的增量）：在 `local` 基础上，按 id 用 `incoming` 覆盖
 * 已有项（server-wins），并追加新 id；最后按 ts 稳定归位，避免低 `_seq` 本地"继续"
 * 后到的 server 消息被机械追加到整段尾部。团队/委派卡是 client-owned 展示结构：若
 * server 历史只带空壳同 id 行，合并时保留本地更完整的 childBlocks/entries/完成态。
 */
export function applyServerIncremental(
  local: ChatMessage[],
  incoming: ChatMessage[],
  completedClientMessageId?: string,
  opts?: {
    /** 当前活跃轮 clientMessageId(REST/WS 竞态守卫,同 mergeFullServerWins)。 */
    activeClientMessageId?: string;
  },
): ChatMessage[] {
  incoming = transplantCommittedErrorCards(incoming, local);
  const activeOwner = opts?.activeClientMessageId;
  incoming = holdLiveProcessRows(incoming, local, activeOwner);
  const shadowInput = [...local, ...incoming];
  const shadowStarted = typeof performance !== "undefined" ? performance.now() : Date.now();
  const finishShadow = (result: ChatMessage[]): ChatMessage[] => {
    const visible = omitUnpublishedFallbackWhenLiveAssistantsExist(result);
    const oldMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - shadowStarted;
    observeTimelineShadow({ entry: "incremental", input: shadowInput, oldOutput: visible, oldMs });
    return visible;
  };
  local = activeOwner ? local : repairPostFinalProcessOrder(local);
  if (!incoming.length) return finishShadow(local);
  if (
    completedClientMessageId &&
    incoming.some(
      (m) =>
        isServerAuthoredRow(m) &&
        m._clientMessageId === completedClientMessageId &&
        m._displayDegradeReason !== "records_unpublished" &&
        (m.role === "assistant" || m.role === "thinking" || m.role === "tool"),
    )
  ) {
    local = local.filter((m) =>
      isLiveProcessPendingExactTape(m, incoming) ||
      !isSupersededLocalTurnRow(m, completedClientMessageId),
    );
  }
  // 同步权威传播 P2(增量版,证据为正):增量带回某 turn 的 v2 tape 展开行 = 该 turn 已原子
  // 落权威库,同 turn 的本地过期副本一并清除——不依赖调用方恰好传 completedClientMessageId。
  // P1(缺席判定)不适用增量:增量载荷缺席不代表不存在。
  const incomingEvidence = buildServerTurnEvidence(incoming);
  const exactTimelineAgentGroupRunIds = collectExactTimelineAgentGroupRunIds(incoming);
  local = local.filter(
    (m) => m && !(
      m._timelineRecord !== true &&
      m.role === "agent-group" &&
      exactTimelineAgentGroupRunIds.has(agentGroupRunId(m) ?? "")
    ) && (
      isLiveProcessPendingExactTape(m, incoming) ||
      !isCoveredStaleLocalRow(m, incomingEvidence, opts?.activeClientMessageId)
    ),
  );
  // 债A：增量带回的 server 团队骨架行,若本地富卡已拥有同 run → 丢弃(local-wins,同 full 合并)。
  incoming = dropServerTeamSkeletonsOwnedLocally(incoming, local);
  if (!incoming.length) return finishShadow(local);
  const byId = new Map<string, ChatMessage>();
  for (const m of incoming) if (m?.id) byId.set(m.id, m);
  const merged = local.map((m) => (m?.id && byId.has(m.id) ? mergeLocalClientFields(byId.get(m.id)!, m) : m));
  const seen = new Set<string>();
  for (const m of local) if (m?.id) seen.add(m.id);
  for (const m of incoming) if (m?.id && !seen.has(m.id)) merged.push(m);
  return finishShadow(activeOwner ? repositionActiveTurnRowsAfterOwner(merged, activeOwner, turnOwnerId, stableSortByTs) : repairPostFinalProcessOrder(stableSortByTs(merged)));
}

/**
 * 归档分页并入:把云端 getSessionArchive 拉回的更早归档消息(server-authored、srv-* id、
 * `_orderSeq` 升序)前插进本地 messages。**只前插 + 按 id 去重,绝不触发 server-wins 覆盖本地富卡**
 * (归档行 id 与本地 m-* 天然不撞;已在本地的归档 id 直接跳过,不重复插入)。合并后 stableSortByTs
 * 按 `_orderSeq` 归位。无新增时**返回原引用**(零拷贝,免无谓重渲)。
 */
export function mergeArchivedHistory(local: ChatMessage[], archived: ChatMessage[]): ChatMessage[] {
  local = repairPostFinalProcessOrder(local);
  if (!archived.length) return local;
  const existing = new Set<string>();
  for (const m of local) if (m?.id) existing.add(m.id);
  const add = archived.filter((m) => m?.id && !existing.has(m.id));
  if (!add.length) return local;
  return repairPostFinalProcessOrder(
    stableSortByTs([...add, ...local]),
  );
}

/** Merge one explicit unified-history page by its server logical identity.
 * Loaded rows are never rewritten, coalesced or evicted during the page
 * lifetime; virtualization alone controls DOM cost. */
export function mergeTimelineHistoryPage(
  local: ChatMessage[],
  older: ChatMessage[],
): ChatMessage[] {
  if (older.length === 0) return local;
  const keyOf = (message: ChatMessage): string =>
    message._timelineUnitKey ?? `id:${message.id}`;
  const existing = new Set(local.map(keyOf));
  const add = older.filter((message) => {
    const key = keyOf(message);
    if (existing.has(key)) return false;
    existing.add(key);
    return true;
  });
  if (add.length === 0) return local;
  return stableSortByTs([...add, ...local]);
}

/**
 * OCV5-180 B1 — relocate exact late-delegate agent-group records onto their
 * owner turn. Continuation tapes keep their own `_turnKey` after hydrate, so
 * without this pass a T1 card that landed after T2 would render in T2's
 * segment. Owner missing from the loaded page: keep the card resident so a
 * later explicit page can reveal the owner (same residency as bash-tail
 * auxiliaries). Same runId already on the owner turn: drop the continuation
 * duplicate. Idempotent.
 */
export function reconcileLateDelegateAgentGroups(
  messages: ChatMessage[],
): ChatMessage[] {
  const lateIndexes: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (
      message?.role === "agent-group" &&
      typeof message._continuationOfTurnKey === "string" &&
      message._continuationOfTurnKey.length > 0
    ) {
      lateIndexes.push(i);
    }
  }
  if (lateIndexes.length === 0) return messages;

  const ownerLastIndex = new Map<string, number>();
  const ownerRunIds = new Map<string, Set<string>>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message) continue;
    if (
      typeof message._continuationOfTurnKey === "string" &&
      message._continuationOfTurnKey.length > 0
    ) continue;
    const turnKey = message._turnKey;
    if (typeof turnKey !== "string" || turnKey.length === 0) continue;
    ownerLastIndex.set(turnKey, i);
    if (message.role === "agent-group") {
      const runId = agentGroupRunId(message);
      if (runId) {
        const set = ownerRunIds.get(turnKey) ?? new Set<string>();
        set.add(runId);
        ownerRunIds.set(turnKey, set);
      }
    }
  }

  const drop = new Set<number>();
  const move = new Set<number>();
  for (const index of lateIndexes) {
    const message = messages[index]!;
    const owner = message._continuationOfTurnKey!;
    const runId = agentGroupRunId(message);
    if (runId && ownerRunIds.get(owner)?.has(runId)) {
      drop.add(index);
      continue;
    }
    if (ownerLastIndex.has(owner)) move.add(index);
  }
  if (drop.size === 0 && move.size === 0) return messages;

  const movesByOwner = new Map<string, ChatMessage[]>();
  for (const index of move) {
    const message = messages[index]!;
    const owner = message._continuationOfTurnKey!;
    const list = movesByOwner.get(owner) ?? [];
    list.push(message);
    movesByOwner.set(owner, list);
  }
  for (const list of movesByOwner.values()) {
    list.sort((a, b) => {
      const ts = (typeof a.ts === "number" ? a.ts : 0) - (typeof b.ts === "number" ? b.ts : 0);
      if (ts !== 0) return ts;
      return a.id.localeCompare(b.id);
    });
  }

  const skip = new Set<number>([...drop, ...move]);
  const next: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (skip.has(i)) continue;
    const message = messages[i]!;
    next.push(message);
    const turnKey = message._turnKey;
    if (typeof turnKey === "string" && ownerLastIndex.get(turnKey) === i) {
      const extras = movesByOwner.get(turnKey);
      if (extras) next.push(...extras);
    }
  }
  if (next.length === messages.length && next.every((message, index) => message === messages[index])) {
    return messages;
  }
  return next;
}

type TimelineBashTailCandidate = {
  tail: BashTail;
  evidence: TimelineBashTailEvidence;
  parentToolUseId: string;
};

function compareTimelineBashTailCandidates(
  a: TimelineBashTailCandidate,
  b: TimelineBashTailCandidate,
): number {
  if (a.tail.totalBytes !== b.tail.totalBytes) return a.tail.totalBytes - b.tail.totalBytes;
  if (a.evidence.orderSeq !== b.evidence.orderSeq) return a.evidence.orderSeq - b.evidence.orderSeq;
  const tapeOrder = a.evidence.tapeId.localeCompare(b.evidence.tapeId);
  return tapeOrder !== 0 ? tapeOrder : a.evidence.ordinal - b.evidence.ordinal;
}

function shouldApplyTimelineBashTail(
  current: BashTail | undefined,
  currentEvidence: TimelineBashTailEvidence | undefined,
  candidate: TimelineBashTailCandidate,
): boolean {
  if (!current) return true;
  if (candidate.tail.totalBytes !== current.totalBytes) {
    return candidate.tail.totalBytes > current.totalBytes;
  }
  if (!currentEvidence) return true;
  const evidenceOrder = compareTimelineBashTailCandidates(candidate, {
    tail: current,
    evidence: currentEvidence,
    parentToolUseId: candidate.parentToolUseId,
  });
  if (evidenceOrder !== 0) return evidenceOrder > 0;
  return candidate.tail.tail !== current.tail ||
    candidate.tail.truncatedHead !== current.truncatedHead;
}

/** Merge hidden exact Bash-tail evidence into its real ToolCard. Auxiliary
 * rows remain resident so a later explicit older page can reveal the owning
 * tool; they never become cards or virtualization items themselves. */
export function reconcileTimelineBashTailAuxiliaries(
  messages: ChatMessage[],
): ChatMessage[] {
  const topCandidates = new Map<string, TimelineBashTailCandidate>();
  const childCandidates = new Map<string, Map<string, TimelineBashTailCandidate>>();
  for (const message of messages) {
    if (
      message._timelineAuxiliary !== "bash-tail" ||
      message._payloadDeferred === true ||
      message.role !== "runtime-event"
    ) continue;
    const event = message._runtimeEvent;
    if (!event || typeof event !== "object" || Array.isArray(event)) continue;
    const raw = event as Record<string, unknown>;
    if (
      raw.type !== "system" || raw.subtype !== "bash_output_tail" ||
      typeof raw.tool_use_id !== "string" || raw.tool_use_id.length === 0 ||
      typeof raw.total_bytes !== "number" || !Number.isFinite(raw.total_bytes) || raw.total_bytes < 0 ||
      typeof message._orderSeq !== "number" || !Number.isSafeInteger(message._orderSeq) ||
      typeof message._turnTapeId !== "string" || message._turnTapeId.length === 0 ||
      typeof message._recordOrdinal !== "number" || !Number.isSafeInteger(message._recordOrdinal)
    ) continue;
    const ownerTurnKey = typeof message._continuationOfTurnKey === "string" &&
        message._continuationOfTurnKey.length > 0
      ? message._continuationOfTurnKey
      : message._turnKey;
    if (typeof ownerTurnKey !== "string" || ownerTurnKey.length === 0) continue;
    const parentToolUseId = typeof raw.parent_tool_use_id === "string"
      ? raw.parent_tool_use_id
      : "";
    const candidate: TimelineBashTailCandidate = {
      tail: {
        tail: typeof raw.tail === "string" ? raw.tail : "",
        totalBytes: raw.total_bytes,
        truncatedHead: raw.truncated_head === true,
      },
      evidence: {
        orderSeq: message._orderSeq,
        tapeId: message._turnTapeId,
        ordinal: message._recordOrdinal,
      },
      parentToolUseId,
    };
    const targetKey = `${ownerTurnKey}\0${raw.tool_use_id}`;
    if (!parentToolUseId) {
      const previous = topCandidates.get(targetKey);
      if (!previous || compareTimelineBashTailCandidates(candidate, previous) > 0) {
        topCandidates.set(targetKey, candidate);
      }
      continue;
    }
    const byParent = childCandidates.get(targetKey) ?? new Map<string, TimelineBashTailCandidate>();
    const previous = byParent.get(parentToolUseId);
    if (!previous || compareTimelineBashTailCandidates(candidate, previous) > 0) {
      byParent.set(parentToolUseId, candidate);
    }
    childCandidates.set(targetKey, byParent);
  }
  if (topCandidates.size === 0 && childCandidates.size === 0) return messages;

  const childCandidate = (
    ownerTurnKey: string,
    toolUseId: string,
    parentIds: ReadonlySet<string>,
  ): TimelineBashTailCandidate | null => {
    const byParent = childCandidates.get(`${ownerTurnKey}\0${toolUseId}`);
    if (!byParent || byParent.size === 0) return null;
    let winner: TimelineBashTailCandidate | null = null;
    for (const [parentId, candidate] of byParent) {
      if (!parentIds.has(parentId)) continue;
      if (!winner || compareTimelineBashTailCandidates(candidate, winner) > 0) winner = candidate;
    }
    // Persisted delegate transcripts do not retain their gateway routing id.
    // A globally unique tool_use_id plus exactly one exact parent candidate is
    // still unambiguous; multiple unmatched parents fail closed.
    if (!winner && byParent.size === 1) winner = byParent.values().next().value ?? null;
    return winner;
  };
  const reconcileChildren = (
    blocks: ChildBlock[],
    ownerTurnKey: string,
    parentIds: ReadonlySet<string>,
  ): { blocks: ChildBlock[]; changed: boolean } => {
    let changed = false;
    const nextBlocks = blocks.map((block) => {
      let next = block;
      if (block.kind === "tool_use" && typeof block.blockId === "string") {
        const candidate = childCandidate(ownerTurnKey, block.blockId, parentIds);
        if (candidate && shouldApplyTimelineBashTail(
          block.bashTail,
          block._runtimeBashTailEvidence,
          candidate,
        )) {
          next = {
            ...next,
            bashTail: candidate.tail,
            _runtimeBashTailEvidence: candidate.evidence,
          };
          changed = true;
        }
      }
      if (Array.isArray(block.childBlocks) && block.childBlocks.length > 0) {
        const nestedParents = new Set(parentIds);
        if (typeof block.blockId === "string" && block.blockId.length > 0) {
          nestedParents.add(block.blockId);
        }
        const nested = reconcileChildren(block.childBlocks, ownerTurnKey, nestedParents);
        if (nested.changed) {
          next = { ...next, childBlocks: nested.blocks };
          changed = true;
        }
      }
      return next;
    });
    return { blocks: changed ? nextBlocks : blocks, changed };
  };

  let changed = false;
  const reconciled = messages.map((message) => {
    const ownerTurnKey = message._turnKey;
    if (typeof ownerTurnKey !== "string" || ownerTurnKey.length === 0) return message;
    let next = message;
    if (message.role === "tool" && typeof message.blockId === "string") {
      const candidate = topCandidates.get(`${ownerTurnKey}\0${message.blockId}`);
      if (candidate && shouldApplyTimelineBashTail(
        message.bashTail,
        message._runtimeBashTailEvidence,
        candidate,
      )) {
        next = {
          ...next,
          bashTail: candidate.tail,
          _runtimeBashTailEvidence: candidate.evidence,
        };
        changed = true;
      }
    }
    if (Array.isArray(message.childBlocks) && message.childBlocks.length > 0) {
      const rootParents = new Set<string>();
      for (const value of [message.blockId, message._delegateRunId, message.runId, message.id]) {
        if (typeof value === "string" && value.length > 0) rootParents.add(value);
      }
      const children = reconcileChildren(message.childBlocks, ownerTurnKey, rootParents);
      if (children.changed) {
        next = {
          ...next,
          childBlocks: children.blocks,
          _runtimeBashTailRevision: (message._runtimeBashTailRevision ?? 0) + 1,
        };
        changed = true;
      }
    }
    return next;
  });
  return changed ? reconciled : messages;
}

/** `_orderSeq ≤ 归档水位` = server 已把该行搬进归档 chunk。 */
function isArchivedServerRow(m: ChatMessage, archivedThroughSeq: number): boolean {
  const orderSeq = typeof m._orderSeq === "number" && Number.isFinite(m._orderSeq)
    ? m._orderSeq
    : m._seq; // rolling compatibility with pre-_orderSeq IndexedDB rows
  return (
    archivedThroughSeq > 0 &&
    typeof orderSeq === "number" &&
    Number.isFinite(orderSeq) &&
    orderSeq <= archivedThroughSeq
  );
}

function isTeamOwnedRole(role: ChatMessage["role"] | undefined): boolean {
  return role === "agent-group" || role === "delegate-progress";
}

/** 本地**富卡**(非 server-authored)agent-group 行拥有的 runId 集合(债A 去重键)。 */
function collectLocalRichAgentGroupRunIds(local: ChatMessage[]): Set<string> {
  const runIds = new Set<string>();
  for (const m of local) {
    if (m?.role === "agent-group" && !isServerAuthoredRow(m)) {
      const rid = agentGroupRunId(m);
      if (rid) runIds.add(rid);
    }
  }
  return runIds;
}

/** A unified timeline row is the exact server record, never a team-card
 * skeleton. Its run id authorizes removing the matching live client card so
 * the page shows one genuine record rather than a local substitute + duplicate. */
function collectExactTimelineAgentGroupRunIds(rows: ChatMessage[]): Set<string> {
  const runIds = new Set<string>();
  for (const message of rows) {
    if (message?._timelineRecord !== true || message.role !== "agent-group") continue;
    if (isDeferredExactProcessStub(message)) continue;
    const runId = agentGroupRunId(message);
    if (runId) runIds.add(runId);
  }
  return runIds;
}

/**
 * 债A 去重:从 `rows` 中剔除「本地富卡已拥有同 runId」的 server-authored agent-group 骨架行。
 * 只针对 server 骨架(srv-* 或 _source:'server' 的 agent-group),不碰本地富卡,也不碰同 id 覆盖路径
 * (骨架 id 与本地富卡 id 天然不同,唯一去重维度是 runId)。无剔除时**返回原引用**,保住零拷贝
 * 语义(mergeFullServerWins 的 `.toBe(server)` / applyServerIncremental 空增量短路)。
 */
function dropServerTeamSkeletonsOwnedLocally(rows: ChatMessage[], local: ChatMessage[]): ChatMessage[] {
  const localRunIds = collectLocalRichAgentGroupRunIds(local);
  if (localRunIds.size === 0) return rows;
  const kept = rows.filter((m) => {
    if (m?.role !== "agent-group" || !isServerAuthoredRow(m)) return true;
    if (m._timelineRecord === true) return true;
    const rid = agentGroupRunId(m);
    return !(rid && localRunIds.has(rid));
  });
  return kept.length === rows.length ? rows : kept;
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Team/delegate rows are rendered from client-owned UI state. Older server
 * rows may contain the same `m-*` id but lack the fields stripped by the
 * client-session write allow-list; letting that row win makes reopened team
 * turns look blank. Keep the server row as the base, but fill missing/poorer
 * display fields from the richer local IndexedDB row.
 */
function mergeLocalClientFields(
  serverMsg: ChatMessage,
  localMsg?: ChatMessage,
  preserveTapeProcessExpansion = true,
): ChatMessage {
  if (!localMsg || serverMsg.id !== localMsg.id) return serverMsg;
  serverMsg = carryRecoverySkippedNotice(serverMsg, localMsg);
  // Delivery is a confirmed transport fact; a history response started before
  // acceptance must not roll its badge back, including exact timeline user rows.
  if (serverMsg.role === "user" && localMsg.role === "user" && localMsg._deliveryState && serverMsg._deliveryState !== "accepted") {
    serverMsg = { ...serverMsg, _deliveryState: localMsg._deliveryState };
  }
  // 已提交的错误卡快照单调保留。后到的 tape / 免单 / 重分类不得改已经看见的颜色和文案。
  if (
    localMsg._errorCardSnapshot &&
    !serverMsg._errorCardSnapshot &&
    !(isSealedDispatchFailure(serverMsg) && isStaleSoftBoxReplaySnapshot(localMsg._errorCardSnapshot))
  ) {
    serverMsg = { ...serverMsg, _errorCardSnapshot: localMsg._errorCardSnapshot };
  }
  // INC-20260903-TURNEND-LAST-SEGMENT-FLASH: the Phase-A fallback is stamped
  // with visible_head.messageId = the LAST assistant segment id, so server-wins
  // by id swallows the live row that streamed that segment. Carry the segment
  // text on the fallback so omitUnpublishedFallbackWhenLiveAssistantsExist can
  // keep rendering it instead of blanking the final answer until Phase-B.
  if (
    serverMsg.role === "assistant" &&
    serverMsg._displayDegradeReason === "records_unpublished"
  ) {
    const liveText = readableLocalAssistantSegmentText(localMsg);
    if (liveText && serverMsg._unpublishedFallbackLiveText !== liveText) {
      serverMsg = { ...serverMsg, _unpublishedFallbackLiveText: liveText };
    }
  }
  // INC-20260905-TURNEND-DEFERRED-STUB-SWALLOW (gen-5): Phase-B can land the
  // final assistant segment as a `_payloadDeferred` locator stub (>1MiB record
  // bodies defer) under the SAME id the live row / Phase-A fallback already
  // used. The unconditional timeline-record server-wins below returned the
  // empty stub and dropped `_unpublishedFallbackLiveText`, so the final
  // segment went blank again until the async Range payload arrived — gen-3
  // (isDeferredExactProcessStub) guarded only the deletion path, not this
  // same-id overwrite. Carry the readable local text onto the stub and render
  // it inline: the renderer routes `_payloadDeferred` rows to the locator
  // placeholder card, so the merged row must present the streamed text itself
  // (same fidelity tradeoff as the Phase-A fallback slot). When the real
  // non-deferred record arrives, id server-wins replaces the row wholesale and
  // the helper field disappears with it.
  if (isDeferredExactAssistantStub(serverMsg)) {
    const liveText = readableLocalAssistantSegmentText(localMsg);
    if (liveText && serverMsg._unpublishedFallbackLiveText !== liveText) {
      serverMsg = {
        ...serverMsg,
        text: liveText,
        _payloadDeferred: undefined,
        _payloadBytes: undefined,
        _unpublishedFallbackLiveText: liveText,
      };
    }
  }
  // Unified timeline rows are exact persisted Agent records. Never transform
  // one back into a live client team card or enrich it with cached substitute
  // fields; server exact wins byte-for-byte at the semantic field layer.
  if (serverMsg._timelineRecord === true) return serverMsg;
  // A turn waiver is irreversible (pending→applied only). A live waiver frame
  // may beat an older REST full response with the same message id/version, so
  // keep the applied marker monotonic while every other usage field remains
  // server-wins. This affects presentation only; billing never trusts IndexedDB.
  if (localMsg.usage?.waived === true && serverMsg.usage?.waived !== true) {
    serverMsg = {
      ...serverMsg,
      usage: { ...(serverMsg.usage ?? {}), waived: true },
    };
  }
  // The process control's local loaded flag is view state:an ordinary server refresh must not clear
  // the section while the user is inspecting immutable records. 与 waived
  // 同款单调保留:仅保留展开标记 + 游标,anchor 其余字段仍 server-wins。展开行本体(独立 flat 行)由
  // mergeFullServerWins 的 P1 缺席豁免(isLocallyExpandedTapeRow)保护。
  if (
    preserveTapeProcessExpansion &&
    localMsg._turnTapeProcessExpanded === true &&
    serverMsg._turnTapeProcess === true
  ) {
    serverMsg = {
      ...serverMsg,
      _turnTapeProcessExpanded: true,
      ...(localMsg._turnTapeProcessCursor !== undefined ? { _turnTapeProcessCursor: localMsg._turnTapeProcessCursor } : {}),
    };
  }
  // server echo owns the durable user row, but these client-only fields are required to
  // faithfully retry that exact turn after a later turn changes the session routing.
  if (serverMsg.role === "user" && localMsg.role === "user") {
    const localFields = {
      ...(localMsg._media !== undefined ? { _media: localMsg._media } : {}),
      ...(localMsg._retryMedia !== undefined ? { _retryMedia: localMsg._retryMedia } : {}),
      ...(localMsg._imageEdit !== undefined ? { _imageEdit: localMsg._imageEdit } : {}),
      ...(localMsg._modelText !== undefined ? { _modelText: localMsg._modelText } : {}),
      ...(serverMsg._replyTo === undefined && localMsg._replyTo !== undefined
        ? { _replyTo: localMsg._replyTo }
        : {}),
      ...(localMsg._routing !== undefined ? { _routing: localMsg._routing } : {}),
      ...(localMsg._automaticRecoveryAttempted === true
        ? { _automaticRecoveryAttempted: true }
        : {}),
      ...((typeof serverMsg._recoveryOfClientMessageId !== "string" ||
        serverMsg._recoveryOfClientMessageId.length === 0) &&
      typeof localMsg._recoveryOfClientMessageId === "string" &&
      localMsg._recoveryOfClientMessageId.length > 0
        ? { _recoveryOfClientMessageId: localMsg._recoveryOfClientMessageId }
        : {}),
      ...(serverMsg._recoveryMode === undefined &&
      (localMsg._recoveryMode === "checkpoint" || localMsg._recoveryMode === "replay")
        ? { _recoveryMode: localMsg._recoveryMode }
        : {}),
      ...(serverMsg._automaticRecovery === undefined &&
      typeof localMsg._automaticRecovery === "boolean"
        ? { _automaticRecovery: localMsg._automaticRecovery }
        : {}),
      // Automatic-retry lineage is client-only too. Dropping it on a server echo restarted every
      // retry at attempt 2 under a new root, so the shared 1..10 cap never fired and a turn that
      // kept failing before dispatch was resent forever (OCV5-355, double-failure-card probe:
      // 80 sends in 10s).
      ...(serverMsg._automaticRecoveryRootClientMessageId === undefined &&
      typeof localMsg._automaticRecoveryRootClientMessageId === "string" &&
      localMsg._automaticRecoveryRootClientMessageId.length > 0
        ? { _automaticRecoveryRootClientMessageId: localMsg._automaticRecoveryRootClientMessageId }
        : {}),
      ...(serverMsg._automaticRecoveryAttempt === undefined &&
      Number.isSafeInteger(localMsg._automaticRecoveryAttempt)
        ? { _automaticRecoveryAttempt: localMsg._automaticRecoveryAttempt }
        : {}),
      ...(serverMsg._automaticRecoveryMax === undefined &&
      Number.isSafeInteger(localMsg._automaticRecoveryMax)
        ? { _automaticRecoveryMax: localMsg._automaticRecoveryMax }
        : {}),
    };
    return Object.keys(localFields).length > 0 ? { ...serverMsg, ...localFields } : serverMsg;
  }
  // 本地已把 delegate 工具行**原位转换**成 agent-group 富卡（normalizeDelegateToolRow），
  // server 同 id 仍是转换前的 tool 行。直接 server-wins 会把富卡打回裸工具行、丢掉流式期
  // 积累的 childBlocks。此时以本地富卡为底,只从 server 行回填完成态/结果预览（server 可能
  // 带着客户端离线期间才到达的最终输出）。
  if (localMsg.role === "agent-group" && (nativeGroup(localMsg) || nativeGroup(serverMsg)) &&
      (serverMsg.role === "tool" || serverMsg.role === "agent-group") &&
      processIdentityKey(localMsg) === processIdentityKey(serverMsg) && toolIdentity(localMsg)) {
    return foldResultIntoAgentGroup({ ...localMsg, ...serverMsg, inputJson: localMsg.inputJson,
      childBlocks: localMsg.childBlocks ?? serverMsg.childBlocks }, {
        ...serverMsg, _completed: localMsg._completed || serverMsg._completed,
      });
  }
  if (localMsg.role === "agent-group" && localMsg._delegate === true && serverMsg.role === "tool") {
    let out: ChatMessage | null = null;
    const ensure = () => (out ??= { ...localMsg });
    const preview = friendlyDelegateResultPreview(serverMsg.output);
    if (preview && !localMsg._resultPreview) ensure()._resultPreview = preview.slice(0, 200);
    if (serverMsg.inputJson !== undefined) ensure().inputJson = serverMsg.inputJson;
    if (serverMsg.partialJson !== undefined) ensure().partialJson = serverMsg.partialJson;
    if (serverMsg.inputPreview !== undefined) ensure().inputPreview = serverMsg.inputPreview;
    if (serverMsg.output !== undefined) ensure().output = serverMsg.output;
    if (serverMsg.bashTail !== undefined) ensure().bashTail = serverMsg.bashTail;
    if (serverMsg.error && !localMsg._isError) ensure()._isError = true;
    if (serverMsg._completed && !localMsg._completed) ensure()._completed = true;
    return out ?? localMsg;
  }
  if (!isTeamOwnedRole(serverMsg.role) || serverMsg.role !== localMsg.role) return serverMsg;

  const server = serverMsg as unknown as Record<string, unknown>;
  const local = localMsg as unknown as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  const ensureOut = () => {
    if (!out) out = { ...server };
    return out;
  };
  const copyIfMissing = (key: keyof ChatMessage | "entries" | "summary" | "goal" | "error" | "_adoptedInto") => {
    const sk = String(key);
    if (hasOwn(server, sk)) return;
    if (!hasOwn(local, sk)) return;
    ensureOut()[sk] = local[sk];
  };
  const copyStringIfRicher = (key: keyof ChatMessage | "summary" | "goal" | "_adoptedInto") => {
    const sk = String(key);
    const lv = local[sk];
    if (!nonEmptyString(lv)) return;
    const sv = server[sk];
    if (!nonEmptyString(sv) || lv.length > sv.length) ensureOut()[sk] = lv;
  };
  const copyArrayIfRicher = (key: "childBlocks" | "entries") => {
    const la = Array.isArray(local[key]) ? (local[key] as unknown[]) : [];
    if (la.length === 0) return;
    const sa = Array.isArray(server[key]) ? (server[key] as unknown[]) : [];
    if (la.length > sa.length) ensureOut()[key] = local[key];
  };

  if (!nonEmptyString(server.text) && nonEmptyString(local.text)) ensureOut().text = local.text;
  copyArrayIfRicher("childBlocks");
  copyArrayIfRicher("entries");
  // 字段清单从 @openclaude/protocol/teamCards 单一权威派生(服务端 strip 白名单同源),
  // 新增团队展示字段只加在那里,两侧自然同步;数组字段上面已按"更富者胜"特判。
  for (const key of TEAM_CARD_CLIENT_DISPLAY_FIELDS) {
    if (key === "childBlocks" || key === "entries") continue;
    copyIfMissing(key);
  }
  for (const key of [
    "_delegateAgentId",
    "_delegateGoal",
    "_agentGroupOrigin",
    "_delegateRunId",
    "_resultPreview",
    "runId",
    "goal",
    "summary",
    "_adoptedInto",
  ] as const) {
    copyStringIfRicher(key);
  }
  if (localMsg._teamFallback === true && serverMsg._teamFallback !== true) {
    ensureOut()._teamFallback = true;
  }
  return (out as ChatMessage | null) ?? serverMsg;
}

function validPositiveTs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

interface DurableSlotBound {
  seq: number;
  prefixMaxTs: number;
}

function buildDurableSlotBounds(messages: readonly ChatMessage[]): {
  slots: DurableSlotBound[];
  prefixMaxTsBySeq: Map<number, number>;
} {
  const maxTsBySeq = new Map<number, number>();
  for (const m of messages) {
    if (!m || !validHistoryOrder(m._orderSeq)) continue;
    const seq = m._orderSeq;
    const ts = validPositiveTs(m.ts) ? m.ts : 0;
    const prev = maxTsBySeq.get(seq);
    if (prev === undefined || ts > prev) maxTsBySeq.set(seq, ts);
  }
  if (maxTsBySeq.size === 0) {
    return { slots: [], prefixMaxTsBySeq: new Map() };
  }
  const orderedSeqs = [...maxTsBySeq.keys()].sort((a, b) => a - b);
  const slots: DurableSlotBound[] = [];
  const prefixMaxTsBySeq = new Map<number, number>();
  let runningMaxTs = 0;
  for (const seq of orderedSeqs) {
    const slotTs = maxTsBySeq.get(seq) ?? 0;
    if (slotTs > runningMaxTs) runningMaxTs = slotTs;
    slots.push({ seq, prefixMaxTs: runningMaxTs });
    prefixMaxTsBySeq.set(seq, runningMaxTs);
  }
  return { slots, prefixMaxTsBySeq };
}

/**
 * 自愈被旧版本倒挂/焊死在更晚耐久行之后的无序本地 user 锚点（OCV5-969）：
 * 若无序 user 行的 `ts` 严格早于其 carry-forward 锚点对应的耐久前缀最大时间戳，
 * 则回退到满足 `prefixMaxTs <= user.ts` 的最大耐久 `_orderSeq`（无则回退到 `0`）。
 * 因 `prefixMaxTs` 随 `_orderSeq` 单调不减，回退后二次排序必然到达不动点（幂等）。
 */
function healPoisonedUserAnchor(
  candidateAnchor: number,
  userTs: number,
  bounds: { slots: DurableSlotBound[]; prefixMaxTsBySeq: Map<number, number> },
): number {
  if (candidateAnchor <= 0 || bounds.slots.length === 0) return candidateAnchor;
  let anchorMaxTs = bounds.prefixMaxTsBySeq.get(candidateAnchor);
  if (anchorMaxTs === undefined) {
    for (const slot of bounds.slots) {
      if (slot.seq > candidateAnchor) break;
      anchorMaxTs = slot.prefixMaxTs;
    }
  }
  if (anchorMaxTs === undefined || anchorMaxTs <= 0 || userTs >= anchorMaxTs) {
    return candidateAnchor;
  }
  let healed = 0;
  for (const slot of bounds.slots) {
    if (slot.seq >= candidateAnchor) break;
    if (slot.prefixMaxTs <= userTs) {
      healed = slot.seq;
    } else {
      break;
    }
  }
  return healed;
}

/**
 * 历史全序稳定排序。展示主轴 = 冻结的 `_orderSeq`(首次持久化即定、任何 patch 不改);缺自身
 * `_orderSeq` 的本地乐观行**锚定到插入序里最近一条带 `_orderSeq` 的耐久行**(anchorOrderSeq
 * carry-forward),锚内再按 `(ts, 插入序 idx)` 定序 —— 这样耐久行位置绝对冻结,乐观窗只在锚点内
 * 浮动,server echo 后自然收敛。同一 tape 的展开行共享一个 `_orderSeq`，其内部再按持久的
 * `_turnTapeOrdinal` 排序，不能让各 record 的 wall clock 回拨把终答移到 thinking/tool 前。
 * 若无 `_orderSeq` 的本地 user 行因历史污染落在更晚耐久行之后（`ts < anchorPrefixMaxTs`），
 * `healPoisonedUserAnchor` 将其锚点回退到对应更早耐久槽（含 `0`），使权威同步具备自愈能力。
 * 比较器是**单一字典序元组**
 * `(anchorOrderSeq, durableRank, intraRank, tapeOrdinal, ts, idx)`，末键全局唯一，保持全序。
 * `anchorOverrides` 只修复 full merge 重排出来的 preservedMid；override 不写回消息也不更新 carry。
 */
export function stableSortByTs(
  messages: ChatMessage[],
  anchorOverrides?: ReadonlyMap<ChatMessage, number>,
): ChatMessage[] {
  if (messages.length <= 1) return messages;
  const durableBounds = buildDurableSlotBounds(messages);
  const healedUserAnchors = new Map<string, number>();
  let anchorOrderSeq = 0;
  const sorted = messages
    .map((m, idx) => {
      const ownOrderSeq = validHistoryOrder(m._orderSeq) ? m._orderSeq : null;
      if (ownOrderSeq !== null) anchorOrderSeq = ownOrderSeq;
      const rawOverride = anchorOverrides?.get(m);
      const override =
        typeof rawOverride === "number" && Number.isSafeInteger(rawOverride) && rawOverride >= 0
          ? rawOverride
          : null;
      let resolvedAnchor = ownOrderSeq ?? override ?? anchorOrderSeq;
      if (ownOrderSeq === null) {
        if (m.role === "user" && validPositiveTs(m.ts) && resolvedAnchor > 0) {
          const healed = healPoisonedUserAnchor(resolvedAnchor, m.ts, durableBounds);
          if (healed !== resolvedAnchor) {
            resolvedAnchor = healed;
            if (typeof m.id === "string" && m.id.length > 0) {
              healedUserAnchors.set(m.id, healed);
            }
          }
        } else if (m.role !== "user" && override === null && healedUserAnchors.size > 0) {
          const owner = turnOwnerId(m);
          if (owner && healedUserAnchors.has(owner)) {
            resolvedAnchor = healedUserAnchors.get(owner)!;
          }
        }
      }
      const tapeOrdinal =
        typeof m._turnTapeId === "string" && m._turnTapeId.length > 0 &&
        typeof m._turnTapeOrdinal === "number" &&
        Number.isSafeInteger(m._turnTapeOrdinal) && m._turnTapeOrdinal >= 0
          ? m._turnTapeOrdinal
          : null;
      const logicalOrdinal =
        typeof m._timelineLogicalOrdinal === "number" &&
        Number.isSafeInteger(m._timelineLogicalOrdinal) && m._timelineLogicalOrdinal >= 0
          ? m._timelineLogicalOrdinal
          : 0;
      return {
        m,
        idx,
        // override 刻意不写回 carry：tail 仍锚到合并载荷最后一条耐久行。
        anchorOrderSeq: resolvedAnchor,
        // 同一 _orderSeq 槽内**耐久行恒先于**锚定其上的本地乐观行:锚点语义是「该乐观行按
        // 插入序紧跟这条耐久行之后」,故即便时钟偏移让乐观行 ts 更小,也绝不得排到锚点耐久行
        // 之前。这条 tiebreak 还消除 anchor carry-forward 的**非幂等**——否则乐观行被更小的
        // ts 甩到锚点耐久行之前,下一趟排序会重新锚定到更靠前的耐久行 → 顺序反复漂移。
        durableRank: ownOrderSeq !== null ? 0 : 1,
        // 折叠标题先于展开正文；正文按 tape ordinal；无 ordinal 的 terminal/sentinel
        // 补充行置后。全是 legacy 无 ordinal 时 rank 相同，仍回退 ts/index。
        intraRank: m._turnTapeProcess === true ? 0 : tapeOrdinal !== null ? 1 : 2,
        tapeOrdinal: tapeOrdinal ?? 0,
        logicalOrdinal,
        ts: typeof m?.ts === "number" && Number.isFinite(m.ts) ? m.ts : 0,
      };
    })
    // One lexicographic tuple for every pair makes the comparator transitive.
    // Durable-first-within-slot keeps it idempotent; missing ts is a local
    // tie-breaker value, never a whole-sort bailout.
    .sort((a, b) =>
      a.anchorOrderSeq - b.anchorOrderSeq ||
      a.durableRank - b.durableRank ||
      a.intraRank - b.intraRank ||
      a.tapeOrdinal - b.tapeOrdinal ||
      a.logicalOrdinal - b.logicalOrdinal ||
      a.ts - b.ts ||
      a.idx - b.idx)
    .map((x) => x.m);
  return sorted.every((message, index) => message === messages[index]) ? messages : sorted;
}
