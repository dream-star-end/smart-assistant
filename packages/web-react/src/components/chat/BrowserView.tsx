/**
 * 详情面板「浏览器」页(OCV5-374,懒加载):这一轮里助手用浏览器做了什么。
 *
 * 上面是一扇浏览器窗口:地址、标题、选中那一步的截图(运行中自动跟最新一步);
 * 下面是操作记录,每步一行(动作、页面、缩略图),点一行换上面的截图,「详情」进步骤页看完整输入输出。
 * 数据全部来自 browserSteps.collectBrowserSteps;不新增请求,截图走现有的签名媒体通道。
 */
import { userFacingError } from "../../lib/userErrorView";
import { ArrowDownToLine, ChevronRight, Globe, ImageOff } from "lucide-react";
import { useEffect, useState } from "react";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { createRetryableLazy } from "../ui/retryableLazy";
import { ActionTrail, AddressBar, PlainSignedImg, ShotThumb } from "../../hooks/browser/BrowserStepCard";
import { type BrowserTurnStep, collectBrowserSteps, displayAddress } from "../../lib/chat/tool/browserSteps";
import type { ToolLike } from "../../lib/chat/tool/format";
import { Spinner } from "../ui";
import type { LiveBrowserHandoffRequest } from "../../lib/chat/inspectorState";
import { SignedImg } from "../../hooks/assets/media";
import { TurnBar } from "./OutputsView";
import type { WorkTurn } from "./workTurns";
import "../ui/liveBrowser.css";

const LiveBrowserStage = createRetryableLazy(() =>
  import("./LiveBrowserStage").then((m) => ({ default: m.LiveBrowserStage })),
);

function idOf(m: { id?: string }): string {
  return typeof m.id === "string" ? m.id : "";
}

/** 默认看哪一步:点进来指定的那步;否则最后一张有截图的步,没有截图就最后一步。 */
function defaultIndex(steps: readonly BrowserTurnStep[], focusId: string | null): number {
  if (focusId) {
    const i = steps.findIndex((s) => idOf(s.message) === focusId);
    if (i >= 0) return i;
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]?.step;
    if (s && (s.shots.length > 0 || s.requestedShots.length > 0)) return i;
  }
  return steps.length - 1;
}

/** 选中那一步时页面停在哪:这一步自己没有地址就往前找最近一次。 */
function pageAt(steps: readonly BrowserTurnStep[], index: number): { url: string; title: string } {
  for (let i = index; i >= 0; i--) {
    const s = steps[i]?.step;
    if (s?.url) return { url: s.url, title: s.title };
  }
  return { url: "", title: "" };
}

function Window({ item, steps, index }: { item: BrowserTurnStep; steps: readonly BrowserTurnStep[]; index: number }) {
  const { step } = item;
  const shots = step.shots.length > 0 ? step.shots : step.requestedShots;
  const [picked, setPicked] = useState(shots.length - 1);
  const shot = shots[Math.max(0, Math.min(picked, shots.length - 1))] ?? null;
  const page = pageAt(steps, index);
  const title = step.title || page.title;
  return (
    <div className="oc-surface-card mx-4 overflow-hidden rounded-lg" data-testid="browser-window">
      <div className="lb-window-chrome flex items-center gap-2">
        <span aria-hidden className="lb-chrome-dots inline-flex items-center shrink-0">
          <span />
          <span />
          <span />
        </span>
        {page.url ? (
          <AddressBar url={page.url} className="flex-1" />
        ) : (
          <span className="oc-surface-recessed flex-1 truncate rounded-full px-3 py-1.5 text-caption text-faint">
            还没有打开网页
          </span>
        )}
      </div>
      {title && (
        <p
          className="truncate border-b border-border/60 bg-surface px-4 py-2 text-meta font-medium text-fg"
          title={title}
          data-testid="browser-window-title"
        >
          {title}
        </p>
      )}
      {shot ? (
        <div className="lb-window-stage-well" data-testid="browser-window-shot">
          <div className="overflow-hidden rounded-xs border border-border/70 bg-surface shadow-soft">
            <SignedImg src={shot} alt={title ? `${title} 截图` : "页面截图"} className="block max-h-[62vh] w-auto max-w-full object-contain" />
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-2.5 bg-bg/40 px-6 py-10 text-center text-meta text-muted" data-testid="browser-window-noshot">
          <span
            aria-hidden
            className={cn(
              "oc-icon-badge size-10 rounded-md",
              step.error ? "oc-icon-badge-danger" : step.running ? "oc-icon-badge-accent" : undefined,
            )}
          >
            {step.running ? <Spinner size={16} /> : <ImageOff size={17} />}
          </span>
          <span>{step.running ? "正在操作浏览器…" : step.error ? "这一步没有成功，没有截图。" : "这一步没有截图。"}</span>
        </div>
      )}
      {shots.length > 1 && (
        <div className="border-t border-border/70 bg-bg/60 px-3 py-2">
          <fieldset className="m-0 flex min-w-0 gap-1.5 overflow-x-auto border-0 p-0">
            <legend className="sr-only">这一步的截图</legend>
            {shots.map((s, i) => (
              <ShotThumb key={s} src={s} n={i + 1} active={s === shot} onPick={() => setPicked(i)} />
            ))}
          </fieldset>
        </div>
      )}
      <div className="border-t border-border/70 bg-surface px-4 py-2.5">
        <ActionTrail step={step} />
        {step.error && <p className="mt-1.5 break-words text-meta text-danger">{userFacingError(step.error, "浏览器未能完成这一步。").slice(0, 240)}</p>}
      </div>
    </div>
  );
}

