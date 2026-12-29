import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Pause,
  Pencil,
  Play,
  SlidersHorizontal,
  Target,
  Trash2,
  X,
} from "lucide-react";
import {
  type JSX,
  type KeyboardEvent,
  type MutableRefObject,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import { type GoalSetInput, goalNearBudget, STATUS_LABEL } from "../../lib/goalPresentation";
import { cn, groupDigits, ratioPct } from "../../lib/utils";
import { Alert, Badge, Button, Input, Textarea } from "../ui";

export type ComposerGoalCardMode = "collapsed" | "expanded" | "edit" | "confirm-delete";

export type ComposerGoalCardProps = {
  goal: GoalStateSnapshot;
  mode: ComposerGoalCardMode;
  onModeChange: (mode: ComposerGoalCardMode) => void;
  /** 外部入口在已处于 edit 态时再次触发，用于重新聚焦编辑框 */
  editFocusNonce?: number;
  disabled?: boolean;
  onSet: (input: GoalSetInput) => Promise<unknown>;
  onAction: (action: "pause" | "resume" | "complete" | "clear") => Promise<unknown>;
  className?: string;
};

type CollapsedMicroTag = { label: string; className: string };
type GoalEditState = ReturnType<typeof useGoalEditState>;

const COMPACT_ICON_BTN_CLASS =
  "oc-btn-tactile inline-flex size-6 shrink-0 items-center justify-center rounded-full text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:-my-1.5 [@media(hover:none)]:size-9";
const EXPANDED_ACTION_BTN_CLASS = "h-7 gap-1.5 rounded-lg px-2.5 text-caption";

function elapsed(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0 ? `${h}时 ${m}分` : m > 0 ? `${m}分 ${s}秒` : `${s}秒`;
}

function resolveStatusDotClass(goal: GoalStateSnapshot, nearBudget: boolean): string {
  if (goal.status === "completed") return "bg-success";
  if (goal.status === "blocked" || (goal.status === "active" && nearBudget)) return "bg-warning";
  if (goal.status === "paused") return "bg-muted";
  if (goal.status === "active") return "bg-accent ring-2 ring-accent/20";
  return "bg-muted";
}

function resolveCollapsedMicroTag(
  goal: GoalStateSnapshot,
  nearBudget: boolean,
): CollapsedMicroTag | null {
  if (goal.status === "paused") {
    return { label: "已暂停", className: "bg-hover text-muted" };
  }
  if (goal.status === "blocked") return { label: "受阻", className: "bg-warning-soft text-warning" };
  if (goal.status === "completed") return { label: "已完成", className: "bg-success-soft text-success" };
  if (goal.status === "active" && nearBudget) {
    return { label: "接近预算", className: "bg-warning-soft text-warning" };
  }
  return null;
}

function validateGoalFormInput(
  objective: string,
  tokenBudget: string,
  creditBudget: string,
  expectedStateRevision: number,
  developerMode: boolean,
): GoalSetInput {
  const trimmedObjective = objective.trim();
  const token = tokenBudget.trim();
  const credit = creditBudget.trim();
  if (!trimmedObjective) throw new Error("请输入目标");
  if (
    token &&
    (!/^\d+$/.test(token) || Number(token) <= 0 || !Number.isSafeInteger(Number(token)))
  ) {
    throw new Error(developerMode ? "Token 预算必须是正整数" : "对话容量上限必须是正整数");
  }
  if (credit && !/^[1-9]\d*$/.test(credit)) throw new Error("积分预算必须是正整数");
  return {
    objective: trimmedObjective,
    tokenBudget: token ? Number(token) : null,
    creditBudget: credit || null,
    expectedStateRevision,
  };
}

function focusTextareaAtEnd(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.focus();
  const end = el.value.length;
  try {
    el.setSelectionRange(end, end);
  } catch {
    // 受限环境不支持 setSelectionRange，忽略即可。
  }
}

function computeBudgetProgressPct(goal: GoalStateSnapshot): number {
  const tokenPct =
    goal.tokenBudget != null ? ratioPct(String(goal.tokensUsed), String(goal.tokenBudget)) : 0;
  const creditPct = goal.creditBudget != null ? ratioPct(goal.creditsUsed, goal.creditBudget) : 0;
  return Math.min(100, Math.max(0, Math.max(tokenPct, creditPct)));
}

function useGoalRuntimeClock(goal: GoalStateSnapshot, mode: ComposerGoalCardMode): number {
  const [snapshotReceivedAt, setSnapshotReceivedAt] = useState(() => Date.now());
  const [clock, setClock] = useState(() => Date.now());

  useEffect(() => {
    const now = Date.now();
    setSnapshotReceivedAt(now);
    setClock(now);
  }, [goal.goalId, goal.stateRevision, goal.snapshotRevision, goal.timeUsedSeconds]);

  useEffect(() => {
    if (mode !== "expanded" || goal.status !== "active") return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [mode, goal.goalId, goal.stateRevision, goal.snapshotRevision, goal.status]);

  return (
    goal.timeUsedSeconds +
    (mode === "expanded" && goal.status === "active"
      ? Math.max(0, Math.floor((clock - snapshotReceivedAt) / 1_000))
      : 0)
  );
}

function useTextareaAutoFocusAndHeight(
  mode: ComposerGoalCardMode,
  objective: string,
  serverObjective: string,
  editFocusNonce: number | undefined,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  pendingCaretEndRef: MutableRefObject<boolean>,
) {
  useEffect(() => {
    if (mode !== "edit") {
      pendingCaretEndRef.current = false;
      return;
    }
    focusTextareaAtEnd(textareaRef.current);
  }, [mode, editFocusNonce, textareaRef, pendingCaretEndRef]);

  useEffect(() => {
    if (mode !== "edit") return;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 56), 160)}px`;
    if (pendingCaretEndRef.current && el.value === serverObjective) {
      pendingCaretEndRef.current = false;
      focusTextareaAtEnd(el);
    }
  }, [mode, objective, serverObjective, textareaRef, pendingCaretEndRef]);
}

function useGoalEditState(
  goal: GoalStateSnapshot,
  mode: ComposerGoalCardMode,
  editFocusNonce: number | undefined,
  openBudgetOnEnterRef: MutableRefObject<boolean>,
  selfActionRef: MutableRefObject<boolean>,
  onClearError: () => void,
) {
  const [objective, setObjective] = useState(() => goal.objective ?? "");
  const [tokenBudget, setTokenBudget] = useState(() =>
    goal.tokenBudget == null ? "" : String(goal.tokenBudget),
  );
  const [creditBudget, setCreditBudget] = useState(() => goal.creditBudget ?? "");
  const [budgetExpanded, setBudgetExpanded] = useState(
    () => goal.tokenBudget != null || goal.creditBudget != null,
  );
  const [dirty, setDirty] = useState(false);
  const [staleFromServer, setStaleFromServer] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const formRevisionRef = useRef("");
  const pendingCaretEndRef = useRef(false);
  const serverRevision = `${goal.goalId}:${goal.stateRevision}`;

  const loadForm = (snapshot: GoalStateSnapshot, forceExpandBudget?: boolean) => {
    const nextObjective = snapshot.objective ?? "";
    if (nextObjective !== objective) pendingCaretEndRef.current = true;
    setObjective(nextObjective);
    setTokenBudget(snapshot.tokenBudget == null ? "" : String(snapshot.tokenBudget));
    setCreditBudget(snapshot.creditBudget ?? "");
    setDirty(false);
    setStaleFromServer(false);
    onClearError();
    formRevisionRef.current = `${snapshot.goalId}:${snapshot.stateRevision}`;
    const hasServerBudget = snapshot.tokenBudget != null || snapshot.creditBudget != null;
    if (forceExpandBudget !== undefined) setBudgetExpanded(forceExpandBudget || hasServerBudget);
    else if (hasServerBudget) setBudgetExpanded(true);
  };

  // 进入 edit 时装载一次；编辑期间服务端版本变化：未改自动同步，已改不覆盖并展示过期提示。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅对 mode 进入/退出 edit 及服务端版本变化响应
  useEffect(() => {
    if (mode !== "edit") {
      formRevisionRef.current = "";
      selfActionRef.current = false;
      setDirty(false);
      setStaleFromServer(false);
      return;
    }
    if (formRevisionRef.current === "") {
      const forceBudget = openBudgetOnEnterRef.current;
      openBudgetOnEnterRef.current = false;
      loadForm(goal, forceBudget);
      return;
    }
    if (serverRevision === formRevisionRef.current) return;
    if (selfActionRef.current) {
      selfActionRef.current = false;
      formRevisionRef.current = serverRevision;
      if (!dirty) loadForm(goal);
      return;
    }
    if (dirty) setStaleFromServer(true);
    else loadForm(goal);
  }, [mode, serverRevision]);

  useTextareaAutoFocusAndHeight(mode, objective, goal.objective ?? "", editFocusNonce, textareaRef, pendingCaretEndRef);

  return {
    objective,
    tokenBudget,
    creditBudget,
    budgetExpanded,
    staleFromServer,
    textareaRef,
    loadForm,
    toggleBudget: () => setBudgetExpanded((prev) => !prev),
    setObjective: (v: string) => { pendingCaretEndRef.current = false; setObjective(v); setDirty(true); },
    setTokenBudget: (v: string) => { setTokenBudget(v); setDirty(true); },
    setCreditBudget: (v: string) => { setCreditBudget(v); setDirty(true); },
    markClean: () => { setDirty(false); setStaleFromServer(false); },
  };
}

function useDeleteConfirmEsc(
  mode: ComposerGoalCardMode,
  cancelBtnRef: RefObject<HTMLButtonElement | null>,
  busyRef: MutableRefObject<boolean>,
  returnModeRef: MutableRefObject<"collapsed" | "expanded">,
  onModeChange: (mode: ComposerGoalCardMode) => void,
) {
  useEffect(() => {
    if (mode !== "confirm-delete") return;
    cancelBtnRef.current?.focus();
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || busyRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      onModeChange(returnModeRef.current);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [mode, cancelBtnRef, busyRef, returnModeRef, onModeChange]);
}

function CollapsedGoalView({
  goal,
  statusDotClass,
  microTag,
  disabled,
  onExpand,
  onEdit,
  onDelete,
}: {
  goal: GoalStateSnapshot;
  statusDotClass: string;
  microTag: CollapsedMicroTag | null;
  disabled: boolean;
  onExpand: () => void;
  onEdit: () => void;
  onDelete: () => void;
}): JSX.Element {
  return (
    <div className="flex min-h-8 min-w-0 items-center gap-1.5 py-1 pl-3.5 pr-2 sm:pl-4 sm:pr-2.5">
      <button
        type="button"
        data-testid="composer-goal-card-toggle"
        aria-expanded={false}
        aria-label={`会话目标：${goal.objective}`}
        title={goal.objective}
        onClick={onExpand}
        className="oc-btn-tactile -mx-1.5 flex min-h-6 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-0.5 text-left outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-8"
      >
        <span data-testid="composer-goal-status-dot" aria-hidden="true" className={cn("size-2 shrink-0 rounded-full transition-colors", statusDotClass)} />
        <Target size={13} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate text-meta font-medium text-fg">{goal.objective}</span>
        {microTag && (
          <span className={cn("inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-1.5 py-0.5 text-micro font-medium leading-none", microTag.className)}>
            {microTag.label}
          </span>
        )}
      </button>
      <div className="flex shrink-0 items-center gap-0.5">
        <button type="button" data-testid="composer-goal-edit-btn" aria-label="修改会话目标" title="修改会话目标" disabled={disabled} onClick={onEdit} className={COMPACT_ICON_BTN_CLASS}>
          <Pencil size={13} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <button type="button" data-testid="composer-goal-delete-btn" aria-label="移除会话目标" title="移除会话目标" disabled={disabled} onClick={onDelete} className={cn(COMPACT_ICON_BTN_CLASS, "hover:bg-danger-soft hover:text-danger")}>
          <X size={13} strokeWidth={1.85} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function ExpandedGoalMetrics({
  goal,
  displayedTimeUsed,
  warning,
  developerMode,
}: {
  goal: GoalStateSnapshot;
  displayedTimeUsed: number;
  warning: boolean;
  developerMode: boolean;
}): JSX.Element {
  const hasBudget = goal.tokenBudget != null || goal.creditBudget != null;
  const budgetPct = hasBudget ? computeBudgetProgressPct(goal) : 0;
  const barTone = warning ? "bg-warning" : goal.status === "completed" ? "bg-success" : "bg-accent";
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted tabular-nums">
        <span>累计运行：{elapsed(displayedTimeUsed)}</span>
        {developerMode ? (
          <span>
            Token：{groupDigits(String(goal.tokensUsed))}
            {goal.tokenBudget == null ? "" : ` / ${groupDigits(String(goal.tokenBudget))}`}
          </span>
        ) : goal.tokenBudget != null ? (
          <span>
            容量消耗：{Math.min(100, Math.round(ratioPct(String(goal.tokensUsed), String(goal.tokenBudget))))}%
          </span>
        ) : null}
        <span>
          积分：{groupDigits(goal.creditsUsed)}
          {goal.creditBudget == null ? "" : ` / ${groupDigits(goal.creditBudget)}`}
        </span>
      </div>
      {hasBudget && (
        <div
          role="progressbar"
          aria-label="目标预算使用进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(budgetPct)}
          className="h-1 w-full overflow-hidden rounded-full bg-border"
        >
          <div className={cn("h-full rounded-full transition-[width] duration-300", barTone)} style={{ width: `${budgetPct}%` }} />
        </div>
      )}
      {warning && (
        <p className="oc-callout oc-callout-warning rounded-lg px-2.5 py-1.5 text-caption text-warning">
          预算已接近或达到；这是软提醒，不会停止或阻断执行。
        </p>
      )}
    </div>
  );
}

function ExpandedGoalActions({
  status,
  disabled,
  onEdit,
  onOpenBudget,
  onDelete,
  onTriggerAction,
}: {
  status: GoalStateSnapshot["status"];
  disabled: boolean;
  onEdit: () => void;
  onOpenBudget: () => void;
  onDelete: () => void;
  onTriggerAction: (action: "pause" | "resume" | "complete", fallback: string) => void;
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
      <Button size="sm" variant="secondary" disabled={disabled} onClick={onEdit} className={EXPANDED_ACTION_BTN_CLASS}>
        <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />修改
      </Button>
      {status === "active" && (
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => onTriggerAction("pause", "暂停会话目标失败")} className={EXPANDED_ACTION_BTN_CLASS}>
          <Pause size={12} strokeWidth={1.75} aria-hidden="true" />暂停
        </Button>
      )}
      {(status === "paused" || status === "blocked") && (
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => onTriggerAction("resume", "继续会话目标失败")} className={EXPANDED_ACTION_BTN_CLASS}>
          <Play size={12} strokeWidth={1.75} aria-hidden="true" />继续
        </Button>
      )}
      {status !== "completed" && status !== "cleared" && (
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => onTriggerAction("complete", "标记目标完成失败")} className={EXPANDED_ACTION_BTN_CLASS}>
          <Check size={12} strokeWidth={1.75} aria-hidden="true" />标记完成
        </Button>
      )}
      <Button size="sm" variant="secondary" disabled={disabled} onClick={onOpenBudget} className={EXPANDED_ACTION_BTN_CLASS}>
        <SlidersHorizontal size={12} strokeWidth={1.75} aria-hidden="true" />预算
      </Button>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={onDelete} className={cn(EXPANDED_ACTION_BTN_CLASS, "ml-auto text-danger hover:bg-danger-soft hover:text-danger")}>
        <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />删除
      </Button>
    </div>
  );
}

function ExpandedGoalView({
  goal,
  statusDotClass,
  warning,
  displayedTimeUsed,
  disabled,
  developerMode,
  error,
  onCollapse,
  onEdit,
  onOpenBudget,
  onDelete,
  onTriggerAction,
}: {
  goal: GoalStateSnapshot;
  statusDotClass: string;
  warning: boolean;
  displayedTimeUsed: number;
  disabled: boolean;
  developerMode: boolean;
  error: string;
  onCollapse: () => void;
  onEdit: () => void;
  onOpenBudget: () => void;
  onDelete: () => void;
  onTriggerAction: (action: "pause" | "resume" | "complete", fallback: string) => void;
}): JSX.Element {
  const badgeTone =
    warning || goal.status === "blocked" ? "warning" : goal.status === "completed" ? "success" : "accent";
  return (
    <div className="flex flex-col gap-2.5 px-3.5 py-2.5 sm:px-4">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span data-testid="composer-goal-status-dot" aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", statusDotClass)} />
          <Target size={13} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-muted" />
          <span className="text-meta font-semibold text-fg">会话目标</span>
          <Badge size="sm" tone={badgeTone}>{STATUS_LABEL[goal.status]}</Badge>
        </div>
        <button type="button" data-testid="composer-goal-collapse-btn" aria-label="收起会话目标详情" aria-expanded={true} title="收起会话目标详情" onClick={onCollapse} className={COMPACT_ICON_BTN_CLASS}>
          <ChevronUp size={14} strokeWidth={1.85} aria-hidden="true" />
        </button>
      </div>
      <div data-testid="composer-goal-full-text" className="rounded-xl border border-border/70 bg-surface px-3 py-2 text-body leading-relaxed text-fg whitespace-pre-wrap break-words">
        {goal.objective}
      </div>
      <ExpandedGoalMetrics goal={goal} displayedTimeUsed={displayedTimeUsed} warning={warning} developerMode={developerMode} />
      <ExpandedGoalActions status={goal.status} disabled={disabled} onEdit={onEdit} onOpenBudget={onOpenBudget} onDelete={onDelete} onTriggerAction={onTriggerAction} />
      {error && <Alert tone="danger" density="compact" className="text-caption">{error}</Alert>}
    </div>
  );
}

function EditGoalBudgetSection({
  fieldId,
  edit,
  disabled,
  developerMode,
  hasExistingTokenBudget,
}: {
  fieldId: string;
  edit: GoalEditState;
  disabled: boolean;
  developerMode: boolean;
  hasExistingTokenBudget: boolean;
}): JSX.Element {
  const showTokenBudgetField = developerMode || hasExistingTokenBudget;
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        data-testid="composer-goal-budget-toggle"
        aria-expanded={edit.budgetExpanded}
        onClick={edit.toggleBudget}
        className="inline-flex w-fit items-center gap-1 rounded-md py-0.5 text-caption font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {edit.budgetExpanded ? <ChevronUp size={13} strokeWidth={1.75} aria-hidden="true" /> : <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />}
        <span>预算上限（可选）</span>
      </button>
      {edit.budgetExpanded && (
        <div className={cn("grid gap-2", showTokenBudgetField ? "grid-cols-2" : "grid-cols-1")}>
          {showTokenBudgetField && (
            <label htmlFor={`${fieldId}-token`} className="text-caption font-medium text-muted">
              {developerMode ? "Token 预算" : "对话容量上限（高级）"}
              <Input id={`${fieldId}-token`} inputSize="sm" inputMode="numeric" placeholder="可选" value={edit.tokenBudget} disabled={disabled} onChange={(e) => edit.setTokenBudget(e.target.value)} className="mt-1" />
            </label>
          )}
          <label htmlFor={`${fieldId}-credit`} className="text-caption font-medium text-muted">
            积分预算
            <Input id={`${fieldId}-credit`} inputSize="sm" inputMode="numeric" placeholder="可选" value={edit.creditBudget} disabled={disabled} onChange={(e) => edit.setCreditBudget(e.target.value)} className="mt-1" />
          </label>
        </div>
      )}
    </div>
  );
}

function EditGoalView({
  fieldId,
  statusDotClass,
  edit,
  busy,
  disabled,
  developerMode,
  hasExistingTokenBudget,
  error,
  onReload,
  onCancel,
  onSave,
  onKeyDown,
}: {
  fieldId: string;
  statusDotClass: string;
  edit: GoalEditState;
  busy: boolean;
  disabled: boolean;
  developerMode: boolean;
  hasExistingTokenBudget: boolean;
  error: string;
  onReload: () => void;
  onCancel: () => void;
  onSave: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}): JSX.Element {
  return (
    <div onKeyDown={onKeyDown} className="flex flex-col gap-2 px-3.5 py-2.5 sm:px-4">
      <div className="flex min-w-0 items-center gap-2">
        <span data-testid="composer-goal-status-dot" aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", statusDotClass)} />
        <Target size={13} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-muted" />
        <span className="text-meta font-semibold text-fg">编辑会话目标</span>
      </div>
      {edit.staleFromServer && (
        <output data-testid="goal-stale-hint" className="oc-callout oc-callout-warning flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-caption text-warning">
          <span>目标已在别处更新。保存会覆盖服务端版本；也可以放弃本地修改重新载入。</span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={onReload} className="h-7 px-2.5 text-caption">重新载入</Button>
        </output>
      )}
      <Textarea
        ref={edit.textareaRef}
        id={`${fieldId}-objective`}
        data-testid="composer-goal-edit-input"
        aria-label="会话目标内容"
        placeholder="描述这次会话要持续推进的目标…"
        value={edit.objective}
        onChange={(e) => edit.setObjective(e.target.value)}
        rows={2}
        maxLength={8000}
        disabled={disabled || busy}
        className="min-h-14 max-h-40 w-full overflow-y-auto px-3 py-2"
      />
      <EditGoalBudgetSection
        fieldId={fieldId}
        edit={edit}
        disabled={disabled || busy}
        developerMode={developerMode}
        hasExistingTokenBudget={hasExistingTokenBudget}
      />
      {error && <Alert tone="danger" density="compact" className="text-caption">{error}</Alert>}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <span className="text-caption text-faint">仅更新目标，不重复发消息</span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel} className="h-7 px-2.5 text-caption">取消</Button>
          <Button size="sm" variant="primary" data-testid="composer-goal-save-btn" loading={busy} disabled={busy || disabled} onClick={onSave} className="h-7 px-3 text-caption">保存</Button>
        </div>
      </div>
    </div>
  );
}

function ConfirmDeleteGoalView({
  cancelBtnRef,
  busy,
  disabled,
  error,
  onCancel,
  onConfirm,
  onKeyDown,
}: {
  cancelBtnRef: RefObject<HTMLButtonElement | null>;
  busy: boolean;
  disabled: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}): JSX.Element {
  return (
    <div data-testid="composer-goal-delete-confirm" onKeyDown={onKeyDown} className="flex flex-col gap-1.5 px-3.5 py-1.5 sm:px-4">
      <div className="flex min-h-7 min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Trash2 size={13} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-danger" />
          <span className="text-meta font-medium text-fg">移除此会话目标？</span>
          <span className="hidden text-caption text-muted sm:inline">对话记录不受影响</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button ref={cancelBtnRef} size="sm" variant="ghost" data-testid="composer-goal-delete-cancel-btn" disabled={busy} onClick={onCancel} className="h-7 px-2.5 text-caption">取消</Button>
          <Button size="sm" variant="danger" data-testid="composer-goal-delete-confirm-btn" loading={busy} disabled={busy || disabled} onClick={onConfirm} className="h-7 px-2.5 text-caption">确认移除</Button>
        </div>
      </div>
      {error && <Alert tone="danger" density="compact" className="text-caption">{error}</Alert>}
    </div>
  );
}

function useGoalCardRunner(disabled: boolean, selfActionRef: MutableRefObject<boolean>, mode: ComposerGoalCardMode) {
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState("");

  // biome-ignore lint/correctness/useExhaustiveDependencies: mode 变更时重置错误提示
  useEffect(() => { setError(""); }, [mode]);

  const run = async (fn: () => Promise<unknown>, fallbackError = "操作失败") => {
    if (disabled || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    selfActionRef.current = true;
    try { await fn(); } catch (err) { selfActionRef.current = false; setError(apiErrorMessage(err, fallbackError)); }
    finally { busyRef.current = false; setBusy(false); }
  };

  return { busy, busyRef, error, clearError: () => setError(""), run };
}

export function ComposerGoalCard({
  goal,
  mode,
  onModeChange,
  editFocusNonce,
  disabled = false,
  onSet,
  onAction,
  className,
}: ComposerGoalCardProps): JSX.Element {
  const fieldId = useId();
  const [developerMode] = useDeveloperMode();
  const deleteCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const selfActionRef = useRef(false);
  const openBudgetOnEnterRef = useRef(false);
  const deleteReturnModeRef = useRef<"collapsed" | "expanded">("collapsed");

  if (mode === "collapsed" || mode === "expanded") deleteReturnModeRef.current = mode;

  const { busy, busyRef, error, clearError, run } = useGoalCardRunner(disabled, selfActionRef, mode);
  const editState = useGoalEditState(goal, mode, editFocusNonce, openBudgetOnEnterRef, selfActionRef, clearError);
  const displayedTimeUsed = useGoalRuntimeClock(goal, mode);
  useDeleteConfirmEsc(mode, deleteCancelBtnRef, busyRef, deleteReturnModeRef, onModeChange);

  const warning = useMemo(() => goalNearBudget(goal), [goal]);
  const statusDotClass = useMemo(() => resolveStatusDotClass(goal, warning), [goal, warning]);
  const collapsedMicroTag = useMemo(() => resolveCollapsedMicroTag(goal, warning), [goal, warning]);

  const submitEdit = () =>
    run(async () => {
      const input = validateGoalFormInput(
        editState.objective,
        editState.tokenBudget,
        editState.creditBudget,
        goal.stateRevision,
        developerMode,
      );
      await onSet(input);
      editState.markClean();
      onModeChange("collapsed");
    }, "保存会话目标失败");

  const enterEdit = (openBudget = false) => {
    if (disabled || busy) return;
    openBudgetOnEnterRef.current = openBudget;
    onModeChange("edit");
  };

  const enterDeleteConfirm = (returnMode: "collapsed" | "expanded") => {
    if (disabled || busy) return;
    deleteReturnModeRef.current = returnMode;
    onModeChange("confirm-delete");
  };

  const handleEditKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busyRef.current) onModeChange("collapsed");
    } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void submitEdit();
    }
  };

  const handleDeleteKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (!busyRef.current) onModeChange(deleteReturnModeRef.current);
  };

  return (
    <div data-testid="composer-goal-card" data-goal-mode={mode} data-goal-status={goal.status} className={cn("min-w-0 text-meta text-fg", className)}>
      {mode === "collapsed" && (
        <CollapsedGoalView goal={goal} statusDotClass={statusDotClass} microTag={collapsedMicroTag} disabled={disabled || busy} onExpand={() => onModeChange("expanded")} onEdit={() => enterEdit(false)} onDelete={() => enterDeleteConfirm("collapsed")} />
      )}
      {mode === "expanded" && (
        <ExpandedGoalView goal={goal} statusDotClass={statusDotClass} warning={warning} displayedTimeUsed={displayedTimeUsed} disabled={disabled || busy} developerMode={developerMode} error={error} onCollapse={() => onModeChange("collapsed")} onEdit={() => enterEdit(false)} onOpenBudget={() => enterEdit(true)} onDelete={() => enterDeleteConfirm("expanded")} onTriggerAction={(action, fallback) => void run(() => onAction(action), fallback)} />
      )}
      {mode === "edit" && (
        <EditGoalView fieldId={fieldId} statusDotClass={statusDotClass} edit={editState} busy={busy} disabled={disabled} developerMode={developerMode} hasExistingTokenBudget={goal.tokenBudget != null} error={error} onReload={() => editState.loadForm(goal)} onCancel={() => onModeChange("collapsed")} onSave={() => void submitEdit()} onKeyDown={handleEditKeyDown} />
      )}
      {mode === "confirm-delete" && (
        <ConfirmDeleteGoalView cancelBtnRef={deleteCancelBtnRef} busy={busy} disabled={disabled} error={error} onCancel={() => onModeChange(deleteReturnModeRef.current)} onConfirm={() => void run(() => onAction("clear"), "移除会话目标失败")} onKeyDown={handleDeleteKeyDown} />
      )}
    </div>
  );
}
