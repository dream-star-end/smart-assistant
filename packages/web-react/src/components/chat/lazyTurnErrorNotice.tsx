/**
 * 错误卡懒加载入口(W3 FE-errors)。错误卡要按错误码查 protocol 错误目录,目录约 7KB gzip,
 * 放进首屏会超 first-screen-budget(vite.config.ts)。可复制的「技术详情」也在这一块里。做法同 tool/lazyToolBody:
 * - 首屏空闲时预取,真出错时早已就绪,不出加载态;
 * - 模块就绪后 lazy 工厂返回同步 thenable,React 当场解析、不挂起;
 * - 用例在 src/test/setup.ts 里先取好(块很小),渲染即同步出卡。
 */
import type { ComponentProps } from "react";
import { LazyBoundary } from "../ChunkErrorBoundary";
import type { ErrorTechDetails as ErrorTechDetailsImpl } from "../ErrorTechDetails";
import { createRetryableLazy } from "../ui/retryableLazy";
import type { TurnErrorNoticeProps } from "./TurnErrorNotice";

type NoticeModule = typeof import("./TurnErrorNotice");

let pending: Promise<NoticeModule> | null = null;

function loadNoticeModule(): Promise<NoticeModule> {
  pending ??= import("./TurnErrorNotice").then(
    (module) => module,
    (error: unknown) => {
      // 取失败(离线、发版后旧 chunk 已删)不缓存:下一张错误卡重新取。
      pending = null;
      throw error;
    },
  );
  return pending;
}

const LazyTurnErrorNotice = createRetryableLazy(() =>
  loadNoticeModule().then((module) => ({ default: module.TurnErrorNotice })),
);
const LazyErrorTechDetails = createRetryableLazy(() =>
  loadNoticeModule().then((module) => ({ default: module.ErrorTechDetails })),
);
const LazyTurnStatusCard = createRetryableLazy(() =>
  loadNoticeModule().then((module) => ({ default: module.TurnStatusCard })),
);

export function preloadTurnErrorNotice(): Promise<NoticeModule> {
  return loadNoticeModule().then(async (module) => {
    await Promise.all([
      LazyTurnErrorNotice.preload(),
      LazyErrorTechDetails.preload(),
      LazyTurnStatusCard.preload(),
    ]);
    return module;
  });
}

function prefetchWhenIdle(): void {
  preloadTurnErrorNotice().catch(() => {});
}

if (typeof window !== "undefined") {
  const idle = (window as Window & { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback;
  if (idle) idle(prefetchWhenIdle);
  else window.setTimeout(prefetchWhenIdle, 1500);
}

export function ErrorNotice(props: TurnErrorNoticeProps) {
  return (
    <LazyBoundary fallback={null}>
      <LazyTurnErrorNotice {...props} />
    </LazyBoundary>
  );
}

/** 「技术详情」(可复制)。只在出错时出现,跟错误卡同一块;块未就绪时先不显示(默认是收起的)。 */
export function ErrorTechDetails(props: ComponentProps<typeof ErrorTechDetailsImpl>) {
  return (
    <LazyBoundary fallback={null}>
      <LazyErrorTechDetails {...props} />
    </LazyBoundary>
  );
}

/** Durable dispatch failure: all error-only presentation stays in the notice chunk. */
export function TurnStatusCard(props: ComponentProps<NoticeModule["TurnStatusCard"]>) {
  return (
    <LazyBoundary fallback={null}>
      <LazyTurnStatusCard {...props} />
    </LazyBoundary>
  );
}
