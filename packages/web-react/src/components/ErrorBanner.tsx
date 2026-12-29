import { AlertTriangle, RotateCcw, X } from "lucide-react";
import { useDeveloperMode } from "../lib/developerMode";
import { diagnosticErrorText, userFacingError } from "../lib/userErrorView";
import { ErrorTechDetails } from "./ErrorTechDetails";
import { Button, IconButton } from "./ui";

/** 一次失败的对话发送：错误文案、可选追踪号、用于重试的原文。 */
export type ChatError = { message: string; requestId?: string; retryText: string };

const MODEL_ERROR_RE =
  /模型|model|quota|额度|积分|余额|限流|rate[\s_-]?limit|overloaded|繁忙|拥挤|context|上下文|token|不支持|unsupported|unavailable|不可用|容量|capacity|429|503|529|provider|upstream/i;
const NETWORK_ERROR_RE =
  /网络|断网|连接(?:中断|失败|不可用|超时)|failed to fetch|fetch failed|network request failed|offline|websocket|\bws\b/i;

/** 仅在错误确实与模型/限流/上下文/上游容量相关时建议切换模型，避免断网等场景误导。 */
export function isModelRelatedError(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (NETWORK_ERROR_RE.test(trimmed) && !/模型|model/i.test(trimmed)) return false;
  return MODEL_ERROR_RE.test(trimmed);
}

/**
 * 聊天错误卡片：清晰的失败提示 + 一键重试。追踪号与脱敏诊断文本收在「技术详情」里，
 * 展开后可复制，普通模式默认折叠，开发者模式默认展开便于排障。
 */
export function ErrorBanner({
  error,
  onRetry,
  onDismiss,
  onSwitchModel,
}: {
  error: ChatError;
  onRetry: () => void;
  onDismiss: () => void;
  onSwitchModel?: () => void;
}) {
  const [developerMode] = useDeveloperMode();
  const displayMessage = userFacingError(error.message, "消息未能发送，请稍后再试。");
  const diag = diagnosticErrorText(error.message);
  const techParts: string[] = [];
  if (error.requestId) techParts.push(`追踪号：${error.requestId}`);
  if (diag && diag !== displayMessage) techParts.push(`诊断信息：${diag}`);
  const techText = techParts.join("\n");

  const hasRetryText = error.retryText.trim().length > 0;
  const showSwitchModel = Boolean(onSwitchModel) && isModelRelatedError(error.message);

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-tone="danger"
      className="oc-callout oc-callout-danger mx-auto mb-2 flex max-w-3xl flex-wrap items-start gap-3 rounded-xl px-4 py-3 sm:flex-nowrap animate-in"
    >
      <span className="oc-icon-badge oc-icon-badge-danger mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg">
        <AlertTriangle size={14} strokeWidth={1.75} />
      </span>
      <div className="min-w-0 flex-1 basis-[calc(100%_-_2.5rem)] sm:basis-auto">
        <p className="text-body font-semibold text-fg">发送失败</p>
        <p className="mt-0.5 break-words text-body text-muted">{displayMessage}</p>
        {!hasRetryText && (
          <p className="mt-1 text-caption text-faint">纯附件消息需在输入框重新选择附件后再发送。</p>
        )}
        {techText && <ErrorTechDetails collapsible defaultOpen={developerMode} text={techText} />}
      </div>
      <div className="flex w-full shrink-0 items-center justify-end gap-1.5 sm:w-auto">
        {hasRetryText && (
          <Button
            variant="secondary"
            size="sm"
            onClick={onRetry}
            aria-label="重新发送"
            className="oc-btn-tactile oc-btn-secondary-craft text-accent [@media(hover:none)]:h-11"
          >
            <RotateCcw size={13} strokeWidth={1.75} /> 重新发送
          </Button>
        )}
        {showSwitchModel && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onSwitchModel}
            aria-label="切换模型"
            className="oc-btn-tactile text-accent [@media(hover:none)]:h-11"
          >
            切换模型
          </Button>
        )}
        <IconButton
          variant="muted"
          size="sm"
          shape="square"
          onClick={onDismiss}
          aria-label="关闭错误提示"
          className="oc-btn-tactile [@media(hover:none)]:size-11"
        >
          <X size={15} strokeWidth={1.75} />
        </IconButton>
      </div>
    </div>
  );
}
