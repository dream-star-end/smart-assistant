import { Check, ChevronDown, Cloud, Loader2, Monitor } from "lucide-react";
import { type KeyboardEvent, type RefObject, useRef, useState } from "react";
import { useClientEnv } from "../hooks/useClientEnv";
import { useDesktopExecutionEnv } from "../hooks/useDesktopExecutionEnv";
import { apiErrorMessage } from "../lib/api";
import { triggerDesktopShellAction } from "../lib/desktopClientEnv";
import { type ExecutionEnv, isRemotePoolModel } from "../lib/modelExecutionEnv";
import type { AuthSession, PublicModel } from "../lib/types";
import { cn } from "../lib/utils";
import { Badge, Button, Popover, PopoverContent, PopoverTrigger, useToast } from "./ui";

const COMPOSER_TOUCH_HIT_SLOP_CLASS =
  "relative [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-1 [@media(hover:none)]:before:content-['']";

export interface ExecutionEnvSwitchProps {
  auth: AuthSession | null;
  disabled?: boolean;
  /** 当前已选模型（用于在切本机且需自动适配模型时避免重复弹双 toast）。 */
  currentModel?: PublicModel | null;
  /** 全量可见模型（用于判断本机模式是否有远程服务池模型可回落）。 */
  models?: readonly PublicModel[];
  /** 切换成功后回调（如触发对话 WS 重连）。 */
  onSwitched?: (next: ExecutionEnv) => void;
  className?: string;
}

function SelectedCheckMark() {
  return (
    <span
      aria-hidden
      className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent"
    >
      <Check size={11} strokeWidth={2.5} />
    </span>
  );
}

