import { AlertTriangle } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import {
  boundedRenderErrorLocation,
  reportClientFriction,
  sessionIdFromPathname,
} from "../lib/clientFriction";

type Props = { children: ReactNode; onRetry?: () => void; resetKey?: string };
type State = { failed: boolean; autoRetryUsed: boolean };

const REACT_UPDATE_DEPTH_ERROR_CODE = "185";

function isUpdateDepthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes(`Minified React error #${REACT_UPDATE_DEPTH_ERROR_CODE}`) || message.includes("Maximum update depth");
}

/** Last-resort list boundary. Per-message MessageBoundary still owns single-row faults. */
export class SessionTimelineBoundary extends Component<Props, State> {
  state: State = { failed: false, autoRetryUsed: false };
  private autoRetryTimer: number | null = null;

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("[SessionTimelineBoundary] 会话时间线渲染失败", error, info.componentStack);
    const errorLocation = boundedRenderErrorLocation(error, info.componentStack);
    const sessionId =
      this.props.resetKey && this.props.resetKey !== "none"
        ? this.props.resetKey
        : sessionIdFromPathname(typeof window !== "undefined" ? window.location.pathname : undefined);
    reportClientFriction({
      surface: "chat",
      stage: "timeline_render",
      code: isUpdateDepthError(error) ? "REACT_UPDATE_DEPTH_185" : "TIMELINE_RENDER_ERROR",
      attempts: this.state.autoRetryUsed ? 2 : 1,
      ...(sessionId ? { sessionId } : {}),
      ...errorLocation,
    });
    // React #185 used to come from the virtualizer lifecycle. One deferred remount
    // remains safe if a future renderer loop appears; persistent faults stop after
    // this single attempt and keep the ordinary manual Retry.
    if (!isUpdateDepthError(error) || this.state.autoRetryUsed) return;
    this.setState({ autoRetryUsed: true });
    this.autoRetryTimer = window.setTimeout(() => {
      this.autoRetryTimer = null;
      this.props.onRetry?.();
      this.setState({ failed: false });
    }, 0);
  }

  componentDidUpdate(prevProps: Props) {
    if (this.props.resetKey !== prevProps.resetKey && (this.state.failed || this.state.autoRetryUsed)) {
      this.setState({ failed: false, autoRetryUsed: false });
    }
  }

  componentWillUnmount() {
    if (this.autoRetryTimer !== null) window.clearTimeout(this.autoRetryTimer);
  }

  render() {
    if (this.state.failed) {
      return (
        <div
          className="mx-auto flex max-w-3xl flex-col items-center gap-3 px-5 py-12 text-center"
          data-testid="timeline-fatal-error"
        >
          <AlertTriangle size={18} className="text-warning" aria-hidden="true" />
          <p className="text-sm text-muted">会话内容渲染失败</p>
          {this.props.onRetry && (
            <button
              type="button"
              className="rounded-full bg-hover px-3 py-1.5 text-xs text-fg"
              onClick={() => {
                this.setState({ failed: false });
                this.props.onRetry?.();
              }}
            >
              重新加载
            </button>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}
