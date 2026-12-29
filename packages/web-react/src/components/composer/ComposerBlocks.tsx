import type { MessageReplyQuote, RoundtableHandoffPayload } from "@openclaude/protocol/browser";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import { Check, Upload, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { VoiceState } from "../../hooks/useVoiceInput";
import { BRAND } from "../../lib/brand";
import type { GoalSetInput } from "../../lib/goalPresentation";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";
import { LazyBoundary } from "../ChunkErrorBoundary";
import {
  formatPluginKindLabel,
  type ComposerActivePluginSummary,
  type ComposerLibraryFileRef,
  type ComposerRecentSession,
  type ComposerSkillRef,
} from "../ComposerPlusMenu";
import type { ComposerTrayItem } from "../chat/composerTray";
import { IconButton } from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import { SolarIcon, type SolarIconName } from "../ui/SolarIcons";
import { createRetryableLazy } from "../ui/retryableLazy";
import type { ComposerGoalCardMode } from "./ComposerGoalCard";
import type { ComposerAttachmentsState } from "./useComposerAttachments";
import type { ComposerSlashMenuState } from "./useComposerSlashAndPrefill";

export function renderSlashMenu(
  slash: ComposerSlashMenuState,
  selectedSkillNames: ReadonlySet<string>,
) {
  const [menuId, matches, , activeIndex, setIndex, , applyItem, skillsLoading] = slash;
  return (
    <div
      id={menuId}
      role="listbox"
      tabIndex={-1}
      aria-label="快捷指令与技能"
      data-testid="composer-slash-menu"
      className="oc-surface-popover absolute inset-x-0 bottom-full z-[var(--z-popover-inline)] mb-2 max-h-72 overflow-y-auto rounded-2xl p-1.5 animate-in"
    >
      {matches.map((item, idx) => {
        const active = idx === activeIndex;
        const isSkill = item.kind === "skill";
        return (
          <button
            key={isSkill ? `skill:${item.slug}` : `cmd:${item.cmd}`}
            id={`${menuId}-opt-${idx}`}
            type="button"
            role="option"
            aria-selected={active}
            data-slash-cmd={item.cmd}
            data-slash-skill={isSkill ? item.slug : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setIndex(idx)}
            onClick={() => applyItem(item)}
            className={cn(
              "flex min-h-9 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-meta transition-colors [@media(hover:none)]:min-h-11",
              active ? "bg-hover text-fg" : "text-muted hover:bg-hover/70 hover:text-fg",
            )}
          >
            {isSkill ? (
              <>
                <span
                  aria-hidden
                  className={cn("oc-icon-badge size-6 shrink-0 rounded-md", active && "oc-icon-badge-accent")}
                >
                  <SolarIcon name="skills" size={14} tone={active ? "inherit" : "semantic"} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-1.5">
                    <span className="truncate font-semibold text-fg">{item.title}</span>
                    <span className="shrink-0 font-mono text-caption text-accent">{item.cmd}</span>
                  </span>
                  {item.summary && (
                    <span className="mt-0.5 block truncate text-caption text-muted">{item.summary}</span>
                  )}
                </span>
                {selectedSkillNames.has(item.slug) && (
                  <Check size={13} strokeWidth={2} aria-hidden className="shrink-0 text-accent" />
                )}
              </>
            ) : (
              <>
                <span
                  aria-hidden
                  className={cn(
                    "oc-icon-badge size-6 shrink-0 rounded-md font-mono text-caption font-semibold",
                    active && "oc-icon-badge-accent",
                  )}
                >
                  /
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-1.5">
                    <span className="truncate font-semibold text-fg">{item.title}</span>
                    <span className="shrink-0 font-mono text-caption text-faint">{item.label}</span>
                  </span>
                  <span className="mt-0.5 block truncate text-caption text-muted">{item.desc}</span>
                </span>
              </>
            )}
            {active && (
              <kbd aria-hidden className="oc-kbd hidden shrink-0 sm:inline-flex">
                ↵
              </kbd>
            )}
          </button>
        );
      })}
      {skillsLoading && (
        <output
          data-testid="composer-slash-skills-loading"
          className="flex items-center gap-2 px-3 py-2 text-caption text-faint"
        >
          正在加载技能…
        </output>
      )}
    </div>
  );
}

export type ComposerActiveExpert = {
  slug: string;
  name: string;
  avatarUrl?: string | null;
  avatarEmoji?: string | null;
  isTeam?: boolean;
};

/** 时间假进度的预期时长;超过后不再假装「快好了」,切成不确定态(C-09)。 */
export const ENV_PREP_EXPECTED_MS = 20_000;

type TrayBarModule = typeof import("../chat/ComposerTrayBar");

const LazyComposerTrayBar = createRetryableLazy(() =>
  import("../chat/ComposerTrayBar").then((module) => ({ default: module.ComposerTrayBar })),
);

export function preloadComposerTrayBar(): Promise<{
  default: TrayBarModule["ComposerTrayBar"];
}> {
  return LazyComposerTrayBar.preload();
}
const ComposerGoalCard = createRetryableLazy(() =>
  import("./ComposerGoalCard").then((module) => ({ default: module.ComposerGoalCard })),
);
const AttachChip = createRetryableLazy(() =>
  import("../ComposerAttachChip").then((module) => ({ default: module.AttachChip })),
);
const ComposerImageLightbox = createRetryableLazy(() => import("../ComposerImageLightbox"));
const ComposerVoiceController = createRetryableLazy(() => import("../ComposerVoiceController"));

export function EnvironmentPrepBar() {
  const [pct, setPct] = useState(8);
  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    const started = Date.now();
    const id = window.setInterval(() => {
      const elapsed = Date.now() - started;
      const next = Math.min(100, 8 + (elapsed / ENV_PREP_EXPECTED_MS) * 92);
      setPct(next);
      if (elapsed >= ENV_PREP_EXPECTED_MS) {
        setOverdue(true);
        window.clearInterval(id);
      }
    }, 200);
    return () => window.clearInterval(id);
  }, []);
  return (
    <output
      className="block px-4 pt-3"
      data-testid="composer-env-prep"
      data-overdue={overdue ? "true" : "false"}
      aria-live="polite"
    >
      <div className="mb-1.5 text-meta text-muted">
        {overdue ? "仍在准备环境，请稍候…" : "环境准备中，约 20 秒"}
      </div>
      <div className="oc-surface-recessed h-1.5 overflow-hidden rounded-full" aria-hidden>
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-200",
            overdue ? "oc-indeterminate-bar" : "oc-progress-fill bg-accent",
          )}
          style={{ width: overdue ? "100%" : `${pct}%` }}
        />
      </div>
    </output>
  );
}

