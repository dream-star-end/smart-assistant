import {
  ArrowLeft,
  CornerDownLeft,
  Delete,
  Home,
  Keyboard,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCcw,
  SendHorizontal,
  Smartphone,
  Sparkles,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Spinner,
  StatusDot,
} from "../ui";
import type { Platform } from "./harmonyVideo";
import {
  type DeviceKey,
  type SimulatorDiagnostics,
  formatElapsed,
} from "./simulatorHelpers";

type OverlayProps = {
  platform: Platform;
  name: string;
  width: number;
  height: number;
  embedded: boolean;
  active: boolean;
  available: boolean;
  hasAuth: boolean;
  status: string;
  notice: string;
  currentStage: string;
  progressPct: number;
  bootElapsedSec: number;
  projectDigest?: string;
  canSendToAiFix: boolean;
  sendingFix: boolean;
  onStart: () => void;
  onRetry: () => void;
  onReturnDemo?: () => void;
  onSendToAiFix?: () => void;
};

export function SimulatorScreenOverlay({
  platform,
  name,
  width,
  height,
  embedded,
  active,
  available,
  hasAuth,
  status,
  notice,
  currentStage,
  progressPct,
  bootElapsedSec,
  projectDigest,
  canSendToAiFix,
  sendingFix,
  onStart,
  onRetry,
  onReturnDemo,
  onSendToAiFix,
}: OverlayProps) {
  const native = platform !== "harmony";
  return (
    <div
      className="flex h-full w-full flex-col items-center justify-center gap-3.5 px-5 text-center text-white"
      style={{
        background: "linear-gradient(180deg, var(--brand-obsidian-top), var(--brand-obsidian-bottom))",
      }}
    >
      <div className="flex size-12 items-center justify-center rounded-2xl bg-white/10 ring-1 ring-white/15">
        {active ? (
          <Spinner />
        ) : (
          <Smartphone size={22} strokeWidth={1.6} className="text-white/80" aria-hidden />
        )}
      </div>
      <div className="space-y-1">
        <p className="text-body font-medium text-white">
          {native ? name : "HarmonyOS 6.0"}
        </p>
        <p className="text-caption text-white/75" role="status">
          {active
            ? `${status}${bootElapsedSec >= 2 ? ` · ${formatElapsed(bootElapsedSec)}` : ""}`
            : embedded && notice
              ? notice
              : available && embedded
                ? "准备就绪"
                : `${width} × ${height}`}
        </p>
        {embedded && !active && platform === "ios" && !available && (
          <p className="text-micro text-white/55">iOS 预览需配置 Mac 节点</p>
        )}
      </div>
      {active && (
        <div className="w-40 space-y-1.5">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full rounded-full bg-accent transition-all duration-500"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          {!native && currentStage === "boot" && (
            <p className="text-caption text-white/55">预热就绪约 15 秒 · 首次冷启动约 1–2 分钟</p>
          )}
        </div>
      )}
      {embedded && !active && (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          {available ? (
            <Button type="button" size="sm" onClick={onStart}>
              <Play size={13} aria-hidden />
              {notice ? "重新连接" : "启动预览"}
            </Button>
          ) : (
            hasAuth &&
            notice && (
              <Button type="button" size="sm" variant="secondary" onClick={onRetry}>
                <RefreshCw size={13} aria-hidden />
                重新检测
              </Button>
            )
          )}
          {canSendToAiFix && onSendToAiFix && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={sendingFix}
              onClick={onSendToAiFix}
            >
              <Sparkles size={13} aria-hidden />
              {sendingFix ? "正在采集…" : "截图/日志发给 AI 修"}
            </Button>
          )}
          {projectDigest && onReturnDemo && !available && (
            <Button type="button" size="sm" variant="secondary" onClick={onReturnDemo}>
              切换演示体验
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

type DockProps = {
  platform: Platform;
  active: boolean;
  touch: boolean;
  busy: boolean;
  fresh: boolean;
  enabled: boolean;
  pending: boolean;
  readyRemainingMs?: number;
  status: string;
  statusTone: "neutral" | "success" | "accent";
  appName?: string;
  shortDigest?: string;
  projectDigest?: string;
  diagnostics: SimulatorDiagnostics | null;
  localLogs: string[];
  showLogs: boolean;
  sendingFix: boolean;
  canSendFix: boolean;
  onBack: () => void;
  onKey: (key: DeviceKey) => void;
  onSendText: (text: string) => Promise<boolean>;
  onSendToAiFix?: () => void;
  onToggleReadOnly: () => void;
  onRetry: () => void;
  onBuildCurrent?: () => void;
  onReturnDemo?: () => void;
  onToggleLogs: () => void;
  onRefreshDiagnostics: () => void;
  onStop: () => void;
};

export function SimulatorDock({
  platform,
  active,
  touch,
  busy,
  fresh,
  enabled,
  pending,
  readyRemainingMs,
  status,
  statusTone,
  appName,
  shortDigest,
  projectDigest,
  diagnostics,
  localLogs,
  showLogs,
  sendingFix,
  canSendFix,
  onBack,
  onKey,
  onSendText,
  onSendToAiFix,
  onToggleReadOnly,
  onRetry,
  onBuildCurrent,
  onReturnDemo,
  onToggleLogs,
  onRefreshDiagnostics,
  onStop,
}: DockProps) {
  const [inputOpen, setInputOpen] = useState(false);
  const [draftText, setDraftText] = useState("");
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!active) setInputOpen(false);
  }, [active]);

  useEffect(() => {
    if (inputOpen) {
      inputRef.current?.focus();
    }
  }, [inputOpen]);

  const submitText = async () => {
    if (!draftText || !touch || composingRef.current) return;
    const ok = await onSendText(draftText);
    if (ok) {
      setDraftText("");
      inputRef.current?.focus();
    }
  };

  const diagLogs = diagnostics?.logs?.filter(Boolean) ?? [];
  const effectiveLogs = diagLogs.length > 0 ? diagLogs : localLogs;
  const hasAnyLogs = effectiveLogs.length > 0 || Boolean(diagnostics?.lastError || diagnostics?.stopReason);

  return (
    <div className="flex w-full max-w-[320px] flex-col gap-2">
      {/* Slim status indicator row */}
      <div className="flex items-center justify-between gap-2 px-1">
        <span
          className="inline-flex min-w-0 items-center gap-1.5 truncate text-caption text-muted"
          role="status"
        >
          <StatusDot tone={statusTone} />
          <span className="truncate">
            {status}
            {readyRemainingMs !== undefined
              ? ` · 剩 ${Math.max(1, Math.ceil(readyRemainingMs / 60000))}m`
              : ""}
          </span>
        </span>
        {appName && (
          <span
            className="max-w-[140px] truncate text-micro text-faint"
            title={shortDigest ? `${appName} (${shortDigest})` : appName}
          >
            {appName}
          </span>
        )}
      </div>

      {/* Compact single-row control dock */}
      <div className="flex items-center justify-between gap-1 rounded-xl border border-border/80 bg-bg/60 px-1.5 py-1">
        <div className="flex items-center gap-0.5">
          <IconButton
            type="button"
            size="sm"
            disabled={!touch}
            onClick={onBack}
            aria-label={platform === "ios" ? "左缘返回" : "返回"}
            title={platform === "ios" ? "左缘返回" : "返回"}
          >
            <ArrowLeft size={15} strokeWidth={1.75} aria-hidden />
          </IconButton>

          <IconButton
            type="button"
            size="sm"
            disabled={!touch}
            onClick={() => onKey("home")}
            aria-label="主页"
            title="回到主页"
          >
            <Home size={15} strokeWidth={1.75} aria-hidden />
          </IconButton>

          <IconButton
            type="button"
            size="sm"
            disabled={!touch}
            onClick={() => onKey("relaunch")}
            aria-label="重启应用"
            title="重启应用"
          >
            <RotateCcw size={14} strokeWidth={1.75} aria-hidden />
          </IconButton>

          <IconButton
            type="button"
            size="sm"
            disabled={!touch}
            aria-pressed={inputOpen}
            aria-label="输入文字"
            title="键盘输入文字"
            className={inputOpen ? "bg-accent-soft text-accent" : undefined}
            onClick={() => setInputOpen((v) => !v)}
          >
            <Keyboard size={15} strokeWidth={1.75} aria-hidden />
          </IconButton>
        </div>

        <div className="flex items-center gap-1">
          {onSendToAiFix && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!canSendFix || sendingFix}
              onClick={onSendToAiFix}
              aria-label="发给 AI 修"
              title="截图并附运行日志发给 AI 排查修复"
              className="h-7 gap-1 px-2 text-caption"
            >
              <Sparkles size={13} strokeWidth={1.75} aria-hidden />
              <span>{sendingFix ? "采集中…" : "发给 AI 修"}</span>
            </Button>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton type="button" size="sm" aria-label="更多设备操作" title="更多操作">
                <MoreHorizontal size={15} strokeWidth={1.75} aria-hidden />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel
                className="font-normal text-caption text-muted"
                title={shortDigest ? `构建标识 ${shortDigest}` : undefined}
              >
                <span className="block truncate font-medium text-fg">
                  {appName || (projectDigest ? "当前项目应用" : "内置演示应用")}
                </span>
                {shortDigest && (
                  <span className="block text-micro text-faint">版本 {shortDigest.slice(0, 8)}</span>
                )}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              {active && (
                <DropdownMenuItem
                  disabled={busy || (!enabled && !fresh) || pending}
                  onSelect={onToggleReadOnly}
                >
                  {enabled ? "切回只读" : "启用操作"}
                </DropdownMenuItem>
              )}
              {onBuildCurrent && (
                <DropdownMenuItem onSelect={onBuildCurrent}>
                  {active || projectDigest ? "重新构建当前项目" : "构建当前项目"}
                </DropdownMenuItem>
              )}
              {!active && (
                <DropdownMenuItem onSelect={onRetry}>重新检测设备</DropdownMenuItem>
              )}
              {!active && projectDigest && onReturnDemo && (
                <DropdownMenuItem onSelect={onReturnDemo}>切换演示体验</DropdownMenuItem>
              )}
              {(active || hasAnyLogs) && (
                <DropdownMenuItem onSelect={onToggleLogs}>
                  {showLogs ? "隐藏运行日志" : "查看运行日志"}
                </DropdownMenuItem>
              )}
              {active && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={onStop}>结束并释放</DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Collapsible compact text input bar (supports Chinese IME & paste) */}
      {inputOpen && active && (
        <div
          className="flex items-center gap-1 rounded-xl border border-border bg-surface px-2 py-1.5 shadow-soft"
          data-testid="simulator-text-input-bar"
        >
          <input
            ref={inputRef}
            type="text"
            value={draftText}
            disabled={!touch}
            placeholder="输入文字或粘贴，回车发送到设备…"
            aria-label="向模拟器输入文字"
            onChange={(e) => setDraftText(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter" && !composingRef.current && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submitText();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setInputOpen(false);
              }
            }}
            className="h-7 min-w-0 flex-1 bg-transparent text-caption text-fg outline-none placeholder:text-faint"
          />
          <IconButton
            type="button"
            size="sm"
            disabled={!touch || !draftText}
            onClick={() => void submitText()}
            aria-label="发送文字"
            title="发送文字"
          >
            <SendHorizontal size={13} strokeWidth={1.75} aria-hidden />
          </IconButton>
          <IconButton
            type="button"
            size="sm"
            disabled={!touch}
            onClick={() => onKey("backspace")}
            aria-label="退格"
            title="发送退格键"
          >
            <Delete size={13} strokeWidth={1.75} aria-hidden />
          </IconButton>
          <IconButton
            type="button"
            size="sm"
            disabled={!touch}
            onClick={() => onKey("enter")}
            aria-label="回车"
            title="发送回车键"
          >
            <CornerDownLeft size={13} strokeWidth={1.75} aria-hidden />
          </IconButton>
        </div>
      )}

      {/* Runtime / diagnostics logs panel */}
      {showLogs && (
        <div
          className="w-full rounded-xl border border-border bg-bg/60 px-3 py-2 text-caption text-muted"
          data-testid="simulator-logs-panel"
        >
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="font-medium text-fg">
              {diagLogs.length > 0 ? "运行日志" : "连接记录"}
            </span>
            {active && (
              <button
                type="button"
                onClick={onRefreshDiagnostics}
                className="text-micro text-accent hover:underline"
              >
                刷新
              </button>
            )}
          </div>
          {diagnostics?.lastError && (
            <p className="mb-1 break-words font-medium text-warning-fg">{diagnostics.lastError}</p>
          )}
          {effectiveLogs.length > 0 ? (
            <ol className="max-h-36 space-y-0.5 overflow-y-auto font-mono text-micro">
              {effectiveLogs.slice(-16).map((event, index) => (
                <li key={index} className="break-all">
                  {event}
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-micro text-faint">暂无日志记录</p>
          )}
        </div>
      )}
    </div>
  );
}
