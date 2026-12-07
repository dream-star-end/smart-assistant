import { formatRepoLabel, type RepoDot } from "../../lib/github";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type { RepoSelection } from "../../lib/types";
import { cn } from "../../lib/utils";
import { GithubMark } from "./GithubMark";

export { GithubMark };

const DOT_CLASS: Record<RepoDot, string> = {
  none: "bg-transparent",
  pending: "bg-warning",
  cloning: "oc-alive-dot",
  ready: "bg-success",
  failed: "bg-danger",
};

const STATUS_TEXT: Partial<Record<RepoDot, string>> = {
  pending: "准备中",
  cloning: "克隆中",
  failed: "失败",
};

/**
 * Composer GitHub 仓库胶囊。
 * - 已绑：标志 + owner/repo + 分支 + 状态点，用于 Composer 顶部微上下文条；
 * - 未绑：默认带细边，quiet 态为无框轻透明入口（桌面工具行轻量不抢戏）。
 */
export function RepoPill({
  selection,
  onClick,
  compact = false,
  quiet = false,
}: {
  selection: RepoSelection | null;
  onClick: () => void;
  compact?: boolean;
  quiet?: boolean;
}) {
  const { dot } = formatRepoLabel(selection);
  const sel = selection?.selected ? selection : null;
  const statusText = STATUS_TEXT[dot];
  return (
    <button
      type="button"
      data-product-feature={PRODUCT_CAPABILITIES.github.id}
      onClick={onClick}
      aria-label={sel ? `代码仓库 ${sel.owner}/${sel.repo}，点击管理` : "关联 GitHub 仓库"}
      title={sel ? `${sel.owner}/${sel.repo} @ ${sel.branch}` : "关联 GitHub 仓库"}
      className={cn(
        "oc-btn-tactile oc-spring-press inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg [@media(hover:none)]:min-h-10",
        compact ? "px-2.5 py-0.5 text-caption" : "px-3 py-1 text-meta",
        sel
          ? "oc-badge-craft border-accent/35 bg-accent-soft text-accent hover:border-accent/55"
          : quiet
            ? "border-transparent bg-transparent px-2 text-caption text-faint hover:bg-hover hover:text-fg"
            : "oc-surface-card border-border text-muted hover:border-border-strong hover:text-fg",
      )}
    >
      <GithubMark size={compact || quiet ? 13 : 14} />
      {sel ? (
        <>
          {/* owner / 分支 / 状态此前用 opacity-70/80 压暗:accent 文字在 accent-soft 底上被压到
              浅色 2.70、深色 3.62,不达 AA(t-762 sidebar#1)。改用 text-muted 实色分层:
              仓库名保持 accent 加粗,其余段落用实色灰,层级还在、对比度回到 ≥4.5。 */}
          <span className="min-w-0 truncate">
            <span className="text-muted">{sel.owner}/</span>
            <span className="font-semibold">{sel.repo}</span>
          </span>
          <span className="hidden shrink-0 items-center gap-1 border-l border-accent/25 pl-1.5 text-caption text-muted sm:inline-flex">
            {sel.branch}
          </span>
          {statusText ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-caption text-muted">
              {dot === "cloning" && <span aria-hidden className="oc-alive-dot size-1.5 shrink-0" />}
              <span>· {statusText}</span>
            </span>
          ) : (
            dot !== "none" && (
              <span className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[dot])} />
            )
          )}
        </>
      ) : (
        // 未绑定态文案此前只有 nowrap、不能收缩：放进 Composer 工具行等紧凑容器时会把兄弟元素挤出去
        // （composer 审计 §9 接线项）。改 min-w-0 + truncate，空间不足时省略号收尾，完整文案在 title。
        <span className="min-w-0 truncate">关联 GitHub 仓库</span>
      )}
    </button>
  );
}
