/**
 * SwarmPostQuoteAction — 单条蜂群讨论贴精确引用追问组件与优选摘要辅助函数。
 *
 * 解决原先仅在悬停右上角露出隐蔽图标、且底栏「继续追问」死取最后一条控制贴的痛点：
 *   - 在讨论贴头部提供克制清晰的可点芯片「引用 #seq 追问」；
 *   - 汇总追问时优先选取当前高亮贴、`[done]` 结论贴或最新实质讨论贴，自动跳过 `[control:kill]` / `[stall]` 控制贴。
 */
import type { SwarmBoardPost } from "@openclaude/protocol/browser";
import { Quote } from "lucide-react";
import { memo } from "react";
import { classifySwarmPost, detectSwarmBriefPost, humanizeSwarmPostDisplay } from "./swarmUtils";

export function buildSwarmPostQuoteText(post: SwarmBoardPost): string {
  const { displayText, isSystemSender, senderLabel } = humanizeSwarmPostDisplay(post);
  const rawSnippet = displayText.trim().slice(0, 600);
  const authorTag = isSystemSender ? senderLabel : `@${post.agent}`;
  const quotedBody = rawSnippet.replace(/\n/g, "\n> ");
  return `> [蜂群讨论 #${post.seq} ${authorTag}]\n> ${quotedBody}`;
}

export function pickBestSwarmFollowUpPost(
  posts: readonly SwarmBoardPost[],
  highlightedSeq?: number | null,
): SwarmBoardPost | null {
  if (posts.length === 0) return null;
  if (typeof highlightedSeq === "number" && highlightedSeq > 0) {
    const highlighted = posts.find((p) => p.seq === highlightedSeq);
    if (highlighted) return highlighted;
  }
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i]!;
    if (classifySwarmPost(p)?.kind === "done") return p;
  }
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i]!;
    const sem = classifySwarmPost(p);
    if (sem?.kind === "control_kill" || sem?.kind === "stall") continue;
    if (detectSwarmBriefPost(p).isBrief) continue;
    const agentLower = p.agent.trim().toLowerCase();
    if (agentLower === "gateway-monitor" || /^monitor(?:-\d+)?$/.test(agentLower)) continue;
    return p;
  }
  return posts[posts.length - 1] ?? null;
}

export const SwarmPostQuoteAction = memo(function SwarmPostQuoteAction({
  post,
  onQuote,
}: {
  post: SwarmBoardPost;
  onQuote: (post: SwarmBoardPost) => void;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onQuote(post);
      }}
      aria-label={`引用 #${post.seq} 追问`}
      title={`引用 #${post.seq} 到主输入框继续追问`}
      data-testid={`swarm-quote-post-${post.seq}`}
      className="oc-spring-press inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 py-0.5 text-micro font-medium text-muted outline-none transition-colors hover:bg-accent-soft hover:text-accent focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9 [@media(hover:none)]:px-2"
    >
      <Quote size={11} aria-hidden className="shrink-0" />
      <span>引用 #{post.seq}</span>
    </button>
  );
});
