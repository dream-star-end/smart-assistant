import { ExternalLink, FolderOpen, HardDrive, Laptop } from "lucide-react";
import { useEffect, type ReactElement } from "react";
import { useDesktopExecutionEnv } from "../../hooks/useDesktopExecutionEnv";
import type { DesktopDeviceSummary, DesktopDevicesResponse } from "../../lib/api/desktopApi";
import {
  PROJECT_FOLDER_BOUND_EVENT,
  buildOpenInDesktopUrl,
  isRunningInDesktopApp,
  triggerDesktopShellAction,
} from "../../lib/desktopClientEnv";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Button, useConfirm } from "../ui";

/** 某台电脑上为项目关联的本机文件夹。 */
export interface ProjectLocalFolderBinding {
  deviceId: string;
  deviceName: string;
  folderName: string;
  online: boolean;
  /** 就是当前这台桌面版电脑。 */
  isThisDevice: boolean;
}

/** 从设备列表里找出关联到该项目的本机文件夹；当前电脑优先，其次在线的。 */
export function projectLocalFolders(
  devices: readonly DesktopDeviceSummary[],
  projectId: string,
  thisDeviceId: string | null,
): ProjectLocalFolderBinding[] {
  const out: ProjectLocalFolderBinding[] = [];
  for (const device of devices) {
    const root = device.project_roots.find((r) => r.project_id === projectId);
    if (!root) continue;
    out.push({
      deviceId: device.id,
      deviceName: device.public_name || "我的电脑",
      folderName: root.folder_name,
      online: device.online,
      isThisDevice: thisDeviceId !== null && device.id === thisDeviceId,
    });
  }
  return out.sort(
    (a, b) => Number(b.isThisDevice) - Number(a.isThisDevice) || Number(b.online) - Number(a.online),
  );
}

export interface UseProjectLocalFoldersResult {
  folders: ProjectLocalFolderBinding[];
  loaded: boolean;
  isDesktop: boolean;
  /** 项目已绑定本机文件夹且至少一台绑定电脑当前可直接工作。 */
  hasUsableFolder: boolean;
  /** 项目已绑定本机文件夹但所有绑定电脑都离线/不可用时的白话原因；null 表示未受阻。 */
  blockedReason: string | null;
  /** 立即刷新电脑连接状态。 */
  refresh: () => Promise<DesktopDevicesResponse | null>;
}

export function useProjectLocalFolders(
  projectId: string,
  authSession: AuthSession | null,
  demo = false,
): UseProjectLocalFoldersResult {
  const env = useDesktopExecutionEnv(demo ? null : authSession, { manageDevices: true, watchFocus: true });
  const isDesktop = isRunningInDesktopApp();
  const thisDeviceId = isDesktop ? (env.nativeLocal?.device_id ?? null) : null;
  const folders = projectLocalFolders(env.devices, projectId, thisDeviceId);

  useEffect(() => {
    if (demo || !authSession) return;
    const onBound = (event: Event) => {
      if ((event as CustomEvent).detail?.action !== "open") void env.refresh({ force: true, silent: true });
    };
    window.addEventListener(PROJECT_FOLDER_BOUND_EVENT, onBound);
    return () => window.removeEventListener(PROJECT_FOLDER_BOUND_EVENT, onBound);
  }, [demo, authSession, env.refresh]);

  const isDeviceUsable = (d: DesktopDeviceSummary | undefined) =>
    Boolean(
      d?.online &&
        d.routing_mode === "desktop" &&
        env.localModeAvailable &&
        !env.killSwitch &&
        !env.loadFailed &&
        (d.id !== thisDeviceId || env.nativeLocal?.state === "ready"),
    );

  const hasUsableFolder = folders.some((f) => isDeviceUsable(env.devices.find((d) => d.id === f.deviceId)));

  let blockedReason: string | null = null;
  if (folders.length > 0 && !hasUsableFolder) {
    const first = folders[0]!;
    const device = env.devices.find((d) => d.id === first.deviceId);
    const label = first.isThisDevice ? "这台电脑" : `「${first.deviceName}」`;
    if (env.killSwitch || (env.loaded && !env.loadFailed && !env.localModeAvailable)) {
      blockedReason = "本机连接服务正在临时维护，消息不会自动转到云端。";
    } else if (env.loadFailed) {
      blockedReason = "暂时无法获取电脑状态，消息不会自动转到云端。";
    } else if (!env.loaded) {
      blockedReason = "正在确认电脑连接状态，消息暂未发送。";
    } else if (first.isThisDevice && env.nativeLocal?.state === "starting") {
      blockedReason = "正在连接这台电脑，消息暂未发送，请稍后重试。";
    } else if (first.isThisDevice && env.nativeLocal?.state === "folder") {
      blockedReason = "请先确认这台电脑的文件夹授权，消息不会自动转到云端。";
    } else if (device?.routing_mode === "cloud" || (first.isThisDevice && env.nativeLocal?.state === "paused")) {
      blockedReason = `${label}已暂停本机服务，消息不会自动转到云端。`;
    } else if (device?.local_only) {
      blockedReason = `${label}仅限在本机使用，消息不会自动转到云端。`;
    } else {
      blockedReason = `${label}当前离线，消息不会自动转到云端。`;
    }
  }

  return {
    folders,
    loaded: env.loaded,
    isDesktop,
    hasUsableFolder,
    blockedReason,
    refresh: () => env.refresh({ force: true }),
  };
}

