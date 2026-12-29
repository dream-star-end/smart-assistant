/**
 * per-message 错误边界。
 *
 * web-react 此前唯一的 boundary 是 Markdown 的 lazy-chunk 兜底,消息树裸挂——任何一条
 * 消息/工具卡渲染抛异常都会让 React 卸载整棵树(整页白屏)。工具卡归一化引入了大量
 * 解析面,这里给**每条消息**包一层:坏消息降级为一行紧凑占位,相邻消息不受影响。
 *
 * 自愈:componentDidCatch 记录出错时刻的渲染签名(sig),之后签名变化(新数据到达,
 * 常见于流式坏中间态被补全)时自动重试子树;签名不变(真正的坏数据)则维持占位,
 * 不反复抛错刷屏。
 *
 * 放置层级:MessageList 的 map 循环里、MessageRenderer(memo)的**外层**——boundary
 * 每帧重渲只是透传 children 元素,memo 的 sig 比较仍在 MessageRenderer 上生效,不破坏
 * 既有防闪/性能结构。
 */
import { AlertTriangle, Check, Copy, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, Fragment, type ReactNode } from "react";

type Props = { messageId: string; sig: string; rawText?: string; children: ReactNode };
type State = { failed: boolean; failedSig: string | null; retryKey: number; copied: boolean };

export class MessageBoundary extends Component<Props, State> {
  state: State = { failed: false, failedSig: null, retryKey: 0, copied: false };
  private copyTimer: number | null = null;

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    // 出错后内容签名变化 → 清除失败态重试渲染(流式中间态自愈);未变则维持占位。
    if (state.failed && state.failedSig !== null && state.failedSig !== props.sig) {
      return { failed: false, failedSig: null };
    }
    return null;
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(
      `[MessageBoundary] 消息渲染失败 id=${this.props.messageId}`,
      error,
      info.componentStack,
    );
    this.setState({ failedSig: this.props.sig });
  }

  componentWillUnmount() {
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private handleRetry = () => {
    this.setState((prev) => ({
      failed: false,
      failedSig: null,
      retryKey: prev.retryKey + 1,
    }));
  };

  private handleCopyRaw = async () => {
    const text = this.props.rawText?.trim();
    if (!text) return;
    try {
      await navigator.clipboard?.writeText(text);
      this.setState({ copied: true });
      if (this.copyTimer !== null) window.clearTimeout(this.copyTimer);
      this.copyTimer = window.setTimeout(() => {
        this.copyTimer = null;
        this.setState({ copied: false });
      }, 2000);
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  };

  render() {
    if (this.state.failed) {
      const hasRaw = Boolean(this.props.rawText?.trim());
      // 紧凑占位行:沿用消息卡的 border/surface token(暗色主题自适配),提供重试与复制原文出口。
      return (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3.5 py-2 text-meta text-muted"
        >
          <span className="inline-flex items-center gap-2">
            <AlertTriangle size={13} className="shrink-0 text-warning" aria-hidden="true" />
            <span>该条内容暂时无法显示</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <button
              type="button"
              onClick={this.handleRetry}
              className="oc-btn-tactile inline-flex min-h-7 items-center gap-1 rounded-full border border-border bg-bg px-2.5 py-0.5 text-caption font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <RotateCcw size={11} aria-hidden="true" />
              重试渲染
            </button>
            {hasRaw && (
              <button
                type="button"
                onClick={() => void this.handleCopyRaw()}
                className="oc-btn-tactile inline-flex min-h-7 items-center gap-1 rounded-full border border-border bg-bg px-2.5 py-0.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                {this.state.copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                {this.state.copied ? "已复制" : "复制原文"}
              </button>
            )}
          </span>
        </div>
      );
    }
    return <Fragment key={this.state.retryKey}>{this.props.children}</Fragment>;
  }
}
