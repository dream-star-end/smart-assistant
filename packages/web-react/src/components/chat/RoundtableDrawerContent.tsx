/**
 * RoundtableDrawerContent — 圆桌抽屉完整视图（从 SwarmBoardDrawer 拆出，保持两文件均精简内聚）。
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
import { RoundtableFeed } from "./RoundtableFeed";
import { RoundtableHandoffBar } from "./RoundtableHandoffBar";
import { RoundtableHeaderBar } from "./RoundtableHeaderBar";
import { RoundtableSeatStrip } from "./RoundtableSeatStrip";
import { RoundtableWhiteboard } from "./RoundtableWhiteboard";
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
  const rtStageInfo = roundtableStageMeta(snapshot.roundtable?.stage);
  const canControlRoundtable = active || rtStageInfo.isPaused;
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
      toast(apiErrorMessage(err, "暂停圆桌讨论失败，请稍后重试"), "error");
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
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            contentRef.current?.focus({ preventScroll: true });
          }}
          className={cn(
            "oc-surface-popover fixed inset-x-0 bottom-0 top-auto z-[var(--z-drawer)] flex translate-x-0 translate-y-0 flex-col overflow-hidden text-fg outline-none",
            "h-[92dvh] max-h-[min(92dvh,calc(var(--oc-visual-height,100dvh)-1rem))] w-full rounded-t-2xl rounded-b-none pb-[env(safe-area-inset-bottom,0px)] oc-sheet-in-bottom",
            "sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2",
            "sm:h-[86dvh] sm:max-h-[min(86dvh,calc(var(--oc-visual-height,100dvh)-2rem))] sm:w-[calc(100vw-2.5rem)] sm:max-w-6xl sm:rounded-2xl sm:animate-in",
          )}
        >
          <div
            aria-hidden
            className={cn("h-[2px] w-full shrink-0", active ? "bg-grad-cta" : "bg-border")}
          />

          <div aria-hidden className="flex justify-center bg-surface pt-2 pb-0.5 sm:hidden">
            <span className="h-1 w-9 rounded-full bg-border-strong/70" />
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
            <div
              data-testid="swarm-abort-confirm"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-danger-soft/50 px-3.5 py-2 sm:px-4"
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
                  onClick={onCancelConfirmAbort}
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
                  onClick={() => void handleConfirmPause()}
                  className="min-h-10 sm:min-h-8"
                >
                  {pausing ? <Spinner size={12} /> : <OctagonX size={12} aria-hidden />}
                  {pausing ? "暂停中…" : "确认暂停"}
                </Button>
              </div>
            </div>
          )}

          {mobileSearchOpen && (
            <div
              data-testid="swarm-mobile-search-bar"
              className="flex items-center gap-1.5 border-b border-border/70 bg-surface/90 px-3.5 py-2 sm:hidden"
            >
              <div className="relative min-w-0 flex-1">
                <Search
                  size={14}
                  strokeWidth={1.75}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
                />
                <input
                  ref={mobileSearchInputRef}
                  type="search"
                  value={search}
                  onChange={(e) => onSearchChange(e.target.value)}
                  placeholder="搜索发言、@席位或 #序号"
                  aria-label="输入关键词搜索圆桌讨论"
                  data-testid="swarm-mobile-search-input"
                  className="oc-field-control h-9 w-full rounded-lg border border-border-control/30 pl-8 pr-2.5 text-base text-fg outline-none placeholder:text-sm placeholder:text-fg/40 focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20"
                />
              </div>
              <button
                type="button"
                onClick={onCloseMobileSearch}
                aria-label="收起搜索"
                data-testid="swarm-mobile-search-close"
                className="oc-spring-press min-h-10 shrink-0 rounded-lg px-2.5 py-1.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
              >
                取消
              </button>
            </div>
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
          />

          <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-surface/60 px-3.5 py-1.5 md:hidden">
            <div className="oc-surface-recessed flex shrink-0 items-center rounded-lg border border-border p-0.5">
              <button
                type="button"
                data-testid="roundtable-mobile-tab-feed"
                onClick={() => onChangeRtMobileTab("feed")}
                className={cn(
                  "oc-spring-press flex min-h-9 items-center gap-1 rounded-md px-2.5 py-1 text-caption font-medium transition-all",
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
                  "oc-spring-press flex min-h-9 items-center gap-1 rounded-md px-2.5 py-1 text-caption font-medium transition-all",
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
                "relative min-w-0 flex-1 flex-col overflow-hidden md:flex",
                rtMobileTab === "feed" ? "flex" : "hidden",
              )}
            >
              {(selectedMember || trimmedSearch) && (
                <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 bg-surface/40 px-3.5 py-1.5 text-caption sm:px-4">
                  {selectedMember && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-medium text-accent">
                      @{selectedMember}
                      <button
                        type="button"
                        aria-label="取消席位筛选"
                        onClick={() => onSelectMember(null)}
                        className="hover:opacity-75"
                      >
                        <X size={11} />
                      </button>
                    </span>
                  )}
                  {trimmedSearch && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-fg">
                      “{trimmedSearch}”
                      <button
                        type="button"
                        aria-label="清空搜索"
                        onClick={() => onSearchChange("")}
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
                      找到 {filteredPosts.length} 条
                    </span>
                  )}
                </div>
              )}

              <div className="relative flex min-h-0 flex-1 flex-col">
                <div
                  ref={feedRef}
                  onScroll={(e) => onFeedScroll(e.currentTarget)}
                  className="flex-1 overflow-y-auto px-3.5 py-3 sm:px-4 sm:py-3.5"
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
                  />
                </div>

                {!isNearBottom && filteredPosts.length > 0 && (
                  <button
                    type="button"
                    data-testid="swarm-scroll-bottom-btn"
                    aria-label="回到底部最新发言"
                    onClick={onJumpToBottom}
                    className="oc-surface-glass oc-spring-press oc-hover-lift absolute bottom-3 right-3 z-10 inline-flex min-h-10 items-center gap-1 rounded-full border border-border-strong/70 px-3 py-1.5 text-caption font-medium text-fg shadow-float sm:bottom-3.5 sm:right-4 sm:min-h-0 sm:px-2.5"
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
                "w-full shrink-0 flex-col overflow-hidden border-l border-border md:flex md:w-80 lg:w-96",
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
