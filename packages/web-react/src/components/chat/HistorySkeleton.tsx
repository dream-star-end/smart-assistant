import { shouldShowHistorySkeleton } from "../../lib/chat/historyLoadState";
import { Skeleton } from "../ui";

/**
 * 冷会话加载骨架屏。
 * 判定函数 `shouldShowHistorySkeleton` 下沉至 F2 `lib/chat/historyLoadState.ts`，此处原样再导出。
 */
export { shouldShowHistorySkeleton };

/** 单条骨架气泡：左（助手正文）/右（用户）交替形态，不再留头像列。 */
function SkeletonBubble({ side }: { side: "left" | "right" }) {
  if (side === "right") {
    // 用户消息：右对齐，精致圆角气泡骨架。
    return (
      <div className="flex justify-end">
        <div className="w-1/2 max-w-[280px] rounded-2xl rounded-br-sm border border-border/60 bg-bubble/65 px-4 py-3">
          <Skeleton className="h-3.5 w-4/5 rounded-md" />
        </div>
      </div>
    );
  }
  return (
    <div className="min-w-0 py-1">
      <div className="min-w-0 space-y-2.5">
        <Skeleton className="h-3.5 w-4/5 rounded-md" />
        <Skeleton className="h-3.5 w-full rounded-md" />
        <Skeleton className="h-3.5 w-2/3 rounded-md" />
      </div>
    </div>
  );
}

/**
 * 消息区加载骨架：2~3 条左右交替气泡，容器几何对齐 MessageList
 * （mx-auto max-w-3xl px-5 py-8 gap-4），历史到达时替换为真列表无跳动。
 */
export function MessageListSkeleton({
  slow = false,
  onRetry,
}: {
  /** 冷加载超过慢网阈值时在骨架下方浮出轻量重试动作条（OCV5-786）。 */
  slow?: boolean;
  onRetry?: () => void;
} = {}) {
  return (
    <div
      className="mx-auto flex max-w-3xl flex-col gap-5 px-5 py-8"
      aria-busy="true"
      aria-label="正在加载会话历史"
    >
      <SkeletonBubble side="right" />
      <SkeletonBubble side="left" />
      <SkeletonBubble side="right" />
      {slow && onRetry && (
        <output
          data-testid="history-skeleton-slow-retry"
          className="oc-surface-glass mt-2 flex items-center justify-between gap-3 rounded-xl px-4 py-2.5 text-caption text-muted animate-in"
          aria-live="polite"
        >
          <span>加载较慢，网络可能存在波动</span>
          <button
            type="button"
            onClick={onRetry}
            className="oc-btn-tactile oc-btn-secondary-craft shrink-0 rounded-full border border-border bg-surface px-3 py-1 font-medium text-fg transition-colors hover:border-border-strong hover:text-accent [@media(hover:none)]:min-h-11"
          >
            重试
          </button>
        </output>
      )}
    </div>
  );
}

/** 已有部分真实消息时的后台同步静默合并：不在消息尾部闪烁假回复骨架，避免打断阅读。 */
export function PartialHistorySkeleton() {
  return null;
}
