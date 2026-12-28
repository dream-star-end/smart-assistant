/**
 * 团队协作面板 —— 蜂群智能团队模式的前端视图。
 *
 * 把"队长在同一轮里并行委派的多个智能体"(渲染流里连续的 agent-group 消息)聚成**一个**
 * 清晰友好的团队面板,而不是散落的多张卡:
 *  - 头部一眼看团队规模 + 状态概览(运行中 / 完成 / 失败 计数);活跃时默认展开,全完成默认收起。
 *  - 每个队员一行:名称 + 任务 + 状态(运行中转圈 / 完成✓ / 失败✕ + 耗时),点开看其工作过程 + 结果。
 *  - 复用已有 delegate/agent-group 数据模型 + ChildBlockView,**无需后端改动**;后端真蜂群
 *    (teammate / 邮箱 / coordinator)落地后,本面板可平滑扩展承载更丰富的协作信息。
 *  - 复用从简小队头像；运行态带角色底色，终态静止并展示状态。
 *
 * memo:本组件收 {members, sig, delegateCosts},reducer 就地 mutate 成员对象(引用不变),故以合并
 * sig 比较(上层 MessageList 用每个成员的 messageSignature 拼出),sig 变才重渲——同 MessageRenderer
 * 防闪模式。delegateCosts(债D per-delegate 成本)每帧新建对象,不能进比较器(否则永不相等失效
 * memo);其取值已由上层折进 sig(每个成员的 cost 拼入),故成本变 → sig 变 → 正常重渲。
 */
import { Check, ChevronRight, Clock, X } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { type ChatMessage, isServerAuthoredRow } from "../../lib/chat/model";
import { agentTerminalStatus, reviewVerdictBadge } from "../../lib/chat/render";
import { cn, groupDigits } from "../../lib/utils";
import { Badge, Spinner } from "../ui";
import { CrewAvatar, CrewStack, deskPalette } from "../ui/ClarvyCrew";
import { resolveStudioRoleMeta } from "../ui/clarvyCrewIdentity";
import { delegateResultText, ProgressivePlainText } from "./delegateViews";
import { DelegateProcessList } from "./delegateProcessList";
import { NativeMembers, nativeTaskTitle } from "../../lib/chat/NativeMembers";
import { agentDisplayName } from "../../lib/chat/agentNames";
import { TokenUsageBadge, addTokenUsage, delegateTokenUsage } from "../ui/tokenUsage";

/** 队员是否运行中:server-authored 骨架行是终态快照,永不"运行中"。 */
function memberRunning(msg: ChatMessage): boolean {
  return !msg._completed && !isServerAuthoredRow(msg);
}

/** 队员显示名:优先委派的 agentId(经系统 agent 静态映射转显示名——hidden-reviewer 等被
 *  管理 API 404 隐藏、解析不到 displayName;用户级 id 本身可读直接回退),空则按序号兜底。 */
function memberName(msg: ChatMessage, idx: number): string {
  const name = agentDisplayName(msg._delegateAgentId);
  if (name) return name;
  if (msg._agentGroupOrigin === "codex-collab" && msg._teamFallback) {
    return `临时 Codex 子智能体 ${idx + 1}`;
  }
  return `临时子智能体 ${idx + 1}`;
}

/** 单个队员行:可折叠,运行中默认展开看进度、完成默认收起(显示结果摘要)。
 *  cost = 该队员本 turn 的委派成本(债D,来自队长助手行 usage.delegates,按 agentId 匹配)。 */
