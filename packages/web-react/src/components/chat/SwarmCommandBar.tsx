/**
 * Swarm 交互式指挥台操控栏（OCV5-833 · Clarvy Atelier）。
 *
 * 位于 SwarmBoardDrawer 底部：
 *   - 活跃态（`active === true`）：支持选择 `@coordinator` / `@<member>` / `@all` 发送协作指令
 *     （成功后触发轻量乐观回显 + Toast），支持对非 coordinator 存活成员发起二次确认「停止该成员」；
 *   - 终态（`active === false`）：收敛为只读归档条并提供「引用到主输入框继续追问」快捷动作，
 *     严禁渲染可发送指令框或红色停止按钮。
 */
import type { SwarmBoardPost, SwarmMemberSnapshot } from "@openclaude/protocol/browser";
import { AlertTriangle, Check, CheckCircle2, ChevronDown, Lock, OctagonX, Quote, RotateCcw, Send, ShieldAlert } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useMemo, useState } from "react";
import { cancelInflightDelegate } from "../../lib/chat/sessionBackgroundTasks";
import { isArchivedSwarmMember } from "../../lib/chat/swarmMemberState";
import { apiErrorMessage } from "../../lib/api";
import {
  type SwarmSteerSuccess,
  type SwarmTerminateSuccess,
  type SwarmWakeDelivery,
  concludeRoundtable,
  requestSwarmTerminate,
  sendSwarmSteer,
  triggerRoundtableNextRound,
} from "../../lib/api/wave4Api";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import "../ui/swarmInlineStudio.css";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Spinner,
  type ToastTone,
  useToast,
} from "../ui";

export function formatSwarmSteerToast(res: SwarmSteerSuccess): { message: string; tone: ToastTone } {
  if (res.wakeDelivery === "board_only_unwoken") {
    return {
      message: `已写入讨论板（#${res.seq}），未即时唤醒目标成员（将在其下次读板时可见）`,
      tone: "info",
    };
  }
  return {
    message: `已向 @${res.target} 发送指令（#${res.seq}）`,
    tone: "success",
  };
}

export function formatSwarmTerminateToast(res: SwarmTerminateSuccess): { message: string; tone: ToastTone } {
  if (res.status === "confirmed") {
    return { message: `已停止 @${res.memberName}`, tone: "success" };
  }
  if (res.status === "already_killed") {
    return { message: `@${res.memberName} 已停止`, tone: "info" };
  }
  if (res.wakeDelivery === "board_only_unwoken") {
    const seqSuffix = typeof res.noticeSeq === "number" ? `（#${res.noticeSeq}）` : "";
    return {
      message: `已写入停止 @${res.memberName} 请求${seqSuffix}，未即时唤醒协调者（将在其下次读板时可见）`,
      tone: "info",
    };
  }
  return { message: `已请求停止 @${res.memberName}`, tone: "info" };
}

export type SwarmCommandBarProps = {
  sessionId?: string | null;
  auth: AuthSession | null;
  members: readonly SwarmMemberSnapshot[];
  selectedMember?: string | null;
  selectedChannel?: string | null;
  active: boolean;
  swarmMode?: boolean;
  stopRequestedMembers?: ReadonlySet<string>;
  onMemberStopRequested?: (memberName: string) => void;
  onFollowUpToComposer?: () => void;
  onSwitchToSoloFollowUp?: () => void;
  onOptimisticSteer?: (post: SwarmBoardPost, wakeDelivery?: SwarmWakeDelivery) => void;
};

type SwarmTargetOption = { value: string; label: string; isCoordinator: boolean; killed: boolean };

