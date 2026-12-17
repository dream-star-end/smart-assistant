import type { ComponentType } from "react";
import { LazyBoundary } from "../components/ChunkErrorBoundary";
import { createRetryableLazy } from "../components/ui/retryableLazy";

/**
 * The composition root supplies the module signatures via declaration merging.
 * No feature imports (even for props) belong here. Keep the factories lazy:
 * resolving a view during module evaluation would depend on import order.
 */
export interface DomainViewLoaders {
  readonly liveBrowser: () => Promise<{ LiveBrowserStage: ComponentType<import("../lib/chat/liveBrowserState").LiveBrowserStageProps> }>;
}

let loaders: DomainViewLoaders | undefined;

export function registerDomainViews(views: DomainViewLoaders): void {
  loaders = views;
}

export function domainViewsRegistered(): boolean {
  return loaders !== undefined;
}

export function domainViews(): DomainViewLoaders {
  if (!loaders) throw new Error("Domain views have not been registered by the application shell");
  return loaders;
}

/** Standalone render seam for consumers without their own lazy boundary. */
export function viewSlot<P extends object>(load: () => Promise<ComponentType<P>>) {
  const View = createRetryableLazy(async () => ({ default: await load() }));
  function Slot(props: P) {
    return (
      <LazyBoundary fallback={null}>
        <View {...props} />
      </LazyBoundary>
    );
  }
  return Object.assign(Slot, { preload: View.preload });
}