export function renderReplyQuote(replyTo: MessageReplyQuote, onCancelReply?: () => void) {
  return (
    <div className="oc-surface-recessed mx-3 mt-3 flex items-start gap-2 rounded-xl px-3 py-2 text-left sm:mx-4">
      <div className="min-w-0 flex-1 border-l-2 border-accent pl-2.5">
        <div className="mb-0.5 text-caption font-semibold text-muted">
          正在引用 {replyTo.role === "assistant" ? BRAND.name : "你"}
        </div>
        <div className="line-clamp-2 whitespace-pre-wrap break-words text-meta leading-5 text-fg/80">
          {replyTo.text}
        </div>
      </div>
      <IconButton
        aria-label="取消引用"
        title="取消引用"
        size="sm"
        shape="round"
        className="oc-btn-tactile shrink-0 [@media(hover:none)]:size-11"
        onClick={onCancelReply}
      >
        <X size={14} strokeWidth={1.65} />
      </IconButton>
    </div>
  );
}

export function renderAttachList(
  att: ComposerAttachmentsState,
  annotate?: (img: { url: string; name: string }) => void,
  annotateUnavailableReason?: string,
) {
  const [items, , , , remove, uploadOne, , , , , , , setPreview] = att;
  return (
    <div className="flex flex-wrap gap-2 px-3 pt-2.5 sm:px-4 sm:pt-3">
      <LazyBoundary
        fallback={items.map((a) => (
          <div
            key={a.id}
            aria-busy="true"
            className="flex items-center gap-1.5 rounded-xl border border-border bg-bg px-2.5 py-1.5 text-meta"
          >
            <span className="max-w-[160px] truncate">{a.name}</span>
            <IconButton aria-label={`移除 ${a.name}`} size="sm" shape="round" onClick={() => remove(a.id)}>
              <X size={13} strokeWidth={1.65} />
            </IconButton>
          </div>
        ))}
      >
        {items.map((a) => (
          <AttachChip
            key={a.id}
            a={a}
            onRemove={() => remove(a.id)}
            onPreview={
              a.kind === "image" && a.previewUrl
                ? () => setPreview({ url: a.previewUrl as string, name: a.name })
                : undefined
            }
            onRetry={
              a.status === "error" && a.file ? () => void uploadOne(a.id, a.file as File, a.owner) : undefined
            }
            onAnnotate={
              a.kind === "image" && a.previewUrl && a.status === "done" && annotate
                ? () => annotate({ url: a.previewUrl as string, name: a.name })
                : undefined
            }
            annotateDisabledReason={
              a.kind === "image" && a.status === "done" ? annotateUnavailableReason : undefined
            }
          />
        ))}
      </LazyBoundary>
    </div>
  );
}

