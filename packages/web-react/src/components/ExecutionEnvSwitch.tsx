import { Check, ChevronDown, ChevronRight, Cloud, Monitor, Plus, Settings2 } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { SessionExecution } from "../hooks/useSessionExecution";
import { useClientEnv } from "../hooks/useClientEnv";
import type { DesktopDeviceSummary } from "../lib/api";
import { triggerDesktopShellAction } from "../lib/desktopClientEnv";
import { desktopDeviceName, deviceDisambiguation } from "../lib/sessionExecution";
import { cn } from "../lib/utils";
import {
  Badge,
  Button,
  DropdownMenuItem,
  DropdownMenuSeparator,
  Popover,
  PopoverContent,
  PopoverTrigger,
  useToast,
} from "./ui";

export const ExecutionMenuContext = createContext<{
  route: SessionExecution;
  disabled: boolean;
  manage: () => void;
  /** 已有对话换运行位置：在目标位置新建对话继续（null = 云端）。 */
  handoff?: (deviceId: string | null) => void;
} | null>(null);

function isHere(route: SessionExecution, id: string | null | undefined) {
  return Boolean(id && id === route.nativeLocal?.device_id);
}

export function executionLabel(route: SessionExecution) {
  if (!route.deviceId) return "云端";
  if (isHere(route, route.deviceId)) return "本机";
  const device = route.devices.find(d => d.id === route.deviceId);
  return device ? desktopDeviceName(device) : "本机";
}

type DeviceState = { tone: "success" | "neutral" | "warning"; badge: string; detail: string };

function deviceState(route: SessionExecution, d: DesktopDeviceSummary): DeviceState {
  const here = isHere(route, d.id);
  if (route.deviceUsable(d)) return { tone: "success", badge: "在线", detail: "部分模型仅在云端可用" };
  if (route.loadFailed) return { tone: "neutral", badge: "待确认", detail: "暂时无法获取电脑状态" };
  if (d.local_only) {
    return { tone: "neutral", badge: "仅限该电脑", detail: "仅限该电脑使用，可在该电脑的本机工作区开启跨设备访问" };
  }
  const phase = here ? route.nativeLocal?.state : undefined;
  if (route.killSwitch || !route.localModeAvailable || phase === "unavailable") {
    return { tone: "neutral", badge: "暂不可用", detail: "本机执行临时维护中" };
  }
  if (phase === "folder") return { tone: "neutral", badge: "未就绪", detail: "选择项目文件夹后即可使用" };
  if (phase === "revoked") return { tone: "warning", badge: "授权已撤销", detail: "请在本机工作区重新授权" };
  if (phase === "limit") return { tone: "warning", badge: "已达上限", detail: "请先移除不用的电脑" };
  if (phase === "paused" || d.routing_mode === "cloud") {
    return { tone: "neutral", badge: "已暂停", detail: "本机服务已暂停" };
  }
  if (phase === "failed") return { tone: "warning", badge: "启动失败", detail: "请在本机工作区检查连接" };
  if (phase === "starting") {
    return route.localStartupTimedOut
      ? { tone: "warning", badge: "启动超时", detail: "请在本机工作区检查连接" }
      : { tone: "neutral", badge: "连接中", detail: "正在连接本机服务" };
  }
  return { tone: "warning", badge: "离线", detail: here ? "本机服务未连接" : "这台电脑当前离线" };
}

