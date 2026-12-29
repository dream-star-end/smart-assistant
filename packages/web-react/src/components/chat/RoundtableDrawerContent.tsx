/**
 * RoundtableDrawerContent — Soft Studio 圆桌沉浸抽屉完整视图（从 SwarmBoardDrawer 拆出）。
 */
import * as RD from "@radix-ui/react-dialog";
import type { RoundtableHandoffPayload, SwarmBoardPost, SwarmSnapshot } from "@openclaude/protocol/browser";
import { ArrowDown, MessageSquare, OctagonX, Scale, Search, ShieldAlert, X } from "lucide-react";
import { type RefObject, useState } from "react";
import type { Agent } from "../../lib/agents";
import { apiErrorMessage } from "../../lib/api";
import { type SwarmWakeDelivery, pauseRoundtable } from "../../lib/api/wave4Api";
import type { AuthSession, PublicModel } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Button, Spinner, useToast } from "../ui";
import { useSheetSwipeDismiss } from "../ui/useSheetSwipeDismiss";
import { RoundtableFeed } from "./RoundtableFeed";
import { RoundtableHandoffBar } from "./RoundtableHandoffBar";
import { RoundtableHeaderBar } from "./RoundtableHeaderBar";
import { RoundtableSeatStrip } from "./RoundtableSeatStrip";
import { RoundtableWhiteboard } from "./RoundtableWhiteboard";
import "../ui/swarmInlineStudio.css";
import { roundtableStageMeta } from "./roundtableUtils";
import { RoundtableCommandBar } from "./SwarmCommandBar";

export type RoundtableDrawerContentProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  snapshot: SwarmSnapshot;
  active: boolean;
  syncStale: boolean;
  sessionId?: string | null;
  auth: AuthSession | null;
  contentRef: RefObject<HTMLDivElement | null>;
  feedRef: RefObject<HTMLDivElement | null>;
  mobileSearchInputRef: RefObject<HTMLInputElement | null>;
  search: string;
  onSearchChange: (v: string) => void;
  mobileSearchOpen: boolean;
  onToggleMobileSearch: () => void;
  onCloseMobileSearch: () => void;
  confirmAbort: boolean;
  onToggleConfirmAbort: () => void;
  onCancelConfirmAbort: () => void;
  onStopSwarm?: () => void;
  selectedMember: string | null;
  onSelectMember: (name: string | null) => void;
  rtMobileTab: "feed" | "whiteboard";
  onChangeRtMobileTab: (tab: "feed" | "whiteboard") => void;
  filteredPosts: readonly SwarmBoardPost[];
  highlightedSeq: number | null;
  isNearBottom: boolean;
  unreadNewCount: number;
  onFeedScroll: (el: HTMLDivElement) => void;
  onJumpToBottom: () => void;
  onJumpSeq: (seq: number) => void;
  onQuotePost?: (post: SwarmBoardPost) => void;
  onFollowUpSummary?: () => void;
  onOptimisticSteer: (post: SwarmBoardPost, wakeDelivery?: SwarmWakeDelivery) => void;
  registerRowRef: (seq: number, el: HTMLDivElement | null) => void;
  myAgents?: readonly Agent[];
  models?: readonly PublicModel[];
  onRoundtableHandoff?: (handoff: RoundtableHandoffPayload, targetMode: "swarm" | "solo") => void;
  onSaveRoundtableTicket?: (snapshot: SwarmSnapshot) => Promise<void> | void;
};

function RoundtableAbortConfirmBar({
  pausing,
  onCancel,
  onConfirm,
}: {
  pausing: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="border-b border-border/60 bg-surface px-3.5 py-2 sm:px-4">
      <div
        data-testid="swarm-abort-confirm"
        data-tone="danger"
        className="oc-studio-tint flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2"
      >
        <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-danger">
          <ShieldAlert size={14} aria-hidden />
          确认暂停当前圆桌讨论？在途席位将被中止，已完成讨论与活体白板会完整保留。
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pausing}
            onClick={onCancel}
            className="min-h-10 sm:min-h-8"
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="danger"
            disabled={pausing}
            data-testid="swarm-abort-confirm-btn"
            onClick={onConfirm}
            className="min-h-10 sm:min-h-8"
          >
            {pausing ? <Spinner size={12} /> : <OctagonX size={12} aria-hidden />}
            {pausing ? "暂停中…" : "确认暂停"}
          </Button>
        </div>
      </div>
    </div>
  );
}