function renderContextChip(
  key: string, testId: string, icon: SolarIconName, iconInherit: boolean,
  chipClass: string, removeClass: string, removeLabel: string, onRemove: () => void,
  children: ReactNode,
) {
  return (
    <span
      key={key}
      data-testid={testId}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border py-0.5 pl-2.5 pr-1 text-caption font-medium",
        chipClass,
      )}
    >
      <SolarIcon name={icon} size={13} tone={iconInherit ? "inherit" : undefined} />
      {children}
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        className={cn(
          "relative inline-flex size-4 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-6 [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-2.5 [@media(hover:none)]:before:content-['']",
          removeClass,
        )}
      >
        <X size={11} strokeWidth={2} />
      </button>
    </span>
  );
}

export function renderContextChips(
  skills: readonly ComposerSkillRef[], plugins: readonly ComposerActivePluginSummary[],
  tasks: readonly ComposerRecentSession[], libraryFiles: readonly ComposerLibraryFileRef[],
  toggleSkill: (s: ComposerSkillRef) => void, togglePlugin: (p: ComposerActivePluginSummary) => void,
  toggleTask: (t: ComposerRecentSession) => void, toggleLibraryFile: (f: ComposerLibraryFileRef) => void,
  developerMode = false,
) {
  return (
    <div
      data-testid="composer-context-chips"
      className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5 sm:px-4 sm:pt-3"
    >
      {skills.map((skill) =>
        renderContextChip(
          `skill:${skill.name}`,
          `composer-skill-chip-${skill.name}`,
          "skills",
          true,
          "max-w-full border-accent/25 bg-accent-soft/70 text-accent",
          "hover:bg-accent/15",
          `移除技能 ${skill.name}`,
          () => toggleSkill(skill),
          <>
            <span className="truncate">
              {skill.displayName && skill.displayName !== skill.name ? skill.displayName : `/${skill.name}`}
            </span>
            {skill.displayName && skill.displayName !== skill.name && (
              <span className="shrink-0 font-mono text-micro opacity-75">/{skill.name}</span>
            )}
          </>,
        ),
      )}
      {plugins.map((plugin) =>
        renderContextChip(
          `plugin:${plugin.id}`,
          `composer-plugin-chip-${plugin.id}`,
          "plugins",
          true,
          "max-w-[240px] border-info/25 bg-info-soft/70 text-info",
          "hover:bg-info/15",
          `移除插件 ${plugin.name}`,
          () => togglePlugin(plugin),
          <>
            <span className="truncate">{plugin.name}</span>
            {developerMode && (
              <span className="shrink-0 text-micro opacity-75">{formatPluginKindLabel(plugin.kind)}</span>
            )}
          </>,
        ),
      )}
      {tasks.map((task) =>
        renderContextChip(
          `task:${task.id}`,
          `composer-task-chip-${task.id}`,
          "recent",
          false,
          "max-w-[220px] border-border bg-bg text-fg",
          "text-muted hover:bg-hover hover:text-fg",
          `移除引用会话 ${task.title || task.id}`,
          () => toggleTask(task),
          <span className="truncate">{task.title || "未命名会话"}</span>,
        ),
      )}
      {libraryFiles.map((file) =>
        renderContextChip(
          `lib:${file.id}`,
          `composer-library-chip-${file.id}`,
          "library",
          false,
          "max-w-[220px] border-border bg-bg text-fg",
          "text-muted hover:bg-hover hover:text-fg",
          `移除资料库文件 ${file.name}`,
          () => toggleLibraryFile(file),
          <span className="truncate">{file.name}</span>,
        ),
      )}
    </div>
  );
}