export function bindProjectFolder(projectId: string): boolean {
  return triggerDesktopShellAction({ type: "bind-project-folder", projectId });
}

/** 可测导航缝：生产经 window.location.assign 唤起 openclaude:// 协议。 */
export const projectLocalFolderNavigation = {
  openDesktopUrl(url: string): void {
    window.location.assign(url);
  },
};

function OpenInDesktopButton({ projectId }: { projectId: string }) {
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={() =>
        projectLocalFolderNavigation.openDesktopUrl(buildOpenInDesktopUrl({ path: `/p/${projectId}/files` }))
      }
    >
      <ExternalLink size={13} aria-hidden />
      在桌面版打开
    </Button>
  );
}

function folderLabel(f: ProjectLocalFolderBinding): string {
  return `${f.folderName}（${f.isThisDevice ? "这台电脑" : f.deviceName}${f.online ? "" : " · 离线"}）`;
}

/** 项目主页摘要行里的「本机文件夹」标识；在本机桌面版点击可直接打开文件夹，离线置灰。 */
export function ProjectLocalFolderChip({
  folders,
  projectId,
  isDesktop = false,
}: {
  folders: ProjectLocalFolderBinding[];
  projectId?: string;
  isDesktop?: boolean;
}) {
  const first = folders[0];
  if (!first) return null;
  const canReveal = Boolean(isDesktop && first.isThisDevice && projectId);
  const content = (
    <>
      <HardDrive size={12} aria-hidden className="shrink-0" />
      <span className="min-w-0 truncate">本机文件夹：{folderLabel(first)}</span>
      {folders.length > 1 ? <span className="shrink-0 tabular-nums">+{folders.length - 1}</span> : null}
    </>
  );
  if (canReveal) {
    return (
      <button
        type="button"
        data-testid="project-local-folder-chip"
        title={`${folders.map(folderLabel).join("\n")}\n点击在文件夹中显示`}
        onClick={() => triggerDesktopShellAction({ type: "reveal-project-folder", projectId: projectId! })}
        className={cn(
          "inline-flex max-w-full items-center gap-1 rounded-full bg-hover px-2.5 py-0.5 text-caption transition-colors hover:bg-hover/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          first.online ? "text-fg" : "text-faint",
        )}
      >
        {content}
      </button>
    );
  }
  return (
    <span
      data-testid="project-local-folder-chip"
      title={folders.map(folderLabel).join("\n")}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-caption",
        first.online ? "text-fg" : "text-faint",
      )}
    >
      {content}
    </span>
  );
}

/**
 * 项目设置「本机文件夹」：桌面版可关联 / 更换 / 在文件夹中显示 / 取消关联；
 * 网页版只展示各电脑上的关联状态，并引导到桌面版。
 */
