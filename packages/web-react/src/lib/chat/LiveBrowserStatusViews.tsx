import { userFacingError } from "../userErrorView";
import {
  ArrowUpRight,
  Compass,
  Globe,
  Keyboard,
  Link2,
  MessageSquare,
  RotateCw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { type FormEvent, useId, useRef, useState } from "react";
import { Spinner } from "../../components/ui";
import { isBrowserInstruction } from "./browserIntent";

const QUICK_PRESETS = [
  { label: "必应搜索", icon: Search, tint: "text-accent", url: "https://www.bing.com" },
  { label: "维基百科", icon: Globe, tint: "text-info", url: "https://zh.wikipedia.org" },
  { label: "知乎", icon: Compass, tint: "text-fg", url: "https://www.zhihu.com" },
] as const;

const QUICK_KEYS = [
  { label: "Enter", key: "Enter" },
  { label: "Tab", key: "Tab" },
  { label: "退格", key: "Backspace" },
  { label: "上翻", key: "PageUp" },
  { label: "下翻", key: "PageDown" },
  { label: "Esc", key: "Escape" },
] as const;

export function LiveBrowserLoadingView() {
  return (
    <div className="lb-root" data-testid="live-browser-loading">
      <div className="lb-idle-surface relative flex flex-col items-center text-center gap-2.5 overflow-hidden oc-surface-card">
        <span className="lb-idle-icon oc-icon-badge oc-icon-badge-accent" aria-hidden>
          <Spinner size={18} />
        </span>
        <h3 className="lb-idle-title">云端实时浏览器</h3>
        <p className="lb-idle-desc">正在连接…</p>
      </div>
    </div>
  );
}

export function LiveBrowserUnavailableView({
  reason,
  onRetry,
}: {
  reason?: string;
  onRetry: () => void;
}) {
  const customReason = reason && reason !== "unavailable" ? reason : null;
  return (
    <div className="lb-root" data-testid="live-browser-unavailable">
      <div className="lb-idle-surface relative flex flex-col items-center text-center gap-2.5 overflow-hidden oc-surface-card" data-tone="warning">
        <span className="lb-idle-icon oc-icon-badge oc-icon-badge-warning" aria-hidden>
          <ShieldAlert size={18} />
        </span>
        <h3 className="lb-idle-title">当前环境未启用云端浏览器</h3>
        <p className="lb-idle-desc">
          {customReason
            ? `${customReason}（将自动重试，历史画面可在「步骤记录」查看）`
            : "将自动重试。你仍可在「步骤记录」查看历史画面。"}
        </p>
        <button
          type="button"
          className="lb-preset-chip inline-flex items-center rounded-full oc-btn-tactile oc-btn-secondary-craft"
          data-testid="live-browser-retry-available"
          onClick={onRetry}
        >
          <RotateCw size={12} aria-hidden />
          重新检测
        </button>
      </div>
    </div>
  );
}

export function LiveBrowserConnectErrorView({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => void;
}) {
  return (
    <div className="lb-root" data-testid="live-browser-connect-error">
      <div className="lb-idle-surface relative flex flex-col items-center text-center gap-2.5 overflow-hidden oc-surface-card" data-tone="warning">
        <span className="lb-idle-icon oc-icon-badge oc-icon-badge-danger" aria-hidden>
          <ShieldAlert size={18} />
        </span>
        <h3 className="lb-idle-title">云端浏览器连接失败</h3>
        <p className="lb-idle-desc">{userFacingError(error, "暂时无法连接云端浏览器，请稍后重试。")}</p>
        <button
          type="button"
          className="lb-preset-chip inline-flex items-center rounded-full oc-btn-tactile oc-btn-secondary-craft"
          data-testid="live-browser-connect-retry"
          onClick={onRetry}
        >
          <RotateCw size={12} aria-hidden />
          立即重试
        </button>
      </div>
    </div>
  );
}

export function LiveBrowserErrorBanner({
  error,
  retryable = true,
  onRetry,
  onDismiss,
}: {
  error: string;
  retryable?: boolean;
  onRetry?: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="lb-error-banner flex items-center justify-between gap-2 oc-callout oc-callout-danger" role="alert" data-testid="live-browser-error">
      <span>{userFacingError(error, "浏览器操作未完成，请检查当前页面。")}</span>
      <div className="lb-error-actions inline-flex items-center gap-1.5 shrink-0">
        {retryable && onRetry && (
          <button
            type="button"
            className="lb-error-retry whitespace-nowrap oc-btn-tactile oc-btn-secondary-craft"
            data-testid="live-browser-error-retry"
            onClick={onRetry}
          >
            立即重试
          </button>
        )}
        <button type="button" className="lb-error-close inline-flex items-center justify-center shrink-0" aria-label="关闭提示" onClick={onDismiss}>
          <X size={13} />
        </button>
      </div>
    </div>
  );
}

function extractSuggestedHost(rawUrl?: string): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.host || null;
  } catch {
    if (!trimmed.includes(":") && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(\/|$)/.test(trimmed)) {
      try {
        return new URL(`https://${trimmed}`).host || null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** A small, theme-aware globe. No site assets or remote favicon requests. */
function BrowserOrbit() {
  const id = useId();
  return (
    <svg viewBox="0 0 158 104" width="31%" className="shrink-0 text-accent" aria-hidden="true" fill="none">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0.8" y2="1">
          <stop stopColor="currentColor" stopOpacity=".02" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".2" />
        </linearGradient>
      </defs>
      <g transform="rotate(-17 83 52)" stroke="currentColor">
        <circle cx="83" cy="52" r="38" fill={`url(#${id})`} strokeOpacity=".48" />
        <g strokeOpacity=".32">
          <ellipse cx="83" cy="52" rx="19" ry="38" />
          <path d="M45 52h76M83 14v76M50 33q33 13 66 0M50 71q33-13 66 0" />
        </g>
        <path d="M47 40C-6 46 7 75 93 65S167 31 118 39" strokeWidth="1.5" strokeLinecap="round" strokeDasharray="2 4" opacity=".75" />
        <circle cx="31" cy="64" r="3" fill="currentColor" />
      </g>
      <path fill="currentColor" d="M35 14q.8 7.8 8 8-7.2.6-8 8-.6-7.4-8-8 7.4-.2 8-8M132 8q.4 5.6 6 6-5.6.4-6 6-.4-5.6-6-6 5.6-.4 6-6M53 85q.4 5 5 5-4.6.4-5 5-.4-4.6-5-5 4.6 0 5-5" />
      <path d="m101 55 33 13-14 5-5 14Z" fill="currentColor" stroke="var(--surface)" strokeWidth="6" strokeLinejoin="round" />
      <path d="m101 55 33 13-14 5-5 14Z" fill="currentColor" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" />
    </svg>
  );
}

export interface LiveBrowserIdleViewProps {
  error: string | null;
  errorRetryable?: boolean;
  launchUrl: string;
  busy: boolean;
  lockedByAssistant: boolean;
  suggestedUrl?: string;
  onLaunchUrlChange: (url: string) => void;
  onLaunchSubmit: (e: FormEvent) => void;
  onSelectPreset: (url: string) => void;
  onAskAgent?: (url: string) => void;
  onRetry: () => void;
  onDismissError: () => void;
}

export function LiveBrowserIdleView({
  error,
  errorRetryable = true,
  launchUrl,
  busy,
  lockedByAssistant,
  suggestedUrl,
  onLaunchUrlChange,
  onLaunchSubmit,
  onSelectPreset,
  onAskAgent,
  onRetry,
  onDismissError,
}: LiveBrowserIdleViewProps) {
  const trimmedSuggestedUrl = suggestedUrl?.trim() ?? "";
  const suggestedHost = extractSuggestedHost(trimmedSuggestedUrl);
  const value = launchUrl.trim();
  const showSuggestion = !value && Boolean(suggestedHost);
  const target = showSuggestion ? trimmedSuggestedUrl : value;
  const isInstruction = Boolean(onAskAgent && isBrowserInstruction(value));
  const askHost = isInstruction ? null : extractSuggestedHost(target);
  const locked = busy || lockedByAssistant;
  // Pressing Enter on a typed address opens it directly in the cloud browser, never silently sending it to chat.
  const askOnEnter = Boolean(onAskAgent && (isInstruction || !value));

  return (
    <div className="lb-root" data-testid="live-browser-idle">
      {error && (
        <LiveBrowserErrorBanner
          error={error}
          retryable={errorRetryable}
          onRetry={onRetry}
          onDismiss={onDismissError}
        />
      )}
      <div className="lb-home mx-auto w-full">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="lb-question font-semibold">{onAskAgent ? "想浏览什么？" : "云端浏览器"}</h3>
            <p className="mt-1.5 text-meta text-faint">
              {onAskAgent ? "助手代你浏览，随时可接管。" : "输入网址或选择常用网站。"}
            </p>
          </div>
          <BrowserOrbit />
        </div>

        <form
          className="lb-composer oc-surface-card flex flex-col gap-3"
          onSubmit={(e) => {
            if (!locked && !askOnEnter && value) return onLaunchSubmit(e);
            e.preventDefault();
            if (locked) return;
            if (askOnEnter) onAskAgent?.(target);
            else if (showSuggestion) onSelectPreset(target);
          }}
        >
          <input
            type="text"
            value={launchUrl}
            disabled={lockedByAssistant}
            onChange={(e) => onLaunchUrlChange(e.target.value)}
            placeholder={onAskAgent ? "描述任务，或粘贴网址" : "输入网址，例如 arxiv.org"}
            aria-label={onAskAgent ? "网址或浏览任务" : "启动网址"}
            autoComplete="off"
            enterKeyHint={askOnEnter ? "send" : "go"}
            onKeyDown={(e) => { if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault(); }}
            className="lb-task w-full min-w-0 text-section"
            data-testid="live-browser-launch-input"
          />
          <div className="flex items-center justify-between gap-2">
            {showSuggestion ? (
              <button
                type={onAskAgent ? "button" : "submit"}
                disabled={locked}
                className="lb-suggested-open inline-flex min-w-0 items-center gap-1.5 rounded-md text-meta oc-btn-tactile"
                data-testid="live-browser-suggested-open"
                title={`直接打开对话中的链接：${target}`}
                aria-label={`直接打开 ${suggestedHost}`}
                onClick={onAskAgent ? () => onSelectPreset(target) : undefined}
              >
                <Link2 size={14} className="shrink-0" aria-hidden />
                <span className="truncate" data-testid="live-browser-suggested-url">{suggestedHost}</span>
                <ArrowUpRight size={13} className="shrink-0" aria-hidden />
              </button>
            ) : onAskAgent && (!value || isInstruction) ? (
              <span className="inline-flex items-center gap-1.5 px-1.5 text-meta text-faint">
                <MessageSquare size={14} aria-hidden />
                结合当前对话
              </span>
            ) : (
              <button
                type="submit"
                disabled={locked || !value}
                className={onAskAgent
                  ? "lb-suggested-open inline-flex items-center gap-1 rounded-md text-meta oc-btn-tactile"
                  : "lb-launch-btn ml-auto inline-flex items-center gap-1.5 oc-btn-tactile oc-btn-primary-craft"}
                data-testid="live-browser-launch-btn"
              >
                {busy ? <Spinner size={14} /> : <ArrowUpRight size={14} aria-hidden />}
                直接打开
              </button>
            )}
            {onAskAgent && (
              <button
                type={askOnEnter ? "submit" : "button"}
                disabled={locked}
                className="lb-ask-agent-btn inline-flex items-center justify-center gap-1.5 shrink-0 whitespace-nowrap oc-btn-tactile oc-btn-primary-craft"
                data-testid="live-browser-ask-agent-btn"
                aria-label={askHost ? `交给助手打开 ${askHost}` : isInstruction ? "交给助手处理" : "交给助手继续当前浏览任务"}
                title={askHost ? `让助手打开 ${askHost} 并概括重点` : value ? "让助手处理这项任务" : "让助手继续当前浏览任务"}
                onClick={askOnEnter ? undefined : () => onAskAgent(target)}
              >
                {busy ? <Spinner size={14} /> : <Sparkles size={14} aria-hidden />}
                交给助手
              </button>
            )}
          </div>
        </form>

        <fieldset className="lb-sites flex flex-wrap justify-center" aria-label="快捷访问">
          {QUICK_PRESETS.map(({ url, icon: Icon, label, tint }) => (
            <button
              key={url}
              type="button"
              title={`直接打开 ${label}`}
              disabled={locked}
              className="lb-preset-chip inline-flex items-center justify-center rounded-md oc-btn-tactile"
              onClick={() => onSelectPreset(url)}
            >
              <Icon size={16} className={tint} aria-hidden />
              {label}
            </button>
          ))}
        </fieldset>
      </div>
    </div>
  );
}

export function LiveBrowserTakeoverDock({
  typeDraft,
  busy,
  onTypeDraftChange,
  onSendText,
  onPressQuickKey,
}: {
  typeDraft: string;
  busy: boolean;
  onTypeDraftChange: (v: string) => void;
  onSendText: (submit: boolean) => void;
  onPressQuickKey: (key: string) => void;
}) {
  const composingRef = useRef(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const keysId = useId();
  return (
    <div className="lb-takeover-dock flex flex-col gap-1.5" data-testid="live-browser-takeover-dock">
      <form
        className="lb-type-form flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (composingRef.current || busy || !typeDraft) return;
          // OCV5-1291 安全不变量：普通回车仅向焦点输入框输入文本，绝不误触网页表单提交。
          onSendText(false);
        }}
      >
        <button
          type="button"
          className="lb-icon-btn oc-btn-tactile"
          aria-expanded={keysOpen}
          aria-controls={keysId}
          aria-label="快捷按键"
          title="快捷按键"
          onClick={() => setKeysOpen((open) => !open)}
        >
          <Keyboard size={17} aria-hidden />
        </button>
        <input
          type="text"
          value={typeDraft}
          onChange={(e) => onTypeDraftChange(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (composingRef.current || e.nativeEvent.isComposing)) {
              e.preventDefault();
            }
          }}
          placeholder="输入文字（回车仅填入，点击发送提交）"
          autoComplete="off"
          aria-describedby={`${keysId}-help`}
          aria-label="向云端浏览器输入普通文本"
          className="lb-type-input flex-auto min-w-0"
          data-testid="live-browser-type-input"
        />
        <button
          type="button"
          disabled={busy || !typeDraft}
          className="lb-type-btn inline-flex items-center justify-center gap-1 shrink-0 whitespace-nowrap oc-btn-tactile oc-btn-primary-craft"
          data-primary="true"
          title="输入文字并按回车提交"
          aria-label="发送"
          data-testid="live-browser-type-submit"
          onClick={() => {
            if (composingRef.current || busy || !typeDraft) return;
            onSendText(true);
          }}
        >
          <Send size={12} aria-hidden />
          发送
        </button>
      </form>
      <div id={keysId} hidden={!keysOpen}>
        <fieldset className="lb-keys-row flex flex-wrap gap-1" aria-label="发送按键到网页">
          <button
            type="button"
            disabled={busy || !typeDraft}
            className="lb-key-chip oc-btn-tactile"
            title="仅填入焦点输入框，不按回车提交"
            data-testid="live-browser-type-send"
            onClick={() => onSendText(false)}
          >
            仅填入不提交
          </button>
          {QUICK_KEYS.map((item) => (
            <button
              key={item.key}
              type="button"
              disabled={busy}
              className="lb-key-chip flex-1 oc-btn-tactile"
              onClick={() => onPressQuickKey(item.key)}
            >
              {item.label}
            </button>
          ))}
        </fieldset>
      </div>
      <span id={`${keysId}-help`} className="lb-type-hint">回车直接发送 · 敏感信息请在网页填写</span>
    </div>
  );
}