export function renderExpertGoalRow(
  activeExpert: ComposerActiveExpert | null | undefined, goalDraftActive: boolean,
  disabled: boolean | undefined, onClickExpertPill: (() => void) | undefined,
  onClearExpert: (() => void) | undefined, onDismissGoalDraft: () => void,
  roundtableHandoff?: RoundtableHandoffPayload | null, onDismissRoundtableHandoff?: () => void,
) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5" data-testid="composer-expert-pill-row">
      {activeExpert && (
        <span
          data-testid="composer-expert-pill"
          className="oc-composer-expert-pill inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-hover/80 py-0.5 pl-1 pr-2 text-body font-medium text-fg transition-colors hover:border-border-strong hover:bg-hover"
        >
          <button
            type="button"
            data-product-feature={PRODUCT_CAPABILITIES.agents.id}
            data-testid="composer-expert-pill-trigger"
            disabled={disabled}
            onClick={onClickExpertPill}
            aria-label={`当前专家：${activeExpert.name}，点击前往专家页切换`}
            title={`当前专家：${activeExpert.name}（点击前往专家页切换）`}
            className="inline-flex min-w-0 items-center gap-1.5 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
          >
            <ExpertAvatar
              slug={activeExpert.slug}
              name={activeExpert.name}
              avatarUrl={activeExpert.avatarUrl}
              fallbackEmoji={activeExpert.avatarEmoji}
              size={22}
              shape="circle"
              className="shrink-0 ring-1 ring-black/5 dark:ring-white/10"
            />
            <span className="max-w-[12rem] truncate text-body font-medium leading-tight text-fg">
              {activeExpert.name}
            </span>
          </button>
          {onClearExpert && (
            <button
              type="button"
              data-product-control
              data-testid="composer-expert-pill-clear"
              aria-label={`取消专家 ${activeExpert.name}，切回全能助手`}
              title="切回全能助手"
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation();
                onClearExpert();
              }}
              className="oc-composer-expert-pill-close relative inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-fg/20 text-surface transition-colors hover:bg-fg/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-6 [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-2.5 [@media(hover:none)]:before:content-['']"
            >
              <X size={10} strokeWidth={2.5} aria-hidden="true" />
            </button>
          )}
        </span>
      )}
      {goalDraftActive && (
        <span
          data-testid="composer-goal-draft-chip"
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-accent/25 bg-accent-soft/80 py-0.5 pl-2.5 pr-1 text-body font-medium text-accent"
        >
          <SolarIcon name="goal" size={14} tone="inherit" />
          <span className="truncate leading-tight">会话目标</span>
          <button
            type="button"
            data-testid="composer-goal-draft-dismiss"
            aria-label="取消会话目标"
            title="取消会话目标"
            disabled={disabled}
            onClick={onDismissGoalDraft}
            className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-full text-accent/80 transition-colors hover:bg-accent/15 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-6 [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-2.5 [@media(hover:none)]:before:content-['']"
          >
            <X size={11} strokeWidth={2.25} aria-hidden="true" />
          </button>
        </span>
      )}
      {roundtableHandoff && (
        <span
          data-testid="composer-roundtable-handoff-chip"
          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border-strong bg-surface py-0.5 pl-2.5 pr-1 text-body font-medium text-fg shadow-xs"
        >
          <SolarIcon name="team" size={14} tone="semantic" />
          <span className="max-w-[16rem] truncate leading-tight">
            引用决议：{roundtableHandoff.title}
          </span>
          <button
            type="button"
            data-testid="composer-roundtable-handoff-dismiss"
            aria-label="取消引用决议"
            title="取消引用决议"
            disabled={disabled}
            onClick={onDismissRoundtableHandoff}
            className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-6 [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-2.5 [@media(hover:none)]:before:content-['']"
          >
            <X size={11} strokeWidth={2.25} aria-hidden="true" />
          </button>
        </span>
      )}
    </div>
  );
}

