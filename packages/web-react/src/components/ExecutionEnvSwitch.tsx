import { Check, ChevronDown, Cloud, Monitor, Settings2 } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { SessionExecution } from "../hooks/useSessionExecution";
import { useClientEnv } from "../hooks/useClientEnv";
import { triggerDesktopShellAction } from "../lib/desktopClientEnv";
import { cn } from "../lib/utils";
import { Badge, Button, Popover, PopoverContent, PopoverTrigger, useToast } from "./ui";

export const ExecutionMenuContext = createContext<{
  route: SessionExecution;
  disabled: boolean;
  manage: () => void;
} | null>(null);

export function executionLabel(route: SessionExecution) {
  if (route.startingLocal) return route.nativeLocal?.state === "folder" ? "本机 · 打开项目" : "本机";
  if (!route.deviceId) return "云端";
  if (route.deviceId === route.nativeLocal?.device_id) return "本机";
  if (!route.loaded || route.loadFailed) return "本机待确认";
  if (route.awaitingConfirmation) return "本机不可用";
  return route.devices.find(d => d.id === route.deviceId)?.public_name.trim() || "本机";
}

/** Shared by the + submenu and the local-device status control. */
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
  const { route, disabled, manage } = menu;
  const { deviceId, devices, loaded, loadFailed, killSwitch, localModeAvailable } = route;
  const locked = disabled || route.switching || !route.canChange();
  const select = async (id: string | null) => {
    if (locked) return;
    if (id === deviceId && !route.startingLocal) return close();
    try {
      const result = await route.switchExecutionEnv(id ? "desktop" : "cloud", id ?? undefined);
      if (!result) return toast("当前无法切换，请检查设备和任务状态。", "info");
      close();
    } catch {
      toast("无法保存会话环境，未切换。", "error");
    }
  };
  const row = "oc-spring-press flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-left text-body hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 aria-checked:bg-accent-soft/50";
  return (
    <div ref={ref} className="max-h-[min(22rem,55dvh)] overflow-y-auto">
      <div role="radiogroup" aria-label="选择运行环境" className="space-y-1"
        onKeyDown={e => {
          if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
          e.preventDefault();
          e.stopPropagation();
          const list = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:enabled')];
          const i = list.indexOf(document.activeElement as HTMLButtonElement);
          list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
        }}>
        <button type="button" role="radio" aria-checked={!deviceId && !route.startingLocal} data-testid="execution-env-option-cloud"
          className={row} disabled={locked} onClick={() => void select(null)}>
          <Cloud size={16} aria-hidden className="shrink-0 text-muted" />
          <span className="flex-1 font-medium">云端环境
            <span className="block text-caption font-normal text-muted">在云端隔离容器执行 · 可用全部模型</span>
          </span>
          {!deviceId && !route.startingLocal && <Check size={15} aria-hidden className="text-accent" />}
        </button>
        {devices.map(d => {
          const selected = deviceId === d.id;
          const here = d.id === route.nativeLocal?.device_id;
          const available = (!here || route.nativeLocal?.state === "ready") && d.online && d.routing_mode === "desktop" && localModeAvailable && !killSwitch && !loadFailed;
          return (
            <button key={d.id} type="button" role="radio" aria-checked={selected}
              data-testid="execution-env-option-desktop" disabled={locked || !available}
              className={row} onClick={() => void select(d.id)}>
              <Monitor size={16} aria-hidden className="shrink-0 text-muted" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{here ? "本机" : d.public_name.trim() || d.platform}</span>
                <span className="block text-caption text-muted">
                  {devices.length > 1 && <span className="block">{d.platform === "macos" ? "macOS" : d.platform === "windows" ? "Windows" : d.platform} · {d.id.slice(0, 8)}</span>}
                  {d.local_only ? "仅限该电脑使用，需在该电脑允许跨设备访问" : available ? "本机工作区 · 仅限远程模型" : "请在桌面端检查本机工作区"}
                </span>
              </span>
              <Badge tone={available ? "success" : "warning"} size="sm">
                {available ? "在线" : loadFailed ? "待确认" : d.routing_mode === "cloud" ? "已暂停" : !d.online ? "离线" : "未启用"}
              </Badge>
              {selected && <Check size={15} aria-hidden className="shrink-0 text-accent" />}
            </button>
          );
        })}
      </div>
      <div className="px-2.5 py-2 text-caption text-muted" role="status">
        {locked ? "任务进行中，结束后可切换环境。" :
          loadFailed ? "暂时无法获取设备状态" : !loaded ? "正在检查设备…" :
          killSwitch ? "本机模式临时维护中，不会自动切至云端。" :
          deviceId && !devices.some(d => d.id === deviceId) ? "原设备已不可用，请重新选择。" :
          !localModeAvailable ? "当前服务未开放本机执行" :
          route.startingLocal ? route.localMessage :
          !devices.length ? "还没有绑定电脑，请在桌面端启用本机工作区。" :
          "只影响此客户端的当前会话。"}
        {loadFailed && <Button size="sm" variant="ghost" onClick={() => void refresh?.()}>重新检查</Button>}
      </div>
      <div className="flex flex-wrap items-center justify-between border-t border-border/60 pt-1">
        <Button type="button" variant="ghost" size="sm" className="gap-2 max-sm:min-h-11"
          onClick={() => { close(); manage(); }}><Settings2 size={14} aria-hidden />管理设备</Button>
        {route.nativeLocal && <Button type="button" variant="ghost" size="sm" onClick={() => {
          close(); triggerDesktopShellAction("open-project");
        }}>打开项目文件夹</Button>}
        {isDesktopApp && localModeAvailable && !killSwitch && !loadFailed && !devices.some(d => d.online && d.routing_mode === "desktop") && (
          <Button type="button" variant="ghost" size="sm" data-testid="execution-env-enable-local-host"
            onClick={() => { close(); triggerDesktopShellAction("local-host"); }}>
            {devices.length ? "检查连接" : "启用本机执行环境"}
          </Button>
        )}
      </div>
    </div>
  );
}