/** 运行位置选择：新对话可自由切换；已有对话只能在另一位置新建对话继续。 */
export function ExecutionChoices({ close }: { close: () => void }) {
  const menu = useContext(ExecutionMenuContext);
  const { isDesktopApp } = useClientEnv();
  const toast = useToast();
  const ref = useRef<HTMLDivElement>(null);
  const refresh = menu?.route.refresh;
  useEffect(() => {
    void refresh?.({ silent: true });
    const group = ref.current;
    (group?.querySelector<HTMLButtonElement>('button[aria-checked="true"]:enabled') ??
      group?.querySelector<HTMLButtonElement>("button:enabled"))?.focus();
  }, [refresh]);
  if (!menu) return null;
  const { route, disabled, manage, handoff } = menu;
  const { deviceId, devices, loaded, loadFailed, killSwitch, localModeAvailable } = route;
  const busy = disabled || route.switching || !route.canChange();
  const select = async (id: string | null) => {
    if (busy) return;
    if (id === deviceId) return close();
    try {
      const result = await route.switchExecutionEnv(id ? "desktop" : "cloud", id ?? undefined);
      if (!result) return toast("暂时无法切换，请检查电脑状态。", "info");
      close();
    } catch {
      toast("无法保存运行位置，未切换。", "error");
    }
  };
  const row = "oc-spring-press flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-left text-body hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 aria-checked:bg-accent-soft/50";
  const localDevice = devices.find(d => isHere(route, d.id));
  const needsCheck = localDevice ? !route.deviceUsable(localDevice) : !devices.some(route.deviceUsable);
  const footer = (
    <div className="flex flex-wrap items-center justify-between border-t border-border/60 pt-1">
      <Button type="button" variant="ghost" size="sm" className="gap-2 max-sm:min-h-11"
        onClick={() => { close(); manage(); }}><Settings2 size={14} aria-hidden />我的电脑</Button>
      {route.nativeLocal && <Button type="button" variant="ghost" size="sm" onClick={() => {
        close(); triggerDesktopShellAction("open-project");
      }}>打开项目文件夹</Button>}
      {isDesktopApp && localModeAvailable && !killSwitch && !loadFailed && needsCheck && (
        <Button type="button" variant="ghost" size="sm" data-testid="execution-env-enable-local-host"
          onClick={() => { close(); triggerDesktopShellAction("local-host"); }}>
          {devices.length ? "检查连接" : "启用这台电脑"}
        </Button>
      )}
    </div>
  );

  if (!route.draft) {
    const here = executionLabel(route);
    const targets: Array<{ id: string | null; label: string }> = [
      ...(deviceId ? [{ id: null, label: "在云端新建对话继续" }] : []),
      ...devices.filter(d => d.id !== deviceId && route.deviceUsable(d)).map(d => ({
        id: d.id, label: `在${isHere(route, d.id) ? "这台电脑" : `「${desktopDeviceName(d)}」`}新建对话继续`,
      })),
    ];
    return (
      <div ref={ref} className="max-h-[min(22rem,55dvh)] overflow-y-auto">
        <p className="px-2.5 pb-2 pt-1 text-caption text-muted" data-testid="execution-env-locked">
          此对话在「{here}」运行。已有对话不能更换运行位置，可以在另一位置新建对话继续，原对话会保留。
        </p>
        {route.localMessage && <p className="px-2.5 pb-2 text-caption text-warning-fg">{route.localMessage}</p>}
        <div className="space-y-1">
          {handoff && targets.map(t => (
            <button key={t.id ?? "cloud"} type="button" className={row} disabled={disabled}
              data-testid={t.id ? "execution-env-handoff-desktop" : "execution-env-handoff-cloud"}
              onClick={() => { close(); handoff(t.id); }}>
              {t.id ? <Monitor size={16} aria-hidden className="shrink-0 text-muted" />
                : <Cloud size={16} aria-hidden className="shrink-0 text-muted" />}
              <span className="flex-1 font-medium">{t.label}</span>
              <Plus size={14} aria-hidden className="shrink-0 text-faint" />
            </button>
          ))}
        </div>
        {footer}
      </div>
    );
  }

  return (
    <div ref={ref} className="max-h-[min(22rem,55dvh)] overflow-y-auto">
      <div role="radiogroup" aria-label="选择运行位置" className="space-y-1"
        onKeyDown={e => {
          if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
          e.preventDefault();
          e.stopPropagation();
          const list = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:enabled')];
          const i = list.indexOf(document.activeElement as HTMLButtonElement);
          list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
        }}>
        <button type="button" role="radio" aria-checked={!deviceId} data-testid="execution-env-option-cloud"
          className={row} disabled={busy} onClick={() => void select(null)}>
          <Cloud size={16} aria-hidden className="shrink-0 text-muted" />
          <span className="flex-1 font-medium">云端
            <span className="block text-caption font-normal text-muted">随时可用 · 支持全部模型</span>
          </span>
          {!deviceId && <Check size={15} aria-hidden className="text-accent" />}
        </button>
        {devices.map(d => {
          const selected = deviceId === d.id;
          const state = deviceState(route, d);
          const alias = deviceDisambiguation(d, devices);
          return (
            <button key={d.id} type="button" role="radio" aria-checked={selected}
              data-testid="execution-env-option-desktop" disabled={busy || !route.deviceUsable(d)}
              className={row} onClick={() => void select(d.id)}>
              <Monitor size={16} aria-hidden className="shrink-0 text-muted" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{isHere(route, d.id) ? "这台电脑" : desktopDeviceName(d)}</span>
                <span className="block text-caption text-muted">
                  {alias && <span className="block">{alias}</span>}
                  {state.detail}
                </span>
              </span>
              <Badge tone={state.tone} size="sm">{state.badge}</Badge>
              {selected && <Check size={15} aria-hidden className="shrink-0 text-accent" />}
            </button>
          );
        })}
      </div>
      <output className="block px-2.5 py-2 text-caption text-muted">
        {busy ? "任务进行中，结束后可切换。" :
          loadFailed ? "暂时无法获取电脑状态" : !loaded ? "正在检查电脑…" :
          killSwitch ? "本机连接服务正在临时维护，可以先在云端对话。" :
          deviceId && !devices.some(d => d.id === deviceId) ? "原来的电脑已移除，请重新选择。" :
          !devices.length ? "还没有启用电脑，可在桌面版「我的电脑」中启用。" :
          route.localMessage ?? "发出第一条消息后，这个对话会一直在所选位置运行。"}
        {loadFailed && <Button size="sm" variant="ghost" onClick={() => void refresh?.()}>重新检查</Button>}
      </output>
      {footer}
    </div>
  );
}

