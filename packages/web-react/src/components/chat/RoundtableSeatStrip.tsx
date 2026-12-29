/**
 * RoundtableSeatStrip — Soft Studio 圆桌横向席位微卡条 + 「+ 邀人」弹层 + 「× 离席」二次确认（OCV5-1113）。
 */
import {
  isAllowedDelegateModel,
  type SwarmMemberSnapshot,
  type SwarmSnapshot,
} from "@openclaude/protocol/browser";
import { AlertTriangle, Check, Plus, ShieldAlert, UserPlus, Users, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Agent } from "../../lib/agents";
import { apiErrorMessage } from "../../lib/api";
import { addRoundtableMember, requestSwarmTerminate } from "../../lib/api/wave4Api";
import { useDeveloperMode } from "../../lib/developerMode";
import type { AuthSession, PublicModel } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Badge, Button, Popover, PopoverContent, PopoverTrigger, Spinner, useToast } from "../ui";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import {
  formatRoundtableCostUsd,
  formatRoundtableEffortLabel,
  publicModelDisplayName,
  roundtableMemberDisplayName,
} from "./roundtableUtils";
import { memberFailureText, humanizeSwarmModel, isSwarmActive, memberInitial, swarmMemberStyle, swarmMemberVisualState } from "./swarmUtils";

export type RoundtableSeatStripProps = {
  snapshot: SwarmSnapshot;
  sessionId?: string | null;
  auth: AuthSession | null;
  selectedMember: string | null;
  onSelectMember: (memberName: string | null) => void;
  myAgents?: readonly Agent[];
  models?: readonly PublicModel[];
  canControl: boolean;
  inviteOpen?: boolean;
  onInviteOpenChange?: (open: boolean) => void;
  invitePreferredMode?: "agent" | "model";
  onMemberAdded?: (member: SwarmMemberSnapshot) => void;
  onMemberRemoved?: (memberName: string) => void;
};

function isSeatFailed(member: SwarmMemberSnapshot): boolean {
  return member.status !== "killed" && Boolean(member.failed || member.lastError?.trim());
}

function isSeatTimedOut(member: SwarmMemberSnapshot): boolean {
  return (
    isSeatFailed(member) &&
    (member.activity === "本轮超时" || /超时|timeout/i.test(member.lastError ?? ""))
  );
}