function LogRow({
  item,
  n,
  active,
  onPick,
  onOpenStep,
}: {
  item: BrowserTurnStep;
  n: number;
  active: boolean;
  onPick: () => void;
  onOpenStep: () => void;
}) {
  const { step } = item;
  const thumb = step.shots.at(-1) ?? step.requestedShots.at(-1) ?? null;
  const where = step.url ? displayAddress(step.url) : null;
  const badgeState = step.error ? "error" : active ? "active" : "idle";
  return (
    <li
      className={cn(
        "group relative flex items-center gap-3 rounded-md border px-2.5 py-2 transition-all",
        active
          ? "oc-surface-card border-accent/35 bg-accent-soft/40"
          : "border-transparent hover:border-border/70 hover:bg-hover/70",
      )}
      data-testid="browser-log-row"
      aria-current={active || undefined}
    >
      <button
        type="button"
        onClick={onPick}
        className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring"
      >
        <span aria-hidden className="lb-step-badge inline-flex items-center justify-center shrink-0 rounded-full tabular-nums" data-state={badgeState}>
          {n}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-meta font-medium text-fg">
            {step.actions.map((a) => a.label).join(" → ") || "浏览器操作"}
          </span>
          {where && (
            <span className="block truncate font-mono text-caption text-faint">
              {where.host}
              {where.path}
            </span>
          )}
        </span>
        {thumb && (
          <span className="h-9 w-14 shrink-0 overflow-hidden rounded-xs border border-border/80 bg-surface shadow-soft">
            <PlainSignedImg src={thumb} className="h-full w-full object-cover object-top" />
          </span>
        )}
      </button>
      <button
        type="button"
        onClick={onOpenStep}
        aria-label={`第 ${n} 步的详情`}
        title="查看这一步的完整输入输出"
        className="oc-btn-tactile relative z-10 shrink-0 rounded-xs p-1 text-faint opacity-0 outline-none transition-opacity hover:bg-hover hover:text-fg focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 [@media(hover:none)]:opacity-100"
      >
        <ChevronRight size={14} aria-hidden />
      </button>
    </li>
  );
}