function TeamMemberRow({ msg, idx, cost }: { msg: ChatMessage; idx: number; cost?: string }) {
  const isServerRow = isServerAuthoredRow(msg);
  const running = memberRunning(msg);
  const status = agentTerminalStatus(msg);
  const resultText = delegateResultText(msg._resultPreview, status.tone);
  const native = nativeTaskTitle(msg);
  // 审查裁决徽记:仅隐藏审查员行返回非 null(PASS/未通过),与执行态徽记并列展示。
  const verdict = reviewVerdictBadge(msg);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? running;
  const children = Array.isArray(msg.childBlocks) ? msg.childBlocks : [];
  const name = native || memberName(msg, idx);
  const { desk } = resolveStudioRoleMeta({ name: msg._delegateAgentId || msg.id, role: "worker" });
  const goal = native ? "" : msg._delegateGoal || msg.text || "";
  const terminalNoChildren = !running && children.length === 0;
  const tokenUsage = delegateTokenUsage(msg);

  return (
    <div
      style={deskPalette[desk]}
      className={cn(
        "overflow-hidden rounded-2xl border bg-surface",
        running ? "border-[color-mix(in_oklch,var(--bot-shell)_34%,var(--border))]" : "border-border",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setUserOpen(!open)}
        className={cn(
          "flex min-h-11 w-full flex-wrap items-center gap-x-2.5 gap-y-1.5 px-3 py-2.5 text-left transition-colors hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          running && "bg-[color-mix(in_oklch,var(--bot-shell)_13%,var(--surface))]",
        )}
      >
        <span className="relative shrink-0">
          <CrewAvatar kind={desk} working={running} resting={!running && status.tone === "success"} />
          {!running && (
            <span aria-hidden className={cn(
              "absolute -bottom-1 -right-1 grid size-4 place-items-center rounded-full ring-2 ring-surface",
              status.tone === "warning" ? "bg-warning text-warning-fg"
                : status.tone === "danger" ? "bg-danger text-danger-fg"
                : status.tone === "neutral" ? "bg-surface text-muted" : "bg-success text-success-fg",
            )}>
              {status.tone === "warning" ? <Clock size={11} /> : status.tone === "danger" ? <X size={11} /> : status.tone === "neutral" ? <Clock size={11} /> : <Check size={11} />}
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1 basis-28">
          <span className="block truncate text-section font-semibold text-fg" title={name}>{name}</span>
          {goal && <span className="line-clamp-2 text-meta text-faint [overflow-wrap:anywhere]" title={goal}>{goal}</span>}
        </span>
        <span className="ml-auto flex max-w-[55%] flex-wrap items-center justify-end gap-x-2 gap-y-1 @max-[400px]:max-w-full">
          {running ? (
            <Badge tone="accent">运行中</Badge>
          ) : (
            <Badge tone={status.tone}>
              {status.label}
              {typeof msg._duration === "number" && msg._duration > 0
                ? ` · ${Math.round(msg._duration / 1000)}s`
                : ""}
            </Badge>
          )}
          {verdict && <Badge tone={verdict.tone}>{verdict.label}</Badge>}
          <TokenUsageBadge usage={tokenUsage} label="子 Agent" />
          {cost && <span className="font-mono text-caption font-medium tabular-nums text-faint">{groupDigits(cost)} 积分</span>}
          <ChevronRight
            size={14}
            strokeWidth={1.75}
            className={cn("text-faint transition-transform duration-200 ease-[var(--ease-spring)]", open && "rotate-90")}
          />
        </span>
      </button>

      {open && (
        <div className="border-t border-border/70">
          {native && <NativeMembers msg={msg} />}
          {!native && children.length === 0 && running && (
            <div className="flex items-center gap-2 px-3 py-2.5 text-meta text-faint">
              <Spinner size={11} /> 启动中…
            </div>
          )}
          {/* 无 childBlocks 的终态行仍展示其结果摘要。 */}
          {terminalNoChildren && (typeof resultText === "string" || isServerRow) && (
            <div className="space-y-1.5 px-3 py-2.5">
              {typeof resultText === "string" && resultText && (
                <ProgressivePlainText
                  text={resultText}
                  className="text-meta leading-relaxed text-muted"
                />
              )}
            </div>
          )}
          {children.length > 0 && <DelegateProcessList childBlocks={children} compact />}
        </div>
      )}

      {!open && !running && typeof resultText === "string" && resultText && (
        <div className="flex items-start gap-1.5 border-t border-border/70 bg-bg/35 px-3 py-1.5 text-meta text-muted">
          {status.tone === "danger" ? <X size={12} className="mt-0.5 shrink-0 text-danger" />
            : status.tone === "neutral" ? <Clock size={12} className="mt-0.5 shrink-0 text-muted" />
            : status.tone === "warning" ? <Clock size={12} className="mt-0.5 shrink-0 text-warning" />
            : <Check size={12} className="mt-0.5 shrink-0 text-success" />}
          <span className="line-clamp-1">
            {resultText.slice(0, 500)}{resultText.length > 500 ? "…" : ""}
          </span>
        </div>
      )}
    </div>
  );
}

export const TeamPanel = memo(
  function TeamPanel({
    members,
    delegateCosts,
  }: {
    members: ChatMessage[];
    sig: string;
    /** 债D:agentId → 本 turn 委派成本(十进制大数字符串)。由上层 coalesceTeam 从队长助手行
     *  usage.delegates 按 turn 锚点拼出。**必须已折进 sig**(见组件尾 memo 注释),否则成本
     *  后到时 memo 会跳过重渲。同 agentId 一轮多次委派 → 合计值,多张同名卡显示相同值(可接受粒度)。*/
    delegateCosts?: Record<string, string>;
  }) {
    const total = members.length;
    // One agent may take multiple assignments in the same batch.
    const portraits = members.slice(0, 3).map((m) => ({
      portraitKey: m.id, name: m._delegateAgentId || m.id, role: "worker" as const,
    }));
    const running = members.filter((m) => memberRunning(m)).length;
    // 终态成员按三态分桶(server 行区分超时);运行中不计。
    const terminal = members.filter((m) => !memberRunning(m));
    const failed = terminal.filter((m) => agentTerminalStatus(m).tone === "danger").length;
    const timedOut = terminal.filter((m) => agentTerminalStatus(m).tone === "warning").length;
    const unresolved = terminal.filter((m) => agentTerminalStatus(m).tone === "neutral").length;
    const done = terminal.length - failed - timedOut - unresolved;
    const hasNative = members.some(m => nativeTaskTitle(m));
    const allDone = running === 0;
    const teamTokenUsage = addTokenUsage(members.map(delegateTokenUsage));
    const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
    // 「曾经活跃过」高水位锁存:面板若在用户眼前从运行跑到完成,保持展开(继续展示各队员结果),
    // 不自动收起——否则会卸载队员行、吞掉用户手动展开的内容。只有「一进来就全完成」的历史
    // 面板才默认收起。用户显式切换(userCollapsed)始终优先。
    // 用 committed effect 锁存(非 render 期写)——保持纯渲染语义,避免 Concurrent 下被丢弃的
    // 渲染把瞬态 active 误锁进来。
    const [everActive, setEverActive] = useState(false);
    useEffect(() => {
      if (running > 0) setEverActive(true);
    }, [running]);
    const collapsed = userCollapsed ?? (allDone && !everActive);

    return (
      <fieldset className="@container min-w-0 oc-surface-card overflow-hidden rounded-2xl animate-in" data-testid="team-panel" aria-label="从简小队">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => setUserCollapsed(!collapsed)}
          className="flex min-h-11 w-full flex-wrap items-center gap-x-2.5 gap-y-1 bg-warning/[0.035] px-3.5 py-2.5 text-left transition-colors hover:bg-hover/70"
        >
          <CrewStack members={portraits} resting={allDone} />
          <span className="min-w-0 flex-1 basis-32 truncate text-body font-semibold text-fg">团队协作 · {total} {hasNative ? "组任务" : "个专家"}</span>
          <span className="ml-auto flex max-w-[55%] flex-wrap items-center justify-end gap-x-2 gap-y-1 text-caption tabular-nums @max-[440px]:max-w-full">
            {running > 0 && (
              <span className="flex items-center gap-1 font-medium text-accent">
                <Spinner size={10} /> {running} 运行中
              </span>
            )}
            {unresolved > 0 && <span className="text-muted">{unresolved} 未确认完成</span>}
            {done > 0 && <span className="text-success">✓ {done} 完成</span>}
            {failed > 0 && <span className="text-danger">✕ {failed} 失败</span>}
            {timedOut > 0 && <span className="text-warning">⏱ {timedOut} 超时</span>}
            <TokenUsageBadge usage={teamTokenUsage} label="合计" />
            <ChevronRight
              size={15}
              strokeWidth={1.75}
              className={cn("text-faint transition-transform duration-200 ease-[var(--ease-spring)]", !collapsed && "rotate-90")}
            />
          </span>
        </button>

        {!collapsed && (
          <div className="space-y-2 px-2 pb-2 @[480px]:px-3 @[480px]:pb-3">
            {members.map((m, i) => (
              <TeamMemberRow key={m.id} msg={m} idx={i} cost={delegateCosts?.[m._delegateAgentId ?? ""]} />
            ))}
          </div>
        )}
      </fieldset>
    );
  },
  (a, b) => a.sig === b.sig,
);
