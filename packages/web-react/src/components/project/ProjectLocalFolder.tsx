import { ExternalLink, FolderOpen, HardDrive, Laptop } from "lucide-react";
import type { ReactElement } from "react";
import { useDesktopExecutionEnv } from "../../hooks/useDesktopExecutionEnv";
import type { DesktopDeviceSummary } from "../../lib/api/desktopApi";
import { buildOpenInDesktopUrl, isRunningInDesktopApp, triggerDesktopShellAction } from "../../lib/desktopClientEnv";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Button } from "../ui";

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

export function useProjectLocalFolders(
  projectId: string,
  authSession: AuthSession | null,
  demo = false,
): { folders: ProjectLocalFolderBinding[]; loaded: boolean; isDesktop: boolean } {
  const env = useDesktopExecutionEnv(demo ? null : authSession, { manageDevices: true, watchFocus: true });
  const isDesktop = isRunningInDesktopApp();
  const thisDeviceId = isDesktop ? (env.nativeLocal?.device_id ?? null) : null;
  return {
    folders: projectLocalFolders(env.devices, projectId, thisDeviceId),
    loaded: env.loaded,
    isDesktop,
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

/** 项目主页摘要行里的「本机文件夹」标识；离线置灰。 */
export function ProjectLocalFolderChip({ folders }: { folders: ProjectLocalFolderBinding[] }) {
  const first = folders[0];
  if (!first) return null;
  return (
    <span
      data-testid="project-local-folder-chip"
      title={folders.map(folderLabel).join("\n")}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-caption",
        first.online ? "text-fg" : "text-faint",
      )}
    >
      <HardDrive size={12} aria-hidden className="shrink-0" />
      <span className="min-w-0 truncate">本机文件夹：{folderLabel(first)}</span>
      {folders.length > 1 ? <span className="shrink-0 tabular-nums">+{folders.length - 1}</span> : null}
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
  const here = folders.find((f) => f.isThisDevice);
  const elsewhere = folders.filter((f) => !f.isThisDevice);
  return (
    <section data-testid="project-local-folder" className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3">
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
              <span className="min-w-0 flex-1 truncate">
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
                onClick={() => triggerDesktopShellAction({ type: "unbind-project-folder", projectId })}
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
      aria-label="项目文件夹"
    >
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge size-7 rounded-lg" aria-hidden>
          <HardDrive size={14} />
        </span>
        <h3 className="text-section font-semibold tracking-tight text-fg">项目文件夹</h3>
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