/**
 * 输入区底栏轻量「运行位置」胶囊：自包含读取 ExecutionMenuContext 与 useClientEnv()，
 * 仅在桌面端或账号已绑定电脑时渲染，自带轻弹层复用 ExecutionChoices，零 props 直接挂载。
 */
export function ExecutionPillButton() {
  const menu = useContext(ExecutionMenuContext);
  const { isDesktopApp } = useClientEnv();
  const [open, setOpen] = useState(false);
  if (!menu) return null;
  const { route } = menu;
  const desktop = route.executionEnv === "desktop";
  const hasDesktopContext = isDesktopApp || route.devices.length > 0;
  const capable = hasDesktopContext && (route.localModeAvailable || route.devices.length > 0);
  if (!desktop && !capable) return null;

  const label = executionLabel(route);
  const Icon = desktop ? Monitor : Cloud;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="execution-pill-button"
          data-execution-env={route.executionEnv}
          aria-label={`运行位置：${label}`}
          className={cn(
            "oc-spring-press inline-flex h-7 max-w-[9.5rem] shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
            desktop
              ? route.awaitingConfirmation
                ? "border-warning/40 bg-warning-soft/50 text-fg hover:bg-warning-soft/75"
                : "border-accent/35 bg-accent-soft/45 text-fg hover:bg-accent-soft/70"
              : "border-border/70 bg-surface text-muted hover:bg-hover hover:text-fg",
          )}
        >
          <Icon size={13.5} strokeWidth={1.85} aria-hidden className="shrink-0" />
          <span className="min-w-0 truncate">{label}</span>
          {desktop && (
            <span
              data-testid="execution-pill-status-dot"
              aria-hidden
              data-online={!route.awaitingConfirmation}
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                route.awaitingConfirmation ? "bg-warning" : "bg-success",
              )}
            />
          )}
          <ChevronDown size={12} aria-hidden className="shrink-0 text-faint" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-80 p-2">
        <div className="mb-1 flex items-center justify-between border-b border-border/60 px-2.5 pb-1.5 pt-0.5">
          <span className="text-caption font-semibold text-fg">运行位置</span>
          <span className="text-caption text-faint">{label}</span>
        </div>
        <ExecutionChoices close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