function RoundtableFailedSeatsBanner({
  failedMembers,
  selectedMember,
  onSelectMember,
}: {
  failedMembers: readonly SwarmMemberSnapshot[];
  selectedMember: string | null;
  onSelectMember: (memberName: string | null) => void;
}) {
  return (
    <div
      data-testid="roundtable-failed-seats-banner"
      role="alert"
      className="oc-callout oc-callout-danger mt-2.5 rounded-xl px-3 py-2 text-caption"
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium text-danger">
        <AlertTriangle size={13} aria-hidden className="shrink-0" />
        <span>以下 {failedMembers.length} 个席位本轮执行异常（点击可聚焦查看详情）</span>
      </div>
      <div className="space-y-1">
        {failedMembers.map((member) => {
          const displayName = roundtableMemberDisplayName(member);
          const modelLabel = humanizeSwarmModel(member.model);
          const errorDetail = memberFailureText(member);
          const isSelected = selectedMember?.toLowerCase() === member.name.toLowerCase();
          return (
            <button
              key={member.name}
              type="button"
              data-testid={`roundtable-failed-banner-item-${member.name}`}
              data-selected={isSelected ? "true" : undefined}
              data-tone={isSelected ? "danger" : undefined}
              onClick={() => onSelectMember(member.name)}
              className={cn(
                "flex w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-lg px-2 py-1 text-left transition-colors",
                isSelected ? "oc-studio-tint ring-1 ring-danger/30" : "hover:bg-hover/60",
              )}
            >
              <span className="shrink-0 font-semibold text-fg">
                {displayName}
                {modelLabel ? (
                  <span className="ml-1 font-normal text-muted">（{modelLabel}）</span>
                ) : null}
                {(member.stepCount ?? 0) === 0 ? (
                  <span
                    data-tone="danger"
                    className="oc-studio-tint ml-1 rounded px-1 py-0 text-micro font-medium text-danger"
                  >
                    0 发言
                  </span>
                ) : null}
              </span>
              <span
                className="min-w-0 flex-1 break-words text-danger"
                title={errorDetail}
              >
                {errorDetail}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function RoundtableRemoveConfirmBar({
  confirmRemove,
  canDispatch,
  removing,
  onCancel,
  onConfirm,
}: {
  confirmRemove: string | null;
  canDispatch: boolean;
  removing: boolean;
  onCancel: () => void;
  onConfirm: (name: string) => void;
}) {
  if (!confirmRemove || !canDispatch) return null;
  return (
    <div
      data-testid="roundtable-remove-confirm"
      data-tone="warning"
      className="oc-studio-tint mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-caption"
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-warning">
        <ShieldAlert size={13} aria-hidden />
        确认请 @{confirmRemove} 离席？其既有发言将保留在讨论记录中。
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={removing}
          onClick={onCancel}
          className="rounded-full"
        >
          取消
        </Button>
        <Button
          type="button"
          size="sm"
          variant="danger"
          disabled={removing}
          data-testid="roundtable-remove-confirm-btn"
          onClick={() => onConfirm(confirmRemove)}
          className="rounded-full"
        >
          {removing ? <Spinner size={11} /> : null}
          确认离席
        </Button>
      </div>
    </div>
  );
}

export function RoundtableSeatStrip({
  snapshot,
  sessionId,
  auth,
  selectedMember,
  onSelectMember,
  myAgents = [],
  models = [],
  canControl,
  inviteOpen: controlledInviteOpen,
  onInviteOpenChange,
  invitePreferredMode,
  onMemberAdded,
  onMemberRemoved,
}: RoundtableSeatStripProps) {
  const [devMode] = useDeveloperMode();
  const toast = useToast();
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  // "+ 邀人" popover state
  const [localInviteOpen, setLocalInviteOpen] = useState(false);
  const inviteOpen = controlledInviteOpen ?? localInviteOpen;
  const setInviteOpen = (next: boolean) => {
    setLocalInviteOpen(next);
    onInviteOpenChange?.(next);
  };
  const [inviteMode, setInviteMode] = useState<"agent" | "model">(
    myAgents.some((a) => a.id !== "main") ? "agent" : "model",
  );
  useEffect(() => {
    if (inviteOpen && invitePreferredMode) {
      setInviteMode(invitePreferredMode);
    }
  }, [inviteOpen, invitePreferredMode]);
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [customDisplayName, setCustomDisplayName] = useState("");
  const [stance, setStance] = useState("");
  const [inviting, setInviting] = useState(false);

  const active = isSwarmActive(snapshot.phase);

  const liveMembers = useMemo(
    () => snapshot.members.filter((m) => m.status !== "killed"),
    [snapshot.members],
  );
  const failedMembers = useMemo(
    () => liveMembers.filter((m) => isSeatFailed(m)),
    [liveMembers],
  );
  const removedMembers = useMemo(
    () => snapshot.members.filter((m) => m.status === "killed"),
    [snapshot.members],
  );

  const selectableAgents = useMemo(
    () => myAgents.filter((a) => a.id !== "main"),
    [myAgents],
  );

  // Filter catalog models to allowed delegation/roundtable families so the
  // invite popover never defaults to or submits an unsupported model (e.g. Claude/GLM).
  const inviteableModels = useMemo(
    () => models.filter((m) => isAllowedDelegateModel(m.id)),
    [models],
  );

  const defaultModelId = useMemo(
    () => inviteableModels[0]?.id ?? "antigravity-gemini-4-neon",
    [inviteableModels],
  );

  const effectiveSelectedAgentId = selectedAgentId || selectableAgents[0]?.id || "";
  const effectiveSelectedModelId =
    selectedModelId && inviteableModels.some((m) => m.id === selectedModelId)
      ? selectedModelId
      : defaultModelId;

  const isPlanning = snapshot.roundtable?.stage === "planning";
  const canDispatch = Boolean(canControl && auth && sessionId);

  const handleConfirmRemove = async (memberName: string) => {
    if (!canDispatch || !auth || !sessionId || removing) return;
    setRemoving(true);
    try {
      const res = await requestSwarmTerminate(auth, sessionId, {
        memberName,
        reason: "主席请离席",
      });
      setConfirmRemove(null);
      onMemberRemoved?.(memberName);
      toast(
        res.status === "already_killed" ? `@${memberName} 已离席` : `已请 @${memberName} 离席`,
        "success",
      );
    } catch (err: unknown) {
      toast(apiErrorMessage(err, "请成员离席失败，请稍后重试", "toast"), "error");
    } finally {
      setRemoving(false);
    }
  };

  const handleInviteSubmit = async () => {
    if (!canDispatch || !auth || !sessionId || inviting) return;
    const isAgentMode = inviteMode === "agent" && selectableAgents.length > 0;
    const chosenAgent = isAgentMode
      ? selectableAgents.find((a) => a.id === effectiveSelectedAgentId)
      : undefined;
    const chosenModel =
      inviteableModels.find((m) => m.id === effectiveSelectedModelId) ?? inviteableModels[0];
    const modelToUse = chosenModel?.id || effectiveSelectedModelId;
    const chosenModelLabel = chosenModel ? publicModelDisplayName(chosenModel) : undefined;

    if (!modelToUse) {
      toast("请先选择一个可用模型", "error");
      return;
    }

    setInviting(true);
    try {
      const res = await addRoundtableMember(auth, sessionId, {
        model: modelToUse,
        ...(chosenAgent ? { agentId: chosenAgent.id, displayName: chosenAgent.name } : {}),
        ...(!chosenAgent && customDisplayName.trim()
          ? { displayName: customDisplayName.trim() }
          : !chosenAgent && chosenModelLabel
            ? { displayName: chosenModelLabel }
            : {}),
        ...(stance.trim() ? { stance: stance.trim() } : {}),
        triggerTurn: true,
      });
      onMemberAdded?.(res.member);
      setInviteOpen(false);
      setCustomDisplayName("");
      setStance("");
      toast(
        `已邀请「${roundtableMemberDisplayName(res.member)}」入席${res.triggeredTurn ? "并开始点评" : ""}`,
        "success",
      );
    } catch (err: unknown) {
      toast(apiErrorMessage(err, "邀请入席失败，请稍后重试", "toast"), "error");
    } finally {
      setInviting(false);
    }
  };

  return (
    <div
      data-testid="roundtable-seat-strip"
      className="border-b border-border/75 bg-bg/35 px-3.5 py-2.5 sm:px-5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {liveMembers.length === 0 && isPlanning ? (
          <span
            data-testid="roundtable-seat-strip-planning"
            className="inline-flex shrink-0 items-center gap-1.5 pr-1 text-caption font-medium text-muted"
          >
            <span className="oc-swarm-wave inline-flex h-2.5 shrink-0 items-end gap-0.5 text-accent" aria-hidden>
              <span />
              <span />
              <span />
            </span>
            <span>主模型正在动态组建席位…</span>
          </span>
        ) : (
          <span className="inline-flex shrink-0 items-center gap-1 pr-1 text-caption font-medium text-muted">
            <Users size={12} aria-hidden className="text-faint" />
            <span className="tabular-nums">席位 {liveMembers.length}</span>
          </span>
        )}

        {liveMembers.map((member) => {
          const isSelected = selectedMember?.toLowerCase() === member.name.toLowerCase();
          const style = swarmMemberStyle(member.name, member.role);
          const visual = swarmMemberVisualState(member, snapshot.phase);
          const displayName = roundtableMemberDisplayName(member);
          const modelLabel = humanizeSwarmModel(member.model);
          const effortLabel = formatRoundtableEffortLabel(member.effort);
          const selectionReason = member.selectionReason?.trim() || "";
          const memberCost = formatRoundtableCostUsd(member.costUsd, { developerMode: devMode });
          const isConfirmingThis = confirmRemove === member.name;
          const isFailed = isSeatFailed(member);
          const isTimedOut = isSeatTimedOut(member);
          const isWorking = active && member.status === "working" && !isFailed;
          const failedLabel = isTimedOut ? "超时" : "异常";
          const isSilentConcluded =
            !isFailed &&
            member.status !== "working" &&
            snapshot.roundtable?.stage === "concluded" &&
            (member.stepCount ?? 0) === 0;
          const errorDetail = memberFailureText(member);

          return (
            <div
              key={member.name}
              data-testid={`roundtable-seat-${member.name}`}
              data-selected={isSelected ? "true" : undefined}
              data-failed={isFailed ? "true" : undefined}
              data-timeout={isTimedOut ? "true" : undefined}
              data-working={isWorking ? "true" : undefined}
              data-tone={isSelected || isWorking ? "accent" : undefined}
              className={cn(
                "group inline-flex max-w-full items-center gap-1 rounded-full py-0.5 pl-1.5 pr-1.5 text-caption transition-[background-color,border-color,box-shadow] duration-150",
                isFailed
                  ? cn(
                      "oc-callout oc-callout-danger text-fg",
                      isSelected && "ring-1 ring-danger/30",
                    )
                  : isSelected
                    ? "oc-studio-tint text-fg shadow-soft ring-1 ring-accent/25"
                    : isWorking
                      ? "border border-accent/35 bg-surface text-fg shadow-soft hover:border-accent/50"
                      : "oc-studio-well text-fg hover:border-border-strong hover:bg-hover",
              )}
              title={[
                displayName,
                modelLabel ? `模型：${modelLabel}` : "",
                effortLabel ? `思考强度：${effortLabel}` : "",
                member.stance ? `视角：${member.stance}` : "",
                selectionReason ? `选席理由：${selectionReason}` : "",
                memberCost ? `费用：${memberCost}` : "",
                isFailed ? `${failedLabel}：${errorDetail}` : isSilentConcluded ? "全程未发言" : visual.statusLabel,
              ]
                .filter(Boolean)
                .join(" · ")}
            >
              <button
                type="button"
                onClick={() => onSelectMember(isSelected ? null : member.name)}
                data-testid={`roundtable-seat-focus-${member.name}`}
                className="flex min-w-0 items-center gap-1.5 text-left outline-none focus-visible:rounded-full focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  className={cn(
                    "relative flex size-5 shrink-0 items-center justify-center rounded-full text-micro font-semibold",
                    style.avatar,
                  )}
                >
                  {memberInitial(displayName)}
                  <span
                    aria-label={isFailed ? failedLabel : visual.statusLabel}
                    className={cn(
                      "absolute -bottom-0.5 -right-0.5 size-2 rounded-full ring-2 ring-surface",
                      isFailed ? "bg-danger" : visual.dotClass,
                    )}
                  />
                </span>
                <span className="max-w-[8rem] truncate font-medium text-fg">{displayName}</span>
                {isFailed ? (
                  <Badge
                    tone="danger"
                    size="sm"
                    data-testid={`roundtable-seat-failed-tag-${member.name}`}
                    className="gap-0.5 px-1.5 py-0 text-micro"
                  >
                    <AlertTriangle size={10} aria-hidden />
                    <span>{failedLabel}</span>
                  </Badge>
                ) : isWorking ? (
                  <span className="oc-swarm-wave inline-flex h-2.5 shrink-0 items-end gap-0.5 text-accent" aria-hidden>
                    <span />
                    <span />
                    <span />
                  </span>
                ) : isSilentConcluded ? (
                  <span
                    data-testid={`roundtable-seat-absent-tag-${member.name}`}
                    className="inline-flex shrink-0 items-center rounded-full border border-border/80 bg-surface px-1.5 py-0 text-micro font-medium text-muted"
                  >
                    未发言
                  </span>
                ) : null}
                {member.model && (
                  <span className="hidden items-center gap-0.5 text-micro text-faint sm:inline-flex">
                    <ModelFamilyIcon model={member.model} size={11} className="shrink-0" />
                    <span className="max-w-[6.5rem] truncate">{member.family || modelLabel}</span>
                  </span>
                )}
                {effortLabel && (
                  <span
                    data-testid={`roundtable-seat-effort-${member.name}`}
                    className="inline-flex shrink-0 items-center rounded border border-border/80 bg-surface px-1 py-0 text-micro font-medium text-muted"
                  >
                    {effortLabel}
                  </span>
                )}
              </button>

              {canDispatch && (
                <button
                  type="button"
                  data-testid={`roundtable-seat-remove-${member.name}`}
                  aria-label={`请 ${displayName} 离席`}
                  title={`请 ${displayName} 离席`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmRemove(isConfirmingThis ? null : member.name);
                  }}
                  className={cn(
                    "inline-flex size-5 shrink-0 items-center justify-center rounded-full text-faint transition-colors hover:bg-status-failed/15 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isConfirmingThis && "bg-status-failed/15 text-danger",
                  )}
                >
                  <X size={11} strokeWidth={2.2} aria-hidden />
                </button>
              )}
            </div>
          );
        })}

        {removedMembers.length > 0 && (
          <span className="oc-studio-well inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-micro text-faint tabular-nums">
            已离席 {removedMembers.length}
          </span>
        )}

        {selectedMember && (
          <button
            type="button"
            onClick={() => onSelectMember(null)}
            className="ml-0.5 text-caption font-medium text-accent hover:underline"
          >
            查看全员
          </button>
        )}

        {/* "+ 邀人" button + Soft Studio popover */}
        {canControl && (
          <Popover open={inviteOpen} onOpenChange={setInviteOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                disabled={!canDispatch}
                data-testid="roundtable-invite-trigger"
                className="oc-spring-press ml-auto inline-flex min-h-7 shrink-0 items-center gap-1 rounded-full border border-dashed border-border-strong bg-surface px-2.5 py-0.5 text-caption font-medium text-fg transition-colors hover:border-accent/50 hover:bg-accent-soft/60 hover:text-accent disabled:pointer-events-none disabled:opacity-50"
              >
                <Plus size={12} strokeWidth={2.2} aria-hidden />
                <span>邀人</span>
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              side="bottom"
              data-testid="roundtable-invite-popover"
              className="w-80 max-w-[calc(100vw-2rem)] rounded-2xl p-3.5 shadow-pop"
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-meta font-semibold text-fg">
                  <UserPlus size={14} aria-hidden className="text-accent" />
                  邀请新成员入席
                </span>
                <button
                  type="button"
                  aria-label="关闭邀人面板"
                  onClick={() => setInviteOpen(false)}
                  className="rounded-full p-1 text-faint transition-colors hover:bg-hover hover:text-fg"
                >
                  <X size={13} />
                </button>
              </div>

              {/* Mode switcher: Installed Expert vs Model Family */}
              <div className="oc-surface-recessed mb-3 grid grid-cols-2 gap-0.5 rounded-full border border-border/80 p-0.5">
                <button
                  type="button"
                  data-testid="roundtable-invite-tab-agent"
                  disabled={selectableAgents.length === 0}
                  onClick={() => setInviteMode("agent")}
                  className={cn(
                    "rounded-full px-2 py-1 text-caption font-medium transition-colors disabled:opacity-45",
                    inviteMode === "agent" && selectableAgents.length > 0
                      ? "oc-segmented-thumb text-fg"
                      : "text-muted hover:text-fg",
                  )}
                >
                  已安装专家 ({selectableAgents.length})
                </button>
                <button
                  type="button"
                  data-testid="roundtable-invite-tab-model"
                  onClick={() => setInviteMode("model")}
                  className={cn(
                    "rounded-full px-2 py-1 text-caption font-medium transition-colors",
                    inviteMode === "model" || selectableAgents.length === 0
                      ? "oc-segmented-thumb text-fg"
                      : "text-muted hover:text-fg",
                  )}
                >
                  可用模型家族
                </button>
              </div>

              {inviteMode === "agent" && selectableAgents.length > 0 ? (
                <div className="space-y-2.5">
                  <label className="block text-caption text-muted">
                    选择专家
                    <select
                      aria-label="选择已安装专家"
                      data-testid="roundtable-invite-agent-select"
                      value={effectiveSelectedAgentId}
                      onChange={(e) => setSelectedAgentId(e.target.value)}
                      className="oc-field-control mt-1 h-9 w-full rounded-xl border border-border-control/35 bg-bg px-2.5 text-base text-fg outline-none focus:border-accent md:h-8 md:text-sm"
                    >
                      {selectableAgents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {inviteableModels.length > 0 && (
                    <label className="block text-caption text-muted">
                      席位模型
                      <select
                        aria-label="选择席位模型"
                        data-testid="roundtable-invite-model-select"
                        value={effectiveSelectedModelId}
                        onChange={(e) => setSelectedModelId(e.target.value)}
                        className="oc-field-control mt-1 h-9 w-full rounded-xl border border-border-control/35 bg-bg px-2.5 text-base text-fg outline-none focus:border-accent md:h-8 md:text-sm"
                      >
                        {inviteableModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {publicModelDisplayName(m)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              ) : (
                <div className="space-y-2.5">
                  <label className="block text-caption text-muted">
                    选择模型家族
                    <select
                      aria-label="选择模型家族"
                      data-testid="roundtable-invite-model-select"
                      value={effectiveSelectedModelId}
                      onChange={(e) => setSelectedModelId(e.target.value)}
                      className="oc-field-control mt-1 h-9 w-full rounded-xl border border-border-control/35 bg-bg px-2.5 text-base text-fg outline-none focus:border-accent md:h-8 md:text-sm"
                    >
                      {inviteableModels.length > 0 ? (
                        inviteableModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {publicModelDisplayName(m)}
                          </option>
                        ))
                      ) : (
                        <option value={defaultModelId}>{humanizeSwarmModel(defaultModelId)}</option>
                      )}
                    </select>
                  </label>
                  <label className="block text-caption text-muted">
                    席位称呼（可选）
                    <input
                      type="text"
                      value={customDisplayName}
                      onChange={(e) => setCustomDisplayName(e.target.value)}
                      placeholder="例如：安全评审官"
                      aria-label="席位称呼"
                      data-testid="roundtable-invite-name-input"
                      className="oc-field-control mt-1 h-9 w-full rounded-xl border border-border-control/35 bg-bg px-2.5 text-base text-fg outline-none placeholder:text-fg/40 focus:border-accent md:h-8 md:text-sm"
                    />
                  </label>
                </div>
              )}

              <label className="mt-2.5 block text-caption text-muted">
                临时视角 / 立场（可选）
                <input
                  type="text"
                  value={stance}
                  onChange={(e) => setStance(e.target.value)}
                  placeholder="例如：从安全合规与边界故障视角挑刺"
                  aria-label="临时视角或立场"
                  data-testid="roundtable-invite-stance-input"
                  className="oc-field-control mt-1 h-9 w-full rounded-xl border border-border-control/35 bg-bg px-2.5 text-base text-fg outline-none placeholder:text-fg/40 focus:border-accent md:h-8 md:text-sm"
                />
              </label>

              <p className="mt-2.5 text-micro leading-relaxed text-faint">
                新席位入场仅同步「议题目标 + 最新活体白板 + 最近 1 轮发言」，防止上下文膨胀。
              </p>

              <div className="mt-3 flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={inviting}
                  onClick={() => setInviteOpen(false)}
                  className="rounded-full"
                >
                  取消
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="accent"
                  disabled={inviting || !canDispatch}
                  data-testid="roundtable-invite-submit"
                  onClick={() => void handleInviteSubmit()}
                  className="rounded-full"
                >
                  {inviting ? <Spinner size={12} /> : <Check size={12} aria-hidden />}
                  <span>邀请入席</span>
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        )}
      </div>

      {/* Failed seats summary banner */}
      {failedMembers.length > 0 && (
        <RoundtableFailedSeatsBanner
          failedMembers={failedMembers}
          selectedMember={selectedMember}
          onSelectMember={onSelectMember}
        />
      )}

      {/* Two-step confirm bar for removing a seat */}
      <RoundtableRemoveConfirmBar
        confirmRemove={confirmRemove}
        canDispatch={canDispatch}
        removing={removing}
        onCancel={() => setConfirmRemove(null)}
        onConfirm={(name) => void handleConfirmRemove(name)}
      />
    </div>
  );
}