function buildSwarmTargetOptions(members: readonly SwarmMemberSnapshot[]): SwarmTargetOption[] {
  const out: SwarmTargetOption[] = [];
  const seen = new Set<string>();
  const push = (value: string, label: string, isCoordinator: boolean, killed: boolean) => {
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ value, label, isCoordinator, killed });
  };
  const coord = members.find((m) => m.role === "coordinator" || m.name.toLowerCase() === "coordinator");
  push(coord?.name ?? "coordinator", `@${coord?.name ?? "coordinator"} (协调者)`, true, false);
  for (const m of members) {
    if (isArchivedSwarmMember(m) || m.delegateState === "failed") continue;
    push(m.name, `@${m.name}`, m.role === "coordinator" || m.name.toLowerCase() === "coordinator", false);
  }
  push("all", "@all (全体广播)", true, false);
  return out;
}

function SwarmReadonlyArchiveBar({
  swarmMode,
  onSwitchToSoloFollowUp,
  onFollowUpToComposer,
}: {
  swarmMode: boolean;
  onSwitchToSoloFollowUp?: () => void;
  onFollowUpToComposer?: () => void;
}) {
  return (
    <div
      className="oc-studio-well flex flex-wrap items-center justify-between gap-2 rounded-none border-x-0 border-b-0 px-3.5 py-2.5 sm:px-4"
      data-testid="swarm-command-bar"
      data-swarm-readonly="true"
    >
      <span className="inline-flex min-w-0 items-center gap-2 text-caption text-muted">
        <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-hover text-faint" aria-hidden>
          <Lock size={11} />
        </span>
        <span className="truncate">本次蜂群协作已结束，讨论板为只读归档</span>
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        {swarmMode && onSwitchToSoloFollowUp && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="swarm-readonly-solo-followup-btn"
            onClick={onSwitchToSoloFollowUp}
            className="oc-spring-press min-h-11 shrink-0 rounded-full text-muted hover:text-fg sm:min-h-8"
          >
            切回单兵继续追问
          </Button>
        )}
        {onFollowUpToComposer && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="swarm-readonly-followup-btn"
            onClick={onFollowUpToComposer}
            className="oc-swarm-studio-cta oc-spring-press min-h-11 shrink-0 rounded-full border border-border-strong bg-surface text-fg hover:bg-hover dark:bg-elevated sm:min-h-8"
          >
            <Quote size={12} aria-hidden />
            引用到主输入框继续追问
          </Button>
        )}
      </div>
    </div>
  );
}

