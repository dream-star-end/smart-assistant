import type { ComponentProps } from "react";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { createRetryableLazy } from "../ui/retryableLazy";

type SwarmViewsModule = typeof import("./SwarmViews");
export type SwarmInlineCardProps = ComponentProps<SwarmViewsModule["SwarmInlineCard"]>;
export type PinnedSwarmDockProps = ComponentProps<SwarmViewsModule["PinnedSwarmDock"]>;
export type SwarmBoardDrawerProps = ComponentProps<SwarmViewsModule["SwarmBoardDrawer"]>;
export type SwarmPlaybookPopoverProps = ComponentProps<SwarmViewsModule["SwarmPlaybookPopover"]>;

let pendingSwarm: Promise<SwarmViewsModule> | null = null;

export function preloadSwarmViews(): Promise<SwarmViewsModule> {
  if (!pendingSwarm) {
    pendingSwarm = import("./SwarmViews").catch((err: unknown) => {
      pendingSwarm = null;
      throw err;
    });
  }
  return pendingSwarm;
}

const LazySwarmInlineCard = createRetryableLazy(() =>
  preloadSwarmViews().then((m) => ({ default: m.SwarmInlineCard })),
);
const LazyPinnedSwarmDock = createRetryableLazy(() =>
  preloadSwarmViews().then((m) => ({ default: m.PinnedSwarmDock })),
);
const LazySwarmBoardDrawer = createRetryableLazy(() =>
  preloadSwarmViews().then((m) => ({ default: m.SwarmBoardDrawer })),
);
const LazySwarmPlaybookPopover = createRetryableLazy(() =>
  preloadSwarmViews().then((m) => ({ default: m.SwarmPlaybookPopover })),
);

export function SwarmInlineCard(props: SwarmInlineCardProps) {
  return (
    <LazyBoundary
      label="蜂群看板"
      fallback={<div className="py-1 text-caption text-faint">蜂群看板加载中…</div>}
    >
      <LazySwarmInlineCard {...props} />
    </LazyBoundary>
  );
}

export function PinnedSwarmDock(props: PinnedSwarmDockProps) {
  if (!props.snapshot) return null;
  return (
    <LazyBoundary label="蜂群看板" fallback={null}>
      <LazyPinnedSwarmDock {...props} />
    </LazyBoundary>
  );
}

export function SwarmBoardDrawer(props: SwarmBoardDrawerProps) {
  if (!props.open || !props.snapshot) return null;
  return (
    <LazyBoundary label="蜂群看板" fallback={null}>
      <LazySwarmBoardDrawer {...props} />
    </LazyBoundary>
  );
}

export function SwarmPlaybookPopoverLazy(props: SwarmPlaybookPopoverProps) {
  return (
    <LazyBoundary
      label="蜂群剧本"
      fallback={
        props.open ? (
          <span
            role="status"
            data-testid="swarm-playbook-loading"
            className="ml-1.5 inline-flex items-center rounded-full border border-border bg-surface px-2.5 py-1 text-caption text-muted shadow-soft"
          >
            剧本加载中…
          </span>
        ) : null
      }
    >
      <LazySwarmPlaybookPopover {...props} />
    </LazyBoundary>
  );
}