function RoundtableMobileSearchBar({
  inputRef,
  search,
  onSearchChange,
  onClose,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  search: string;
  onSearchChange: (v: string) => void;
  onClose: () => void;
}) {
  return (
    <div
      data-testid="swarm-mobile-search-bar"
      className="flex items-center gap-1.5 border-b border-border/60 bg-surface/95 px-3.5 py-2 sm:hidden"
    >
      <div className="relative min-w-0 flex-1">
        <Search
          size={14}
          strokeWidth={1.75}
          className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
        />
        <input
          ref={inputRef}
          type="search"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="搜索发言、@席位或 #序号"
          aria-label="输入关键词搜索圆桌讨论"
          data-testid="swarm-mobile-search-input"
          className="oc-field-control oc-studio-well h-9 w-full rounded-full pl-8 pr-3 text-base text-fg outline-none placeholder:text-sm placeholder:text-faint focus:border-accent/45 focus:bg-surface focus:ring-2 focus:ring-accent/15"
        />
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="收起搜索"
        data-testid="swarm-mobile-search-close"
        className="oc-spring-press min-h-10 shrink-0 rounded-full px-2.5 py-1.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
      >
        取消
      </button>
    </div>
  );
}

function RoundtableFeedFilterBar({
  selectedMember,
  trimmedSearch,
  hitCount,
  onClearMember,
  onClearSearch,
}: {
  selectedMember: string | null;
  trimmedSearch: string;
  hitCount: number;
  onClearMember: () => void;
  onClearSearch: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 bg-bg/50 px-3.5 py-1.5 text-caption sm:px-4">
      {selectedMember && (
        <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-0.5 font-medium text-accent">
          @{selectedMember}
          <button
            type="button"
            aria-label="取消席位筛选"
            onClick={onClearMember}
            className="hover:opacity-75"
          >
            <X size={11} />
          </button>
        </span>
      )}
      {trimmedSearch && (
        <span className="inline-flex items-center gap-1 rounded-full bg-hover px-2.5 py-0.5 text-fg">
          “{trimmedSearch}”
          <button
            type="button"
            aria-label="清空搜索"
            onClick={onClearSearch}
            className="hover:opacity-75"
          >
            <X size={11} />
          </button>
        </span>
      )}
      {trimmedSearch && (
        <span
          data-testid="swarm-search-hit-count"
          className="ml-auto shrink-0 font-mono text-micro text-faint tabular-nums"
        >
          找到 {hitCount} 条
        </span>
      )}
    </div>
  );
}