/** 云端和本机在「＋」里的统一入口。 */
export function ExecutionMenuItem({ onOpen }: { onOpen: () => void }) {
  const menu = useContext(ExecutionMenuContext);
  const { isDesktopApp } = useClientEnv();
  if (!menu) return null;
  const { route } = menu;
  const desktop = route.executionEnv === "desktop";
  const capable = route.localModeAvailable && !route.killSwitch && (isDesktopApp || route.devices.length > 0);
  // 本机断连时仍须能从原入口检查设备、改用云端或新建对话继续。
  if (!desktop && !capable) return null;
  const Icon = desktop ? Monitor : Cloud;
  return (
    <>
      <DropdownMenuItem
        data-testid="composer-menu-execution"
        data-execution-env={route.executionEnv}
        onSelect={(event) => {
          event.preventDefault();
          onOpen();
        }}
      >
        <Icon size={16} aria-hidden />
        <span className="shrink-0">运行位置</span>
        <span className="ml-auto min-w-0 truncate text-caption text-muted">{executionLabel(route)}</span>
        {desktop && (
          <span
            data-testid="execution-env-status-dot"
            aria-hidden
            data-online={!route.awaitingConfirmation}
            className={cn("size-1.5 shrink-0 rounded-full", route.awaitingConfirmation ? "bg-warning" : "bg-success")}
          />
        )}
        <ChevronRight size={14} aria-hidden className="text-faint" />
      </DropdownMenuItem>
      <DropdownMenuSeparator />
    </>
  );
}

/**
 * 本机对话的唯一状态提示：设备离线 / 未就绪 / 仅限该电脑时出现，不与连接横幅重复。
 * 新对话给「改用云端」，已有对话给「在云端新建对话继续」。
 */
export function ExecutionStatusBar({ message, onRetry, className }: {
  message: string;
  onRetry?: () => void;
  className?: string;
}) {
  const menu = useContext(ExecutionMenuContext);
  const toast = useToast();
  if (!menu) return null;
  const { route, handoff } = menu;
  const view = route.nativeLocal;
  const here = isHere(route, route.deviceId);
  const toCloud = async () => {
    if (!route.draft) return handoff?.(null);
    const ok = await route.switchExecutionEnv("cloud").catch(() => null);
    if (!ok) toast("暂时无法切换，请稍后再试。", "info");
  };
  return (
    <output aria-live="polite" data-testid="execution-status-bar"
      className={cn("oc-status-banner oc-status-banner-warning flex flex-wrap items-center justify-between gap-2 rounded-2xl px-3.5 py-2 animate-in", className)}>
      <span className="flex min-w-0 items-center gap-2 text-meta font-medium text-fg">
        <Monitor size={14} aria-hidden className="shrink-0 text-warning" />
        <span className="min-w-0">{message}</span>
      </span>
      <span className="flex shrink-0 flex-wrap items-center gap-1.5">
        {here && view?.state === "folder" ? (
          <Button size="sm" shape="pill" variant="ghost" onClick={() => triggerDesktopShellAction("open-project")}>选择文件夹</Button>
        ) : here ? (
          <Button size="sm" shape="pill" variant="ghost" onClick={() => triggerDesktopShellAction("local-host")}>查看本机</Button>
        ) : onRetry ? (
          <Button size="sm" shape="pill" variant="ghost" onClick={onRetry}>重试连接</Button>
        ) : null}
        {(route.draft || handoff) && (
          <Button size="sm" shape="pill" variant="secondary" data-testid="execution-status-to-cloud"
            disabled={route.switching || menu.disabled} onClick={() => void toCloud()}>
            <Cloud size={13} aria-hidden />{route.draft ? "改用云端" : "在云端新建对话继续"}
          </Button>
        )}
      </span>
    </output>
  );
}