function UnpairedDesktopEnvCard({
  killSwitch,
  onEnableLocalHost,
}: {
  killSwitch: boolean;
  onEnableLocalHost: () => void;
}) {
  return (
    <div
      data-testid="execution-env-option-desktop"
      className="rounded-lg border border-border/75 bg-bg/55 px-2.5 py-2.5"
    >
      <div className="flex items-start gap-2.5">
        <span aria-hidden className="oc-icon-badge mt-0.5 size-7 shrink-0 rounded-md">
          <Monitor size={14} strokeWidth={1.8} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-body font-medium text-fg">本机桌面（当前电脑）</span>
            <Badge tone="neutral" size="sm">
              未启用
            </Badge>
          </div>
          <p className="mt-0.5 text-caption leading-relaxed text-muted">
            直接在本机工作区运行工具 · 仅可用远程服务池模型
          </p>
          {killSwitch ? (
            <p
              data-testid="execution-env-killswitch-note"
              className="mt-1.5 text-caption leading-relaxed text-warning"
            >
              本机模式临时维护中，当前已自动切换至云端容器。
            </p>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              shape="pill"
              data-testid="execution-env-enable-local-host"
              className="mt-2 h-8 px-3 text-caption font-medium"
              onClick={onEnableLocalHost}
            >
              启用本机执行环境
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function PairedDesktopEnvOption({
  optionRef,
  selected,
  disabled,
  hasDevice,
  online,
  deviceName,
  killSwitch,
  onSelect,
  onKeyDown,
}: {
  optionRef: RefObject<HTMLButtonElement | null>;
  selected: boolean;
  disabled: boolean;
  hasDevice: boolean;
  online: boolean;
  deviceName: string;
  killSwitch: boolean;
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      ref={optionRef}
      type="button"
      role="radio"
      aria-checked={selected}
      data-testid="execution-env-option-desktop"
      disabled={disabled}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      className={cn(
        "oc-spring-press group flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55",
        selected
          ? "border-accent/30 bg-accent-soft/45 dark:bg-accent-soft/30"
          : "border-transparent hover:border-border/80 hover:bg-hover/70",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "oc-icon-badge mt-0.5 size-7 shrink-0 rounded-md",
          selected && "oc-icon-badge-accent",
        )}
      >
        <Monitor size={14} strokeWidth={1.8} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-body font-medium text-fg">
              本机桌面（{deviceName}）
            </span>
            {hasDevice && (
              <Badge
                tone={online ? "success" : "warning"}
                size="sm"
                data-testid="execution-env-desktop-badge"
              >
                {online ? "在线" : "离线"}
              </Badge>
            )}
          </div>
          {selected && <SelectedCheckMark />}
        </div>
        <p className="mt-0.5 text-caption leading-relaxed text-muted">
          直接在本机工作区运行工具 · 仅可用远程服务池模型
        </p>
        {killSwitch && (
          <p
            data-testid="execution-env-killswitch-note"
            className="mt-1 text-caption leading-relaxed text-warning"
          >
            本机模式临时维护中，当前已自动切换至云端容器。
          </p>
        )}
        {!killSwitch && hasDevice && !online && (
          <p className="mt-1 text-caption leading-relaxed text-warning">
            设备离线，请先恢复连接，或使用云端容器。
          </p>
        )}
      </div>
    </button>
  );
}

function CloudEnvOption({
  optionRef,
  selected,
  disabled,
  onSelect,
  onKeyDown,
}: {
  optionRef: RefObject<HTMLButtonElement | null>;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      ref={optionRef}
      type="button"
      role="radio"
      aria-checked={selected}
      data-testid="execution-env-option-cloud"
      disabled={disabled}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      className={cn(
        "oc-spring-press group flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55",
        selected
          ? "border-accent/30 bg-accent-soft/45 dark:bg-accent-soft/30"
          : "border-transparent hover:border-border/80 hover:bg-hover/70",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "oc-icon-badge mt-0.5 size-7 shrink-0 rounded-md",
          selected && "oc-icon-badge-accent",
        )}
      >
        <Cloud size={14} strokeWidth={1.8} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-body font-medium text-fg">云端容器</span>
          {selected && <SelectedCheckMark />}
        </div>
        <p className="mt-0.5 text-caption leading-relaxed text-muted">
          在云端隔离容器执行 · 可用全部模型
        </p>
      </div>
    </button>
  );
}

function resolveSwitchSuccessToast(
  mode: ExecutionEnv,
  currentModel: PublicModel | null | undefined,
  models: readonly PublicModel[] | undefined,
): { text: string; tone: "success" | "info" } | null {
  if (mode === "cloud") {
    return { text: "已切换至云端容器，全部模型已解锁", tone: "success" };
  }
  const hasRemoteModels = models ? models.some((m) => isRemotePoolModel(m)) : true;
  if (!hasRemoteModels) {
    return { text: "已切换至本机桌面，当前暂无可用远程服务池模型", tone: "info" };
  }
  const alreadyRemote = currentModel ? isRemotePoolModel(currentModel) : false;
  if (alreadyRemote || !currentModel) {
    return { text: "已切换至本机桌面执行环境", tone: "success" };
  }
  return null;
}

function ExecutionEnvTriggerButton({
  activeMode,
  online,
  open,
  disabled,
  switching,
  unconfirmed,
  title,
  className,
}: {
  activeMode: ExecutionEnv;
  online: boolean;
  open: boolean;
  disabled: boolean;
  switching: boolean;
  unconfirmed: boolean;
  title: string;
  className?: string;
}) {
  return (
    <PopoverTrigger asChild>
      <button
        type="button"
        data-product-control
        data-testid="execution-env-trigger"
        data-execution-env={unconfirmed ? "unknown" : activeMode}
        aria-label="切换执行环境"
        aria-expanded={open}
        title={title}
        disabled={disabled || switching}
        className={cn(
          "oc-btn-tactile oc-spring-press flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-bg/70 px-2.5 text-caption font-medium text-fg outline-none transition-colors hover:border-border-strong hover:bg-surface hover:shadow-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50 sm:text-meta",
          COMPOSER_TOUCH_HIT_SLOP_CLASS,
          open && "border-border-strong bg-surface shadow-soft",
          activeMode === "desktop" &&
            "border-fg/15 bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:border-fg/18 dark:bg-fg/[0.06]",
          className,
        )}
      >
        {switching ? (
          <Loader2 size={13.5} strokeWidth={1.85} className="shrink-0 animate-spin text-accent" aria-hidden />
        ) : activeMode === "desktop" ? (
          <>
            <Monitor size={13.5} strokeWidth={1.8} className="shrink-0 text-fg/85" aria-hidden />
            <span
              data-testid="execution-env-status-dot"
              data-online={online ? "true" : "false"}
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", online ? "bg-success" : "bg-warning")}
            />
          </>
        ) : (
          <Cloud size={13.5} strokeWidth={1.8} className="shrink-0 text-muted" aria-hidden />
        )}
        <span className="whitespace-nowrap">{unconfirmed ? "待确认" : activeMode === "desktop" ? "本机桌面" : "云端容器"}</span>
        <ChevronDown
          size={12.5}
          strokeWidth={1.8}
          aria-hidden
          className={cn("shrink-0 text-faint transition-transform duration-200 ease-spring", open && "rotate-180 text-fg")}
        />
      </button>
    </PopoverTrigger>
  );
}

/**
 * 输入区执行环境切换器（本机桌面 vs 云端容器）：
 * - 仅桌面壳内可见；网页与移动端不查询或继承设备的运行模式；
 * - 视觉与输入坞 ModelSelector 胶囊齐高、精致克制、深浅色一致；
 * - 浮层复用设计系统 Popover（z-[var(--z-popover-portal)] + Esc / 键盘方向键无障碍）。
 */
export function ExecutionEnvSwitch({
  auth,
  disabled = false,
  currentModel,
  models,
  onSwitched,
  className,
}: ExecutionEnvSwitchProps) {
  const { isDesktopApp } = useClientEnv();
  const {
    executionEnv: activeMode,
    devices,
    onlineDevice,
    localModeAvailable,
    loadFailed,
    loaded,
    killSwitch,
    switching,
    refresh,
    switchExecutionEnv,
  } = useDesktopExecutionEnv(auth);
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const desktopOptionRef = useRef<HTMLButtonElement | null>(null);
  const cloudOptionRef = useRef<HTMLButtonElement | null>(null);

  if (!auth || !isDesktopApp) return null;

  const hasDevice = devices.length > 0;
  const deviceName = (onlineDevice ?? devices[0])?.public_name?.trim() || "当前电脑";
  const desktopSelectable = Boolean(onlineDevice && localModeAvailable && !killSwitch && !loadFailed);
  const triggerTitle =
    activeMode === "desktop"
      ? `本机桌面（${deviceName} · ${onlineDevice ? "在线" : "离线"}）`
      : "云端容器（可用全部模型）";

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) void refresh({ force: true, silent: true });
  };

  const handleSelect = async (next: ExecutionEnv) => {
    if (disabled || switching || (next === "desktop" && !desktopSelectable)) return;
    if (next === activeMode && loaded && !loadFailed) {
      setOpen(false);
      return;
    }
    try {
      const res = await switchExecutionEnv(next);
      if (!res) return;
      setOpen(false);
      onSwitched?.(res.mode);
      const feedback = resolveSwitchSuccessToast(res.mode, currentModel, models);
      if (feedback) toast(feedback.text, feedback.tone);
    } catch (err) {
      toast(apiErrorMessage(err, "切换执行环境失败，请稍后重试"), "error");
    }
  };

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: ExecutionEnv) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (current === "desktop") cloudOptionRef.current?.focus();
    else if (desktopOptionRef.current && !desktopOptionRef.current.disabled) {
      desktopOptionRef.current.focus();
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <ExecutionEnvTriggerButton
        activeMode={activeMode}
        online={Boolean(onlineDevice)}
        open={open}
        disabled={disabled}
        switching={switching}
        unconfirmed={!loaded || loadFailed}
        title={!loaded || loadFailed ? "执行环境待确认" : triggerTitle}
        className={className}
      />

      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={8}
        data-testid="execution-env-popover"
        className="w-[min(332px,calc(100vw-24px))] rounded-xl p-1.5"
      >
        <div className="px-2.5 pb-1.5 pt-1 text-caption font-semibold uppercase tracking-wider text-faint">
          执行环境
        </div>
        <div role="radiogroup" aria-label="选择执行环境" className="flex flex-col gap-1">
          {loadFailed || !loaded || (!localModeAvailable && !killSwitch) ? (
            <div className="space-y-2 px-2.5 py-2 text-meta text-muted" role="status">
              <p>{loadFailed ? "暂时无法获取设备状态" : loaded ? "当前服务未开放本机执行" : "正在检查设备…"}</p>
              {loadFailed && <Button size="sm" variant="secondary" onClick={() => void refresh()}>重新检查</Button>}
            </div>
          ) : !hasDevice ? (
            <UnpairedDesktopEnvCard
              killSwitch={killSwitch}
              onEnableLocalHost={() => {
                setOpen(false);
                triggerDesktopShellAction("local-host");
              }}
            />
          ) : (
            <PairedDesktopEnvOption
              optionRef={desktopOptionRef}
              selected={activeMode === "desktop"}
              disabled={switching || !desktopSelectable}
              hasDevice={hasDevice}
              online={Boolean(onlineDevice)}
              deviceName={deviceName}
              killSwitch={killSwitch}
              onSelect={() => void handleSelect("desktop")}
              onKeyDown={(e) => handleRadioKeyDown(e, "desktop")}
            />
          )}
          {hasDevice && !onlineDevice && !killSwitch && !loadFailed && (
            <Button type="button" size="sm" variant="secondary" className="mx-2 mb-1"
              onClick={() => { setOpen(false); triggerDesktopShellAction("local-host"); }}>
              打开本机工作区，检查连接
            </Button>
          )}
          <CloudEnvOption
            optionRef={cloudOptionRef}
            selected={loaded && !loadFailed && activeMode === "cloud"}
            disabled={switching}
            onSelect={() => void handleSelect("cloud")}
            onKeyDown={(e) => handleRadioKeyDown(e, "cloud")}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}