const TRAY_PEEK_BASE =
  "pointer-events-none absolute left-1/2 -translate-x-1/2 border border-b-0 transition-transform duration-200 ease-out motion-reduce:transition-none";

function renderTrayPeeks(depth: number) {
  return (
    <>
      {depth >= 2 && (
        <div
          aria-hidden="true"
          data-testid="composer-tray-peek-2"
          className={cn(
            TRAY_PEEK_BASE,
            "top-[1px] z-0 h-[22px] w-[calc(100%-68px)] rounded-t-2xl border-fg/[0.09] bg-[color-mix(in_srgb,var(--fg)_8.8%,var(--bg))] shadow-[inset_0_1px_0_rgba(255,255,255,0.55)] dark:border-fg/[0.105] dark:bg-[color-mix(in_srgb,var(--fg)_10.5%,var(--sidebar))] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] [@media(hover:hover)]:group-has-[[data-testid=composer-tray-header]:hover]/tray-stack:-translate-y-[4px]",
          )}
        />
      )}
      {depth >= 1 && (
        <div
          aria-hidden="true"
          data-testid="composer-tray-peek-1"
          className={cn(
            TRAY_PEEK_BASE,
            "z-[1] h-[26px] w-[calc(100%-34px)] rounded-t-2xl border-fg/[0.105] bg-[color-mix(in_srgb,var(--fg)_6%,var(--bg))] shadow-[0_-1px_4px_rgba(0,0,0,0.025),inset_0_1px_0_rgba(255,255,255,0.72)] dark:border-fg/[0.13] dark:bg-[color-mix(in_srgb,var(--fg)_7.5%,var(--sidebar))] dark:shadow-[0_-1px_6px_rgba(0,0,0,0.22),inset_0_1px_0_rgba(255,255,255,0.08)] [@media(hover:hover)]:group-has-[[data-testid=composer-tray-header]:hover]/tray-stack:-translate-y-[2.5px]",
            depth >= 2 ? "top-[7px]" : "top-[1px]",
          )}
        />
      )}
    </>
  );
}

function ComposerDropOverlay({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <div
      data-testid="composer-drop-overlay"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent/60 bg-surface/90 backdrop-blur-[2px]"
    >
      <span className="inline-flex items-center gap-2 rounded-full bg-accent-soft px-3.5 py-1.5 text-meta font-medium text-accent shadow-xs">
        <Upload size={14} strokeWidth={2} />
        松开鼠标添加附件（支持图片与文档）
      </span>
    </div>
  );
}