export function ProjectLocalFolderSection({
  projectId,
  authSession,
  demo = false,
}: {
  projectId: string;
  authSession: AuthSession | null;
  demo?: boolean;
}): ReactElement {
  const { folders, isDesktop } = useProjectLocalFolders(projectId, authSession, demo);
  const [confirm, confirmEl] = useConfirm();
  const here = folders.find((f) => f.isThisDevice);
  const elsewhere = folders.filter((f) => !f.isThisDevice);
  const handleUnbind = async () => {
    const ok = await confirm({
      title: "取消关联本机文件夹？",
      body: "取消关联不会删除你电脑上的本地文件，但该项目已有本机对话将无法继续直接读写该目录。",
      confirmText: "确认取消关联",
      danger: true,
    });
    if (ok !== true) return;
    triggerDesktopShellAction({ type: "unbind-project-folder", projectId });
  };
  return (
    <section data-testid="project-local-folder" className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3">
      {confirmEl}
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge size-7 rounded-lg" aria-hidden>
          <FolderOpen size={14} />
        </span>
        <div className="min-w-0">
          <h3 className="text-body font-medium text-fg">本机文件夹</h3>
          <p className="text-caption text-muted">
            {isDesktop
              ? "关联后，这个项目里在本机运行的会话直接读写该文件夹。"
              : "在从简桌面版中可为项目关联电脑上的文件夹。"}
          </p>
        </div>
      </div>
      {folders.length > 0 ? (
        <ul className="flex flex-col gap-1.5" aria-label="已关联的本机文件夹">
          {folders.map((f) => (
            <li
              key={f.deviceId}
              className={cn(
                "oc-surface-card flex items-center gap-2 rounded-lg px-3 py-2 text-meta",
                f.online ? "text-fg" : "text-faint",
              )}
            >
              <Laptop size={14} aria-hidden className="shrink-0" />
              <span className="min-w-0 flex-1 truncate" title={folderLabel(f)}>
                <span className="font-medium">{f.folderName}</span>
                <span className="text-muted">（{f.isThisDevice ? "这台电脑" : f.deviceName}）</span>
              </span>
              {!f.online ? <span className="shrink-0 text-caption">离线</span> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-caption text-muted">还没有关联本机文件夹，会话在云端工作区里进行。</p>
      )}
      {isDesktop ? (
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant="secondary" onClick={() => bindProjectFolder(projectId)}>
            {here ? "更换文件夹" : "关联本机文件夹"}
          </Button>
          {here ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => triggerDesktopShellAction({ type: "reveal-project-folder", projectId })}
              >
                在文件夹中显示
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void handleUnbind()}
              >
                取消关联
              </Button>
            </>
          ) : null}
        </div>
      ) : elsewhere.length > 0 ? (
        <div>
          <OpenInDesktopButton projectId={projectId} />
        </div>
      ) : null}
    </section>
  );
}

/**
 * 项目主页「文件」页签：项目关联了本机文件夹时，说明文件在哪台电脑上，
 * 不再把云端工作区当成这个项目的文件夹展示。
 */
export function ProjectLocalFolderNotice({
  projectId,
  folders,
  isDesktop,
}: {
  projectId: string;
  folders: ProjectLocalFolderBinding[];
  isDesktop: boolean;
}) {
  const first = folders[0];
  if (!first) return null;
  const deviceLabel = first.isThisDevice ? "这台电脑" : first.deviceName;
  return (
    <section
      data-testid="project-local-folder-notice"
      className="oc-surface-card flex flex-col gap-2.5 rounded-xl p-3.5"
      aria-label="电脑本地文件夹"
    >
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge size-7 rounded-lg" aria-hidden>
          <HardDrive size={14} />
        </span>
        <h3 className="text-section font-semibold tracking-tight text-fg">电脑本地文件夹</h3>
      </div>
      <p className={cn("text-meta leading-relaxed", first.online ? "text-fg" : "text-muted")}>
        此项目的文件在 {deviceLabel} 上：<span className="font-medium">{first.folderName}</span>
        {first.online ? null : `（${deviceLabel}当前离线）`}
      </p>
      <div className="flex flex-wrap gap-1.5">
        {first.isThisDevice ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => triggerDesktopShellAction({ type: "reveal-project-folder", projectId })}
          >
            <FolderOpen size={13} aria-hidden />
            在文件夹中显示
          </Button>
        ) : !isDesktop ? (
          <OpenInDesktopButton projectId={projectId} />
        ) : null}
      </div>
    </section>
  );
}