function SwarmTerminateConfirmStrip({
  delegated,
  target,
  killReason,
  killing,
  canDispatch,
  onChangeReason,
  onCancel,
  onConfirm,
}: {
  delegated: boolean;
  target: string;
  killReason: string;
  killing: boolean;
  canDispatch: boolean;
  onChangeReason: (reason: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      data-testid="swarm-terminate-confirm"
      data-tone="warning"
      className="oc-studio-tint mb-2 flex flex-wrap items-center gap-2 rounded-xl px-3 py-2"
    >
      <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-warning">
        <ShieldAlert size={13} aria-hidden />
        确认停止 @{target}？
      </span>
      {!delegated && <input
        type="text"
        value={killReason}
        onChange={(e) => onChangeReason(e.target.value)}
        placeholder="可选：填写停止原因"
        aria-label="停止原因"
        data-testid="swarm-terminate-reason"
        className="oc-studio-well h-9 min-w-0 flex-1 rounded-full px-3 text-base text-fg outline-none transition-colors placeholder:text-sm placeholder:text-faint focus:border-accent/45 focus:bg-surface focus:ring-2 focus:ring-accent/15 md:h-8 md:text-sm"
      />}
      <div className="flex shrink-0 items-center gap-1.5">
        <Button type="button" size="sm" variant="ghost" disabled={killing} onClick={onCancel} className="min-h-11 rounded-full sm:min-h-8">
          取消
        </Button>
        <Button
          type="button"
          size="sm"
          variant="danger"
          disabled={killing || !canDispatch}
          data-testid="swarm-terminate-confirm-btn"
          onClick={onConfirm}
          className="min-h-11 rounded-full sm:min-h-8"
        >
          {killing ? <Spinner size={11} /> : <OctagonX size={12} aria-hidden />}
          确认停止
        </Button>
      </div>
    </div>
  );
}

function SwarmTargetMenu({
  target,
  currentValue,
  options,
  ariaLabel,
  triggerTestId,
  optionTestIdPrefix,
  triggerClassName,
  onSelectTarget,
}: {
  target: string;
  currentValue: string;
  options: readonly { value: string; label: string }[];
  ariaLabel: string;
  triggerTestId: string;
  optionTestIdPrefix: string;
  triggerClassName: string;
  onSelectTarget: (value: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          data-testid={triggerTestId}
          data-target-value={currentValue}
          className={triggerClassName}
        >
          <span className="truncate font-mono">@{currentValue}</span>
          <ChevronDown size={12} strokeWidth={1.85} aria-hidden className="shrink-0 text-faint" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="max-h-[min(45dvh,16rem)] min-w-[12.5rem] overflow-y-auto">
        {options.map((opt) => {
          const selected = opt.value === target;
          return (
            <DropdownMenuItem
              key={opt.value}
              data-testid={`${optionTestIdPrefix}${opt.value}`}
              onSelect={() => onSelectTarget(opt.value)}
            >
              <span className="min-w-0 flex-1 truncate font-mono text-meta">{opt.label}</span>
              {selected && <Check size={13} strokeWidth={2.25} aria-hidden className="shrink-0 text-accent" />}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function SwarmCommandBar({
  sessionId,
  auth,
  members,
  selectedMember,
  selectedChannel,
  active,
  swarmMode = false,
  stopRequestedMembers,
  onMemberStopRequested,
  onFollowUpToComposer,
  onSwitchToSoloFollowUp,
  onOptimisticSteer,
}: SwarmCommandBarProps) {
  const toast = useToast();
  const targetOptions = useMemo(() => buildSwarmTargetOptions(members), [members]);

  const [target, setTarget] = useState<string>("coordinator");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmKill, setConfirmKill] = useState(false);
  const [killReason, setKillReason] = useState("");
  const [killing, setKilling] = useState(false);

  const projected = members.find((m) => m.name === target && m.delegateRunId);
  // A resumed member can own a new job. Do not reuse the previous confirmation.
  useEffect(() => {
    setConfirmKill(false);
    setKillReason("");
  }, [target, projected?.delegateRunId]);
  useEffect(() => {
    if (!targetOptions.some((opt) => opt.value === target)) setTarget(targetOptions[0]?.value ?? "coordinator");
  }, [targetOptions, target]);

  // 点击左侧花名册成员时自动联动操控栏目标
  useEffect(() => {
    if (!selectedMember) return;
    const hit = targetOptions.find((opt) => opt.value.toLowerCase() === selectedMember.toLowerCase());
    if (hit) {
      setTarget(hit.value);
      setConfirmKill(false);
    }
  }, [selectedMember, targetOptions]);

  // 蜂群转入终态时立即收起任何未完成的停止确认态
  useEffect(() => {
    if (!active && confirmKill) {
      setConfirmKill(false);
      setKillReason("");
    }
  }, [active, confirmKill]);

  // 终态收敛为只读归档提示条，严禁渲染发送框或危险停止按钮
  if (!active) {
    return (
      <SwarmReadonlyArchiveBar
        swarmMode={swarmMode}
        onSwitchToSoloFollowUp={onSwitchToSoloFollowUp}
        onFollowUpToComposer={onFollowUpToComposer}
      />
    );
  }

  const currentOpt = targetOptions.find((o) => o.value === target) ?? targetOptions[0];
  const canSteer = !projected && currentOpt?.value === target;
  const canTerminateTarget = Boolean(
    currentOpt && currentOpt.value === target && !currentOpt.isCoordinator && target !== "all" && !currentOpt.killed && (!projected || projected.delegateJobId),
  );
  const canDispatch = Boolean(auth && sessionId);

  const handleSendSteer = async () => {
    const trimmed = message.trim();
    if (!canSteer || !trimmed || sending || !canDispatch || !auth || !sessionId) return;
    setSending(true);
    try {
      const res = await sendSwarmSteer(auth, sessionId, {
        target,
        message: trimmed,
        channel: selectedChannel || "main",
      });
      setMessage("");
      onOptimisticSteer?.(
        {
          seq: res.seq,
          agent: res.agent || "user",
          text: res.text || `[steer] @${res.target} ${trimmed}`,
          channel: res.channel || selectedChannel || "main",
          time: res.time || new Date().toISOString(),
          mentions: res.mentions?.length ? res.mentions : [res.target],
        },
        res.wakeDelivery,
      );
      const feedback = formatSwarmSteerToast(res);
      toast(feedback.message, feedback.tone);
    } catch (err: unknown) {
      toast(apiErrorMessage(err, "发送指令失败，请稍后重试", "toast"), "error");
    } finally {
      setSending(false);
    }
  };

  const handleConfirmTerminate = async () => {
    if (!canTerminateTarget || killing || !canDispatch || !auth || !sessionId) return;
    setKilling(true);
    try {
      if (projected?.delegateJobId) {
        const result = await cancelInflightDelegate(sessionId, projected.delegateJobId, auth);
        if (!result.ok || !result.cancelled) {
          toast("未能停止委派，请检查最新状态", "error");
          return;
        }
        setConfirmKill(false);
        setKillReason("");
        onMemberStopRequested?.(target);
        toast("已请求停止委派", "success");
        return;
      }
      const res = await requestSwarmTerminate(auth, sessionId, {
        memberName: target,
        reason: killReason.trim() || undefined,
      });
      setConfirmKill(false);
      setKillReason("");
      if (res.status === "requested") {
        onMemberStopRequested?.(target);
      }
      const feedback = formatSwarmTerminateToast(res);
      toast(feedback.message, feedback.tone);
    } catch (err: unknown) {
      toast(apiErrorMessage(err, "停止成员失败，请稍后重试", "toast"), "error");
    } finally {
      setKilling(false);
    }
  };

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleSendSteer();
    }
  };

  return (
    <div
      className="border-t border-border/70 bg-surface px-3.5 py-2.5 sm:px-4"
      data-testid="swarm-command-bar"
    >
      {/* 二次确认停止成员 */}
      {confirmKill && canTerminateTarget && (
        <SwarmTerminateConfirmStrip
          delegated={Boolean(projected)}
          target={target}
          killReason={killReason}
          killing={killing}
          canDispatch={canDispatch}
          onChangeReason={setKillReason}
          onCancel={() => {
            setConfirmKill(false);
            setKillReason("");
          }}
          onConfirm={() => void handleConfirmTerminate()}
        />
      )}

      {/* Soft Studio 一体化指挥胶囊壳：768px 窄屏自然换行，lg+ 单行排布 */}
      <div className="oc-studio-well flex flex-wrap items-center gap-1.5 rounded-xl p-1.5 transition-colors focus-within:border-accent/45 focus-within:bg-surface focus-within:ring-2 focus-within:ring-accent/15 lg:flex-nowrap lg:gap-2">
        <SwarmTargetMenu
          target={target}
          currentValue={currentOpt?.value ?? target}
          options={targetOptions}
          ariaLabel="选择发送目标"
          triggerTestId="swarm-command-target"
          optionTestIdPrefix="swarm-command-target-option-"
          triggerClassName="oc-swarm-studio-cta oc-spring-press inline-flex min-h-11 min-w-11 max-w-[11rem] shrink-0 items-center justify-center gap-1 rounded-full border border-border-strong bg-surface px-2.5 text-caption font-medium text-fg transition-colors hover:bg-hover dark:bg-elevated outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:min-w-0 md:h-8"
          onSelectTarget={(value) => {
            setTarget(value);
            setConfirmKill(false);
          }}
        />

        <input
          type="text"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={onInputKeyDown}
          disabled={!canSteer || !canDispatch || sending}
          aria-label="指令内容"
          data-testid="swarm-command-input"
          placeholder={
            projected ? "委派成员请通过协调者转达" : canDispatch ? `向 @${target} 发送消息或指令…` : "仅在在线会话中支持发送指令"
          }
          className="min-h-11 min-w-[9rem] flex-1 bg-transparent px-2 text-base text-fg outline-none placeholder:text-sm placeholder:text-faint disabled:opacity-50 sm:min-h-8 md:h-8 md:text-sm"
        />

        <div className="ml-auto flex shrink-0 items-center gap-1.5 lg:ml-0">
          {projected && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="swarm-command-switch-coordinator"
              onClick={() => setTarget("coordinator")}
              className="oc-spring-press min-h-11 rounded-full sm:min-h-8 md:h-8"
            >
              切至 @coordinator 转达
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="accent"
            disabled={!canSteer || !canDispatch || !message.trim() || sending}
            data-testid="swarm-command-send"
            onClick={() => void handleSendSteer()}
            className="oc-spring-press min-h-11 min-w-11 rounded-full sm:min-h-8 sm:min-w-0 md:h-8"
          >
            {sending ? <Spinner size={12} /> : <Send size={12} aria-hidden />}
            发送指令
          </Button>

          {canTerminateTarget && (
            <>
              {stopRequestedMembers?.has(target.toLowerCase()) && (
                <Badge tone="warning" size="sm" data-testid="swarm-terminate-pending-badge" className="rounded-full">
                  请求停止中
                </Badge>
              )}
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={!canDispatch || killing}
                data-testid="swarm-terminate-trigger"
                onClick={() => setConfirmKill((v) => !v)}
                title={`停止 @${target}`}
                className={cn(
                  "oc-spring-press min-h-11 min-w-11 rounded-full text-danger sm:min-h-8 sm:min-w-0 md:h-8",
                  confirmKill && "ring-2 ring-ring",
                )}
              >
                <AlertTriangle size={12} aria-hidden />
                {stopRequestedMembers?.has(target.toLowerCase()) ? "再次请求停止" : "停止该成员"}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export type RoundtableCommandBarProps = {
  sessionId?: string | null;
  auth: AuthSession | null;
  members: readonly SwarmMemberSnapshot[];
  selectedMember?: string | null;
  paused?: boolean;
  stage?: string;
  onOptimisticSteer?: (post: SwarmBoardPost, wakeDelivery?: SwarmWakeDelivery) => void;
};

function buildRoundtableTargetOptions(members: readonly SwarmMemberSnapshot[]) {
  const out: { value: string; label: string }[] = [{ value: "all", label: "@all (全体席位)" }];
  const seen = new Set<string>(["all"]);
  for (const m of members) {
    if (m.status === "killed") continue;
    const key = m.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const display = m.displayName?.trim();
    out.push({
      value: m.name,
      label: display && display !== m.name ? `@${m.name} (${display})` : `@${m.name}`,
    });
  }
  return out;
}

function roundtableCommandPlaceholder(canDispatch: boolean, target: string, paused: boolean): string {
  if (!canDispatch) return "仅在在线会话中支持主席插话";
  if (target !== "all") return `向 @${target} 发起针对性追问…`;
  return paused
    ? "输入主席指示、拍板补充，或直接点「再辩一轮」/「拍板结案」…"
    : "向全体席位插话引导，或点击席位胶囊 @点名追问…";
}

function RoundtableConcludeConfirmStrip({
  visible,
  onCancel,
  onConfirm,
}: {
  visible: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!visible) return null;
  return (
    <div
      data-testid="roundtable-conclude-confirm"
      data-tone="warning"
      className="oc-studio-tint mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2"
    >
      <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-fg">
        <ShieldAlert size={14} aria-hidden className="shrink-0 text-warning" />
        确认拍板结案？将结束本场讨论并生成最终决议纪要，结案后圆桌将转为只读归档。
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onCancel}
          className="min-h-10 sm:min-h-8"
        >
          取消
        </Button>
        <Button
          type="button"
          size="sm"
          variant="accent"
          data-testid="roundtable-conclude-confirm-btn"
          onClick={onConfirm}
          className="min-h-10 sm:min-h-8"
        >
          <CheckCircle2 size={12} aria-hidden />
          确认结案
        </Button>
      </div>
    </div>
  );
}

export function RoundtableCommandBar({
  sessionId,
  auth,
  members,
  selectedMember,
  paused = false,
  stage,
  onOptimisticSteer,
}: RoundtableCommandBarProps) {
  const toast = useToast();
  const targetOptions = useMemo(() => buildRoundtableTargetOptions(members), [members]);

  const [target, setTarget] = useState<string>("all");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [nextRounding, setNextRounding] = useState(false);
  const [concluding, setConcluding] = useState(false);
  const [concludePending, setConcludePending] = useState(false);
  const [concludeSawNonPaused, setConcludeSawNonPaused] = useState(false);
  const [confirmConclude, setConfirmConclude] = useState(false);

  useEffect(() => {
    if (!concludePending) return;
    if (stage === "concluded") {
      setConcludePending(false);
      setConcludeSawNonPaused(false);
      return;
    }
    if (!paused) {
      if (!concludeSawNonPaused) setConcludeSawNonPaused(true);
      return;
    }
    if (concludeSawNonPaused && paused) {
      setConcludePending(false);
      setConcludeSawNonPaused(false);
    }
  }, [concludePending, concludeSawNonPaused, paused, stage]);

  useEffect(() => {
    if (!selectedMember) {
      setTarget("all");
      return;
    }
    const hit = targetOptions.find((opt) => opt.value.toLowerCase() === selectedMember.toLowerCase());
    if (hit) setTarget(hit.value);
  }, [selectedMember, targetOptions]);

  const canDispatch = Boolean(auth && sessionId);
  const currentOpt = targetOptions.find((o) => o.value === target) ?? targetOptions[0];

  const handleSendSteer = async () => {
    const trimmed = message.trim();
    if (!trimmed || sending || !canDispatch || !auth || !sessionId) return;
    setSending(true);
    try {
      const res = await sendSwarmSteer(auth, sessionId, {
        target,
        message: trimmed,
        channel: "main",
      });
      setMessage("");
      onOptimisticSteer?.(
        {
          seq: res.seq,
          agent: res.agent || "user",
          text: res.text || trimmed,
          channel: res.channel || "main",
          time: res.time || new Date().toISOString(),
          mentions: res.mentions?.length ? res.mentions : [res.target],
          tag: "user",
        },
        res.wakeDelivery,
      );
      toast(
        target === "all"
          ? `主席插话已广播至全体席位（#${res.seq}）`
          : `已向 @${target} 发起追问（#${res.seq}）`,
        "success",
      );
    } catch (err: unknown) {
      toast(apiErrorMessage(err, "发送插话失败，请稍后重试", "toast"), "error");
    } finally {
      setSending(false);
    }
  };

  const isConcludeBusy = concluding || concludePending;

  useEffect(() => {
    if (!canDispatch || isConcludeBusy || nextRounding || stage === "concluded") {
      setConfirmConclude(false);
    }
  }, [canDispatch, isConcludeBusy, nextRounding, stage]);

  const handleNextRound = async () => {
    if (!paused || !canDispatch || !auth || !sessionId || nextRounding || isConcludeBusy) return;
    setNextRounding(true);
    try {
      const focus = message.trim() || undefined;
      const res = await triggerRoundtableNextRound(auth, sessionId, focus ? { focus } : {});
      if (focus) setMessage("");
      toast(`已开启第 ${res.cycle} 周期 · 第 ${res.round} 轮讨论`, "success");
    } catch (err: unknown) {
      toast(apiErrorMessage(err, "启动下一轮讨论失败，请稍后重试", "toast"), "error");
    } finally {
      setNextRounding(false);
    }
  };

  const handleConclude = async () => {
    if (!canDispatch || !auth || !sessionId || isConcludeBusy || nextRounding) return;
    setConfirmConclude(false);
    setConcluding(true);
    try {
      const note = message.trim() || undefined;
      const res = await concludeRoundtable(auth, sessionId, note ? { note } : {});
      if (note) setMessage("");
      if (res.status === "concluding" || res.accepted) {
        setConcludePending(true);
        setConcludeSawNonPaused(!paused);
        toast("已拍板，正在生成决议纪要…", "success");
      } else {
        toast("已拍板结案，决议纪要已生成", "success");
      }
    } catch (err: unknown) {
      toast(apiErrorMessage(err, "拍板结案失败，请稍后重试", "toast"), "error");
    } finally {
      setConcluding(false);
    }
  };

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleSendSteer();
    }
  };

  return (
    <div
      className="border-t border-border/70 bg-surface px-3.5 py-2.5 sm:px-4"
      data-testid="roundtable-command-bar"
      data-paused={paused ? "true" : undefined}
    >
      <RoundtableConcludeConfirmStrip
        visible={confirmConclude && canDispatch && !isConcludeBusy && !nextRounding}
        onCancel={() => setConfirmConclude(false)}
        onConfirm={() => void handleConclude()}
      />
      <div className="oc-studio-well flex flex-wrap items-center gap-1.5 rounded-xl p-1.5 transition-colors focus-within:border-accent/45 focus-within:bg-surface focus-within:ring-2 focus-within:ring-accent/15 lg:flex-nowrap lg:gap-2">
        <SwarmTargetMenu
          target={target}
          currentValue={currentOpt?.value ?? target}
          options={targetOptions}
          ariaLabel="选择圆桌插话对象"
          triggerTestId="roundtable-command-target"
          optionTestIdPrefix="roundtable-command-target-option-"
          triggerClassName="oc-swarm-studio-cta oc-spring-press inline-flex min-h-10 min-w-10 max-w-[11rem] shrink-0 items-center justify-center gap-1 rounded-full border border-border-strong bg-surface px-2.5 text-caption font-medium text-fg transition-colors hover:bg-hover dark:bg-elevated outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:min-w-0"
          onSelectTarget={setTarget}
        />

        <input
          type="text"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={onInputKeyDown}
          disabled={!canDispatch || sending}
          aria-label="主席插话或追问内容"
          data-testid="roundtable-command-input"
          placeholder={roundtableCommandPlaceholder(canDispatch, target, paused)}
          className="min-h-10 min-w-[9rem] flex-1 bg-transparent px-2 text-base text-fg outline-none placeholder:text-sm placeholder:text-faint disabled:opacity-50 sm:min-h-8 md:text-sm"
        />

        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5 lg:ml-0">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!canDispatch || !message.trim() || sending}
            data-testid="roundtable-command-send"
            onClick={() => void handleSendSteer()}
            className="oc-spring-press min-h-10 rounded-full sm:min-h-8"
          >
            {sending ? <Spinner size={12} /> : <Send size={12} aria-hidden />}
            <span>插话</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!canDispatch || !paused || nextRounding || isConcludeBusy}
            title={!paused ? "当前轮次运行中，暂停后可开启下一轮" : undefined}
            data-testid="roundtable-next-round-btn"
            onClick={() => void handleNextRound()}
            className="oc-spring-press min-h-10 rounded-full sm:min-h-8"
          >
            {nextRounding ? <Spinner size={12} /> : <RotateCcw size={12} aria-hidden />}
            <span>再辩一轮</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="accent"
            disabled={!canDispatch || isConcludeBusy || nextRounding}
            data-testid="roundtable-conclude-btn"
            aria-expanded={confirmConclude}
            onClick={() => setConfirmConclude((v) => !v)}
            className="oc-spring-press min-h-10 rounded-full sm:min-h-8"
          >
            {isConcludeBusy ? <Spinner size={12} /> : <CheckCircle2 size={12} aria-hidden />}
            <span>{isConcludeBusy ? "结案中…" : "拍板结案"}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export default SwarmCommandBar;