export function renderTrayShell(
  disabled: boolean | undefined, swarmMode: boolean,
  onSetGoal: ((input: GoalSetInput) => Promise<unknown>) | undefined,
  onGoalAction: ((action: "pause" | "resume" | "complete" | "clear") => Promise<void>) | undefined,
  att: ComposerAttachmentsState, visibleGoal: GoalStateSnapshot | null,
  cardMode: ComposerGoalCardMode, setCardMode: (m: ComposerGoalCardMode) => void,
  editFocusNonce: number, resolvedTrayItems: readonly ComposerTrayItem[],
  trayExpanded: boolean, setTrayExpanded: (expanded: boolean) => void,
  hasTray: boolean, hasGuaranteedTray: boolean, hasGuaranteedTrayItems: boolean,
  trayStackDepth: number, dockBody: ReactNode,
) {
  const dragActive = att[9];
  const dragProps = att[10];
  const swarmAttr = swarmMode ? "true" : undefined;
  // Keep the textarea, selection and the mobile keyboard mounted when
  // toggling a mode. In the plain layout the stack adds no visual boxes.
  return (
    <div
      className={!hasTray ? "contents" : cn(
        "group/tray-stack relative isolate transition-[padding] duration-200 motion-reduce:transition-none",
        trayStackDepth === 1 && "pt-[8px]",
        trayStackDepth >= 2 && "pt-[14px]",
      )}
    >
      {renderTrayPeeks(trayStackDepth)}
      <div
        data-testid={hasTray ? "composer-shell" : undefined}
        data-swarm={hasTray ? swarmAttr : undefined}
        className={!hasTray ? "contents" : cn(
          "oc-composer-tray relative z-[2] rounded-xl2 p-1",
          !hasGuaranteedTray &&
            "has-[[data-testid=composer-project-slot]:empty]:border-transparent has-[[data-testid=composer-project-slot]:empty]:bg-transparent has-[[data-testid=composer-project-slot]:empty]:p-0 has-[[data-testid=composer-project-slot]:empty]:shadow-none",
          dragActive && "ring-2 ring-ring",
        )}
        {...(hasTray ? dragProps : {})}
      >
        {resolvedTrayItems.length > 0 && (
          <LazyBoundary
            fallback={
              hasGuaranteedTrayItems ? (
                <div className="min-h-8" aria-hidden />
              ) : (
                <span className="empty:hidden" data-testid="composer-project-slot" />
              )
            }
          >
            <LazyComposerTrayBar
              items={resolvedTrayItems}
              expanded={trayExpanded}
              onExpandedChange={setTrayExpanded}
              className={
                !hasGuaranteedTrayItems ? "has-[[data-testid=composer-project-slot]:empty]:hidden" : undefined
              }
            />
          </LazyBoundary>
        )}
        {visibleGoal && onSetGoal && onGoalAction && (
          <LazyBoundary fallback={<div className="min-h-8" aria-hidden />}>
            <ComposerGoalCard
              goal={visibleGoal}
              mode={cardMode}
              onModeChange={setCardMode}
              editFocusNonce={editFocusNonce}
              disabled={disabled}
              onSet={onSetGoal}
              onAction={onGoalAction}
              className={
                resolvedTrayItems.length > 0 && hasGuaranteedTrayItems
                  ? "border-t border-border/45"
                  : undefined
              }
            />
          </LazyBoundary>
        )}
        <div
          data-testid={hasTray ? undefined : "composer-shell"}
          data-swarm={swarmAttr}
          className={cn(
            "oc-composer-dock relative rounded-2xl bg-surface",
            !hasTray && dragActive && "ring-2 ring-ring",
          )}
          {...(hasTray ? {} : dragProps)}
        >
          {dockBody}
          <ComposerDropOverlay active={dragActive} />
        </div>
      </div>
    </div>
  );
}

export function renderVoiceAndLightbox(
  voiceEnabled: boolean, voiceMsg: string | null, voiceState: VoiceState,
  setVoiceState: (s: VoiceState) => void, voiceToggleNonce: number,
  onVoiceText: (t: string) => void, onVoiceErr: (m: string) => void,
  preview: { url: string; name: string } | null,
  setPreview: (p: { url: string; name: string } | null) => void,
  getVoiceToken?: () => string | null,
  onDismissVoiceMsg?: () => void,
) {
  const voiceStatus =
    voiceMsg != null ? (
      <span className="inline-flex items-center gap-1.5 text-danger">
        <span>{voiceMsg}</span>
        {onDismissVoiceMsg && (
          <button
            type="button"
            aria-label="关闭语音提示"
            onClick={onDismissVoiceMsg}
            className="inline-flex size-4 items-center justify-center rounded-full text-danger/80 hover:bg-danger/10 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-7"
          >
            <X size={11} strokeWidth={2} aria-hidden />
          </button>
        )}
      </span>
    ) : voiceState === "recording" ? (
      <span className="text-danger">● 正在录音，点击麦克风停止</span>
    ) : voiceState === "connecting" ? (
      <span className="text-muted">正在连接麦克风…</span>
    ) : voiceState === "transcribing" ? (
      <span className="text-faint">正在转写…</span>
    ) : null;

  return (
    <>
      {voiceEnabled && (
        <output
          aria-live="polite"
          data-testid="composer-voice-status"
          className={cn(
            "flex min-h-[30px] items-center justify-end px-1.5 py-1.5 text-caption",
            !voiceStatus && "sr-only",
          )}
        >
          {voiceStatus}
        </output>
      )}
      {voiceToggleNonce > 0 && (
        <LazyBoundary fallback={null}>
          <ComposerVoiceController
            toggleNonce={voiceToggleNonce}
            getToken={getVoiceToken}
            onText={onVoiceText}
            onError={onVoiceErr}
            onStateChange={setVoiceState}
          />
        </LazyBoundary>
      )}
      {preview && (
        <LazyBoundary fallback={null}>
          <ComposerImageLightbox preview={preview} onClose={() => setPreview(null)} />
        </LazyBoundary>
      )}
    </>
  );
}