export function RoundtableDrawerContent({
  open,
  onOpenChange,
  snapshot,
  active,
  syncStale,
  sessionId,
  auth,
  contentRef,
  feedRef,
  mobileSearchInputRef,
  search,
  onSearchChange,
  mobileSearchOpen,
  onToggleMobileSearch,
  onCloseMobileSearch,
  confirmAbort,
  onToggleConfirmAbort,
  onCancelConfirmAbort,
  onStopSwarm,
  selectedMember,
  onSelectMember,
  rtMobileTab,
  onChangeRtMobileTab,
  filteredPosts,
  highlightedSeq,
  isNearBottom,
  unreadNewCount,
  onFeedScroll,
  onJumpToBottom,
  onJumpSeq,
  onQuotePost,
  onFollowUpSummary,
  onOptimisticSteer,
  registerRowRef,
  myAgents,
  models,
  onRoundtableHandoff,
  onSaveRoundtableTicket,
}: RoundtableDrawerContentProps) {
  const toast = useToast();
  const [pausing, setPausing] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [invitePreferredMode, setInvitePreferredMode] = useState<"agent" | "model" | undefined>(undefined);
  const {
    dragging: sheetDragging,
    dragStyle: sheetDragStyle,
    handlePointerDown: handleSheetPointerDown,
    handleTouchStart: handleSheetTouchStart,
  } = useSheetSwipeDismiss({
    enabled: true,
    open,
    direction: "down",
    contentRef,
    onDismiss: () => onOpenChange(false),
    handleSelector: '[data-testid="roundtable-sheet-drag-handle"]',
    handleOnly: true,
  });
  const rtStageInfo = roundtableStageMeta(snapshot.roundtable?.stage);
  const canControlRoundtable = active || rtStageInfo.isPaused;
  const canDispatchInvite = Boolean(canControlRoundtable && auth && sessionId);
  const firstFailedMemberName = snapshot.members.find(
    (m) => m.status !== "killed" && Boolean(m.failed || m.lastError?.trim()),
  )?.name;
  const canSidebandPause = Boolean(
    active && !rtStageInfo.isPaused && !rtStageInfo.isConcluded && auth && sessionId,
  );
  const handleConfirmPause = async () => {
    if (onStopSwarm) {
      onCancelConfirmAbort();
      onStopSwarm();
      toast("已请求暂停圆桌讨论", "info");
      return;
    }
    if (!auth || !sessionId || pausing) return;
    setPausing(true);
    try {
      await pauseRoundtable(auth, sessionId, "user_stop");
      onCancelConfirmAbort();
      toast("已暂停圆桌讨论", "info");
    } catch (err: unknown) {
      toast(apiErrorMessage(err, "暂停圆桌讨论失败，请稍后重试", "toast"), "error");
    } finally {
      setPausing(false);
    }
  };
  const effectiveStopRoundtable =
    onStopSwarm ??
    (canSidebandPause
      ? () => {
          void handleConfirmPause();
        }
      : undefined);
  const trimmedSearch = search.trim();
  const wb = snapshot.roundtable?.whiteboard;
  const wbBadgeCount =
    (wb?.consensus?.length ?? 0) +
    (wb?.conflicts?.length ?? 0) +
    (wb?.decisionsNeeded?.length ?? 0);

  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-[var(--z-drawer)] bg-black/35 backdrop-blur-sm data-[state=open]:animate-fade" />
        <RD.Content
          ref={contentRef}
          tabIndex={-1}
          data-testid="swarm-board-drawer"
          data-board-mode="roundtable"
          data-swarm-active={active ? "true" : undefined}
          data-dragging={sheetDragging ? "true" : undefined}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            contentRef.current?.focus({ preventScroll: true });
          }}
          onPointerDown={handleSheetPointerDown}
          onTouchStart={handleSheetTouchStart}
          style={sheetDragStyle}
          className={cn(
            "oc-surface-popover oc-swarm-studio-card fixed inset-x-0 bottom-0 top-auto z-[var(--z-drawer)] flex translate-x-0 translate-y-0 flex-col overflow-hidden text-fg outline-none",
            "h-[92dvh] max-h-[min(92dvh,calc(var(--oc-visual-height,100dvh)-1rem))] w-full rounded-t-2xl rounded-b-none pb-[env(safe-area-inset-bottom,0px)] oc-sheet-in-bottom",
            "sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2",
            "sm:h-[86dvh] sm:max-h-[min(86dvh,calc(var(--oc-visual-height,100dvh)-2rem))] sm:w-[calc(100vw-2.5rem)] sm:max-w-6xl sm:rounded-2xl sm:animate-in",
          )}
        >
          <div
            data-testid="roundtable-sheet-drag-handle"
            className="flex cursor-grab touch-none select-none justify-center bg-surface pt-2 pb-1 active:cursor-grabbing sm:hidden"
          >
            <button
              type="button"
              aria-label="关闭圆桌抽屉"
              onClick={() => onOpenChange(false)}
              className="flex min-h-6 w-16 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="h-1 w-9 rounded-full bg-border-strong/70" aria-hidden />
            </button>
          </div>

          <RoundtableHeaderBar
            snapshot={snapshot}
            active={active}
            syncStale={syncStale}
            search={search}
            onSearchChange={onSearchChange}
            mobileSearchOpen={mobileSearchOpen}
            onToggleMobileSearch={onToggleMobileSearch}
            confirmAbort={confirmAbort}
            onToggleConfirmAbort={onToggleConfirmAbort}
            onStopSwarm={effectiveStopRoundtable}
            onClose={() => onOpenChange(false)}
          />

          {active && confirmAbort && effectiveStopRoundtable && (
            <RoundtableAbortConfirmBar
              pausing={pausing}
              onCancel={onCancelConfirmAbort}
              onConfirm={() => void handleConfirmPause()}
            />
          )}

          {mobileSearchOpen && (
            <RoundtableMobileSearchBar
              inputRef={mobileSearchInputRef}
              search={search}
              onSearchChange={onSearchChange}
              onClose={onCloseMobileSearch}
            />
          )}

          <RoundtableSeatStrip
            snapshot={snapshot}
            sessionId={sessionId}
            auth={auth}
            selectedMember={selectedMember}
            onSelectMember={(name) => {
              onSelectMember(name);
              if (name) onChangeRtMobileTab("feed");
            }}
            myAgents={myAgents}
            models={models}
            canControl={canControlRoundtable}
            inviteOpen={inviteOpen}
            onInviteOpenChange={setInviteOpen}
            invitePreferredMode={invitePreferredMode}
          />

          <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-surface/80 px-3.5 py-1.5 md:hidden">
            <div className="oc-surface-recessed flex shrink-0 items-center rounded-full border border-border/80 p-0.5">
              <button
                type="button"
                data-testid="roundtable-mobile-tab-feed"
                onClick={() => onChangeRtMobileTab("feed")}
                className={cn(
                  "oc-spring-press flex min-h-9 items-center gap-1 rounded-full px-3 py-1 text-caption font-medium transition-all",
                  rtMobileTab === "feed" ? "oc-segmented-thumb text-fg" : "text-muted",
                )}
              >
                <MessageSquare size={11} strokeWidth={1.75} />
                <span className="tabular-nums">讨论流 {filteredPosts.length}</span>
              </button>
              <button
                type="button"
                data-testid="roundtable-mobile-tab-whiteboard"
                onClick={() => onChangeRtMobileTab("whiteboard")}
                className={cn(
                  "oc-spring-press flex min-h-9 items-center gap-1 rounded-full px-3 py-1 text-caption font-medium transition-all",
                  rtMobileTab === "whiteboard" ? "oc-segmented-thumb text-fg" : "text-muted",
                )}
              >
                <Scale size={11} strokeWidth={1.75} />
                <span className="tabular-nums">
                  活体白板{wbBadgeCount > 0 ? ` ${wbBadgeCount}` : ""}
                </span>
              </button>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 overflow-hidden">
            <section
              className={cn(
                "relative min-w-0 flex-1 flex-col overflow-hidden bg-surface md:flex",
                rtMobileTab === "feed" ? "flex" : "hidden",
              )}
            >
              {(selectedMember || trimmedSearch) && (
                <RoundtableFeedFilterBar
                  selectedMember={selectedMember}
                  trimmedSearch={trimmedSearch}
                  hitCount={filteredPosts.length}
                  onClearMember={() => onSelectMember(null)}
                  onClearSearch={() => onSearchChange("")}
                />
              )}

              <div className="relative flex min-h-0 flex-1 flex-col">
                <div
                  ref={feedRef}
                  onScroll={(e) => onFeedScroll(e.currentTarget)}
                  className="flex-1 overflow-y-auto px-3.5 py-3.5 sm:px-5 sm:py-4"
                  data-testid="swarm-board-feed"
                >
                  <RoundtableFeed
                    snapshot={snapshot}
                    posts={filteredPosts}
                    selectedMember={selectedMember}
                    highlightedSeq={highlightedSeq}
                    onMention={(name) => {
                      onSelectMember(name);
                      onChangeRtMobileTab("feed");
                    }}
                    onJumpSeq={onJumpSeq}
                    onQuote={onQuotePost}
                    registerRowRef={registerRowRef}
                    onInspectFirstFailed={
                      firstFailedMemberName
                        ? () => {
                            onSelectMember(firstFailedMemberName);
                            onChangeRtMobileTab("feed");
                          }
                        : undefined
                    }
                    onAdjustModelRetry={
                      canDispatchInvite
                        ? () => {
                            setInvitePreferredMode("model");
                            setInviteOpen(true);
                          }
                        : undefined
                    }
                    onFollowUpRetry={onFollowUpSummary}
                  />
                </div>

                {!isNearBottom && filteredPosts.length > 0 && (
                  <button
                    type="button"
                    data-testid="swarm-scroll-bottom-btn"
                    aria-label="回到底部最新发言"
                    onClick={onJumpToBottom}
                    className="oc-swarm-studio-cta oc-spring-press oc-hover-lift absolute bottom-3 right-3 z-10 inline-flex min-h-10 items-center gap-1 rounded-full border border-border-strong bg-surface px-3 py-1.5 text-caption font-medium text-fg hover:bg-hover dark:bg-elevated sm:bottom-3.5 sm:right-4 sm:min-h-0 sm:px-2.5"
                  >
                    <ArrowDown size={13} strokeWidth={2} className="text-accent" />
                    <span>
                      {unreadNewCount > 0 ? `${unreadNewCount} 条新发言` : "回到底部"}
                    </span>
                  </button>
                )}
              </div>
            </section>

            <aside
              className={cn(
                "w-full shrink-0 flex-col overflow-hidden border-l border-border/75 md:flex md:w-80 lg:w-96",
                rtMobileTab === "whiteboard" ? "flex" : "hidden",
              )}
            >
              <RoundtableWhiteboard meta={snapshot.roundtable} />
            </aside>
          </div>

          {rtStageInfo.isConcluded || !canControlRoundtable ? (
            <RoundtableHandoffBar
              snapshot={snapshot}
              onHandoff={onRoundtableHandoff}
              onSaveTicket={onSaveRoundtableTicket}
              onQuoteFollowUp={onFollowUpSummary}
            />
          ) : (
            <RoundtableCommandBar
              sessionId={sessionId}
              auth={auth}
              members={snapshot.members}
              selectedMember={selectedMember}
              paused={rtStageInfo.isPaused}
              stage={snapshot.roundtable?.stage}
              onOptimisticSteer={onOptimisticSteer}
            />
          )}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}