function TurnBrowser({
  turn,
  focusId,
  latestTurnWithSteps,
  onSelectTurn,
  onOpenStep,
}: {
  turn: WorkTurn;
  focusId: string | null;
  latestTurnWithSteps: number;
  onSelectTurn: (index: number) => void;
  onOpenStep: (message: ToolLike) => void;
}) {
  const steps = collectBrowserSteps(turn.steps);
  // null = 跟默认(运行中就是跟着最新一步走);点过某一行后停在那一行。
  const [pickedId, setPickedId] = useState<string | null>(focusId);
  const pickedIndex = pickedId ? steps.findIndex((s) => idOf(s.message) === pickedId) : -1;
  const current = pickedIndex >= 0 ? pickedIndex : defaultIndex(steps, null);
  const item = steps[current];
  const latestIdx = defaultIndex(steps, null);
  const viewingHistory = steps.length > 1 && pickedIndex >= 0 && current !== latestIdx;

  return (
    <>
      {item ? (
        <>
          {viewingHistory && (
            <div
              className="oc-callout oc-callout-warning mx-4 mb-3 flex items-center justify-between gap-2 rounded-md px-3 py-1.5 text-caption text-muted"
              data-testid="browser-status-banner"
            >
              <span className="min-w-0 truncate">
                正在查看历史步骤（第 {current + 1} / {steps.length} 步）
              </span>
              <button
                type="button"
                onClick={() => setPickedId(null)}
                data-testid="browser-back-latest"
                className="oc-btn-tactile oc-btn-secondary-craft inline-flex min-h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-caption font-medium text-accent outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <ArrowDownToLine size={12} aria-hidden />
                回到最新
              </button>
            </div>
          )}
          {/* key:换一步时缩略图选择从头来。 */}
          <Window key={idOf(item.message) || current} item={item} steps={steps} index={current} />
          <section className="px-4 pt-5 pb-6" data-testid="browser-log">
            <h3 className="mb-2.5 flex items-center gap-2 text-caption font-semibold uppercase tracking-wide text-muted">
              <span aria-hidden className="oc-icon-badge size-5 rounded-xs">
                <Globe size={11} />
              </span>
              操作记录
              <span className="lb-seg-count inline-flex items-center justify-center rounded-full tabular-nums">{steps.length}</span>
            </h3>
            <ol className="-mx-2 space-y-1">
              {steps.map((s, i) => (
                <LogRow
                  key={idOf(s.message) || i}
                  item={s}
                  n={i + 1}
                  active={i === current}
                  onPick={() => setPickedId(idOf(s.message) || null)}
                  onOpenStep={() => onOpenStep(s.message)}
                />
              ))}
            </ol>
          </section>
        </>
      ) : (
        <div className="oc-surface-card mx-4 my-4 flex flex-col items-center gap-2.5 rounded-lg px-8 py-12 text-center" data-testid="browser-empty">
          <span aria-hidden className="oc-icon-badge size-10 rounded-md">
            <Globe size={18} />
          </span>
          <p className="text-meta text-muted">这一轮没有用到浏览器。</p>
          {latestTurnWithSteps >= 0 && (
            <button
              type="button"
              onClick={() => onSelectTurn(latestTurnWithSteps)}
              data-testid="browser-jump-latest-steps"
              className="oc-btn-tactile oc-btn-secondary-craft mt-1 inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3 text-caption font-medium text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              查看第 {latestTurnWithSteps + 1} 轮的浏览器记录
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function BrowserView({
  turns,
  index,
  running,
  liveRunning,
  paneHidden,
  suggestedUrl,
  focusId,
  onSelectTurn,
  onOpenStep,
  liveBrowserAgentId,
  liveBrowserAuth,
  liveHandoff,
  onHandoffSettled,
  onAnnotateToComposer,
}: {
  turns: readonly WorkTurn[];
  index: number;
  running: boolean;
  /** 当前是否有正在执行中的浏览器工具步，用于实时浏览器接管仲裁。 */
  liveRunning?: boolean;
  paneHidden?: boolean;
  suggestedUrl?: string;
  /** 从卡片点进来时要看的那一步(消息 id)。 */
  focusId: string | null;
  onSelectTurn: (index: number) => void;
  onOpenStep: (message: ToolLike) => void;
  /** 可选：启用云端实时浏览器视口与人工接管（OCV5-813）。 */
  liveBrowserAgentId?: string;
  liveBrowserAuth?: AuthSession | null;
  /** 可选：来自对话区 `browser_handoff` 卡片的一键接管/放大意图。 */
  liveHandoff?: (LiveBrowserHandoffRequest & { nonce: number }) | null;
  /** Handoff 被消费后通知上层记录已处理 nonce，防止切换模式重挂时重复触发。 */
  onHandoffSettled?: (nonce: number) => void;
  onAnnotateToComposer?: (draft: string) => void;
}) {
  const turn = turns[index];
  const turnStepCounts = turns.map((t) => collectBrowserSteps(t.steps).length);
  const stepCount = turnStepCounts[index] ?? 0;
  const totalSessionSteps = turnStepCounts.reduce((acc, n) => acc + n, 0);
  const hasAnySteps = totalSessionSteps > 0;
  let latestTurnWithSteps = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if ((turnStepCounts[i] ?? 0) > 0) {
      latestTurnWithSteps = i;
      break;
    }
  }
  const hasDeferredEarlierTurn = turns.some(
    (t, i) => i !== index && t.steps.some((m) => m._payloadDeferred === true),
  );
  const canBrowseTurns = hasAnySteps || hasDeferredEarlierTurn;
  const liveEnabled = Boolean(liveBrowserAgentId && liveBrowserAuth);
  const [mode, setMode] = useState<"live" | "steps">(() =>
    liveEnabled && (Boolean(liveHandoff) || !focusId || stepCount === 0) ? "live" : "steps",
  );
  const [liveActive, setLiveActive] = useState(false);

  // 从具体浏览器步骤卡片点进来时自动切到「步骤记录」定位那一步。
  useEffect(() => {
    if (focusId && stepCount > 0) setMode("steps");
  }, [focusId, stepCount]);

  // 从 `browser_handoff` 卡片一键接管时，强制切回「实时视口」。
  useEffect(() => {
    if (liveEnabled && liveHandoff?.nonce != null) setMode("live");
  }, [liveEnabled, liveHandoff?.nonce]);

  // B-P1-2: 只要会话任意历史轮次存在浏览器步骤（或待水合的历史大记录），不再因当前轮 0 步而强制锁死 live 模式。
  const effectiveMode: "live" | "steps" = !liveEnabled ? "steps" : !canBrowseTurns ? "live" : mode;
  // 隐藏保活：一旦挂载过「实时视口」，切到「步骤记录」时仅隐藏而不卸载，避免 WS 断连丢失接管状态。
  const [liveMounted, setLiveMounted] = useState(() => liveEnabled && effectiveMode === "live");
  useEffect(() => {
    if (liveEnabled && effectiveMode === "live") setLiveMounted(true);
  }, [liveEnabled, effectiveMode]);

  if (!turn && !liveEnabled) return null;

  // B-P1-2: 最新轮无浏览器步骤但历史轮有记录（或多轮对话）时，保留翻轮条以便随时翻回前几轮截图与轨迹。
  const showTurnBar = Boolean(
    turn && (effectiveMode === "steps" || (turns.length > 1 && canBrowseTurns)),
  );
  const handleSelectTurn = (targetIndex: number) => {
    onSelectTurn(targetIndex);
    if (effectiveMode === "live") {
      setMode("steps");
    }
  };
  const handleSwitchToSteps = () => {
    setMode("steps");
    if (stepCount === 0 && latestTurnWithSteps >= 0 && latestTurnWithSteps !== index) {
      onSelectTurn(latestTurnWithSteps);
    }
  };
  const badgeStepCount = stepCount > 0 ? stepCount : totalSessionSteps;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="browser-view">
      {liveEnabled && canBrowseTurns && (
        <div className="lb-mode-bar flex items-center justify-between gap-2" data-testid="browser-mode-switcher">
          <div className="lb-segmented inline-flex items-center oc-surface-recessed" role="tablist" aria-label="浏览器视图模式">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "live"}
              data-active={effectiveMode === "live" ? "true" : "false"}
              className="lb-seg-btn inline-flex items-center gap-1.5 whitespace-nowrap oc-btn-tactile"
              data-testid="browser-mode-live"
              onClick={() => setMode("live")}
            >
              {liveActive && <span className="lb-live-dot rounded-full shrink-0" aria-hidden />}
              实时视口
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "steps"}
              data-active={effectiveMode === "steps" ? "true" : "false"}
              className="lb-seg-btn inline-flex items-center gap-1.5 whitespace-nowrap oc-btn-tactile"
              data-testid="browser-mode-steps"
              title={
                stepCount === 0 && totalSessionSteps > 0
                  ? `历史轮次共 ${totalSessionSteps} 步浏览器记录`
                  : undefined
              }
              onClick={handleSwitchToSteps}
            >
              步骤记录
              {badgeStepCount > 0 && <span className="lb-seg-count inline-flex items-center justify-center rounded-full tabular-nums">{badgeStepCount}</span>}
            </button>
          </div>
        </div>
      )}

      {showTurnBar && turn && (
        <TurnBar
          turn={turn}
          index={index}
          total={turns.length}
          running={running}
          fileCount={0}
          condensed={effectiveMode === "live"}
          onPrev={() => handleSelectTurn(index - 1)}
          onNext={() => handleSelectTurn(index + 1)}
        />
      )}

      {liveMounted && liveBrowserAgentId && liveBrowserAuth && (
        <div
          className={effectiveMode === "live" ? undefined : "hidden"}
          aria-hidden={effectiveMode !== "live" || undefined}
          data-testid="browser-live-keepalive"
        >
          <LazyBoundary
            fallback={
              <div className="lb-root">
                <div className="oc-surface-card flex items-center justify-center gap-2.5 rounded-lg px-4 py-8 text-meta text-muted">
                  <span aria-hidden className="oc-icon-badge oc-icon-badge-accent size-8 rounded-md">
                    <Spinner size={14} />
                  </span>
                  正在加载实时浏览器…
                </div>
              </div>
            }
          >
            <LiveBrowserStage
              agentId={liveBrowserAgentId}
              auth={liveBrowserAuth}
              running={liveRunning ?? running}
              suggestedUrl={suggestedUrl}
              hidden={Boolean(paneHidden) || effectiveMode !== "live"}
              handoffRequest={liveHandoff}
              onHandoffSettled={onHandoffSettled}
              onHandBackToComposer={onAnnotateToComposer}
              onActiveStateChange={setLiveActive}
            />
          </LazyBoundary>
        </div>
      )}

      {effectiveMode === "steps" && turn ? (
        /* key:换轮 / 换入口时选中重置。 */
        <TurnBrowser
          key={`${turn.key}:${focusId ?? ""}`}
          turn={turn}
          focusId={focusId}
          latestTurnWithSteps={latestTurnWithSteps}
          onSelectTurn={onSelectTurn}
          onOpenStep={onOpenStep}
        />
      ) : null}
    </div>
  );
}