export function ExecutionEnvSwitch() {
  const menu = useContext(ExecutionMenuContext);
  // Cloud is the default and already selectable via +. Keep the device visible
  // only for local execution, including startup and unconfirmed devices.
  if (menu?.route.executionEnv !== "desktop") return null;
  return <LocalDeviceControl route={menu.route} />;
}

function LocalDeviceControl({ route }: { route: SessionExecution }) {
  const [open, setOpen] = useState(false);
  const label = executionLabel(route);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" data-product-control data-testid="execution-env-trigger"
          data-execution-env={route.executionEnv} aria-label={`切换运行环境：${label}`} title={`运行环境 · ${label}`}
          className={cn("oc-btn-tactile relative flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full px-2 text-meta font-medium text-muted hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:size-11 [@media(hover:none)]:min-h-11 sm:border sm:border-border/70",
            open && "bg-hover text-fg", route.awaitingConfirmation && "text-warning-fg")}>
          <Monitor size={15} aria-hidden className="shrink-0" />
          {route.deviceId && <span data-testid="execution-env-status-dot" aria-hidden
            data-online={!route.awaitingConfirmation} className={cn("size-1.5 shrink-0 rounded-full max-sm:absolute max-sm:right-1 max-sm:top-2",
              route.awaitingConfirmation ? "bg-warning" : "bg-success")} />}
          <span className="hidden max-w-24 truncate sm:block">{label}</span>
          <ChevronDown size={12} aria-hidden className="hidden sm:block" />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} collisionPadding={8}
        data-testid="execution-env-popover" className="oc-surface-popover w-[min(320px,calc(100vw-24px))] rounded-xl p-1.5">
        <div className="px-2.5 pb-1 pt-1 text-caption font-medium text-muted">运行环境</div>
        <ExecutionChoices close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}
