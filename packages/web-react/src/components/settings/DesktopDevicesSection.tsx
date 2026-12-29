import {
  Check,
  ChevronRight,
  Plus,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Laptop,
  Monitor,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  Unlink,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useClientEnv, type UseClientEnvResult } from "../../hooks/useClientEnv";
import { useDesktopExecutionEnv } from "../../hooks/useDesktopExecutionEnv";
import { useDesktopRelease } from "../../hooks/useDesktopRelease";
import {
  ApiError,
  api,
  apiErrorMessage,
  type DesktopDeviceSummary,
  type DesktopReleaseLatest,
} from "../../lib/api";
import { BRAND } from "../../lib/brand";
import { lastActiveLabel } from "../../lib/sessionExecution";
import {
  DESKTOP_UPDATE_STATE_EVENT,
  desktopDeviceErrorByCode,
  desktopVersionAtLeast,
  detectMacArchSync,
  detectVisitorMacArch,
  formatDesktopFileSize,
  resolveDesktopUpdateCapability,
  resolveVisitorDownloads,
  triggerDesktopShellAction,
  type DesktopArch,
  type DesktopShellUpdateHint,
  type ResolvedPlatformDownload,
} from "../../lib/desktopClientEnv";
import { DesktopPreferencesCard } from "./DesktopPreferencesCard";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  buttonVariants,
  CopyChip,
  usePrompt,
  Spinner,
  StatusDot,
  TimeAgo,
  useConfirm,
} from "../ui";

/** 排查用，只在用户主动复制时给出设备 ID 与证书有效期。 */
function deviceDiagnostics(device: DesktopDeviceSummary): string {
  return [
    `设备 ID：${device.id}`,
    `平台：${device.platform}`,
    `本机服务：${device.routing_mode === "desktop" ? "开启" : "暂停"}`,
    `在线：${device.online ? "是" : device.local_only ? "仅限本机" : "否"}`,
    device.last_seen_at ? `最近活跃：${device.last_seen_at}` : null,
    device.cert_expires_at ? `凭证有效期至：${device.cert_expires_at}` : null,
  ].filter(Boolean).join("\n");
}

function formatPlatformLabel(platform: string): string {
  const normalized = platform.trim().toLowerCase();
  if (normalized === "windows" || normalized === "win32") return "Windows";
  if (normalized === "darwin" || normalized === "macos") return "macOS";
  if (normalized === "linux") return "Linux";
  if (normalized === "sim") return "Linux";
  return platform || "桌面端";
}

/** 0.6.1 及更早的桌面壳只有原生的偏好与文件夹入口。 */
function LegacyDesktopClientCard({
  env,
  latestRelease,
  onCloseSettings,
}: {
  env: UseClientEnvResult;
  latestRelease: DesktopReleaseLatest | null;
  onCloseSettings?: () => void;
}) {
  const [shellUpdateHint, setShellUpdateHint] = useState<DesktopShellUpdateHint | null>(null);

  useEffect(() => {
    const onUpdateState = (event: Event) => {
      const detail = (event as CustomEvent<Partial<DesktopShellUpdateHint> | undefined>).detail;
      if (!detail || typeof detail !== "object") return;
      setShellUpdateHint({
        canDownloadInApp: detail.canDownloadInApp === true,
        externalOnly: detail.externalOnly === true,
        releasePageUrl: typeof detail.releasePageUrl === "string" ? detail.releasePageUrl : null,
      });
    };
    window.addEventListener(DESKTOP_UPDATE_STATE_EVENT, onUpdateState);
    return () => window.removeEventListener(DESKTOP_UPDATE_STATE_EVENT, onUpdateState);
  }, []);

  const host =
    typeof location !== "undefined" && location.host ? location.host : "claudeai.chat";
  const isOfficialHost =
    host === "claudeai.chat" ||
    host === "www.claudeai.chat" ||
    host.endsWith(".claudeai.chat");
  const currentOrigin =
    typeof location !== "undefined" && location.origin ? location.origin : "";
  const platformLabel = env.desktopPlatform ? formatPlatformLabel(env.desktopPlatform) : "桌面版";
  const versionLabel = env.desktopVersion ? `v${env.desktopVersion}` : "当前版本";
  const updateCap = resolveDesktopUpdateCapability({
    env,
    release: latestRelease,
    origin: currentOrigin,
    shellHint: shellUpdateHint,
  });
  const hasNewVersion = updateCap.hasNewVersion;
  const normalizedLatestVersion = updateCap.latestVersion;

  return (
    <div
      data-testid="desktop-current-client-card"
      className="oc-surface-card flex flex-col gap-4 rounded-2xl p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl"
            aria-hidden="true"
          >
            <Monitor size={18} strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-section font-semibold text-fg">当前{BRAND.name}桌面版</h3>
              {env.desktopVersion && (
                <Badge tone="neutral" size="sm" data-testid="desktop-current-version">
                  v{env.desktopVersion}
                </Badge>
              )}
              <Badge tone="success" size="sm" data-testid="desktop-running-badge">
                桌面版运行中
              </Badge>
            </div>
            <p className="mt-0.5 text-caption text-muted">
              管理桌面版偏好、本机文件夹授权与版本更新
            </p>
          </div>
        </div>
      </div>

      {hasNewVersion && normalizedLatestVersion && (
        <output
          data-testid="desktop-update-available"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent/30 bg-accent-soft/60 px-3.5 py-2.5 text-caption"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Badge tone="accent" size="sm" data-testid="desktop-new-version-badge">
              发现新版本 v{normalizedLatestVersion}
            </Badge>
            <span className="text-fg">
              {updateCap.canDownloadInApp
                ? `当前为 ${versionLabel}，可直接下载并完成更新`
                : `当前为 ${versionLabel}，请前往官方发布页下载新版`}
            </span>
          </div>
          {updateCap.canDownloadInApp ? (
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-testid="desktop-action-inapp-update"
              onClick={() => triggerDesktopShellAction("check-update")}
              className="oc-btn-tactile shrink-0 gap-1.5 [@media(hover:none)]:min-h-11"
            >
              <Download size={13.5} strokeWidth={1.85} aria-hidden="true" />
              应用内下载更新
            </Button>
          ) : updateCap.releasePageUrl ? (
            <a
              href={updateCap.releasePageUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="desktop-action-external-update"
              className={cn(
                buttonVariants({ variant: "primary", size: "sm" }),
                "oc-btn-tactile shrink-0 gap-1.5 [@media(hover:none)]:min-h-11",
              )}
            >
              <ExternalLink size={13.5} strokeWidth={1.85} aria-hidden="true" />
              前往下载新版
            </a>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="desktop-action-external-update"
              onClick={() => triggerDesktopShellAction("check-update")}
              className="oc-btn-tactile oc-btn-secondary-craft shrink-0 gap-1.5 [@media(hover:none)]:min-h-11"
            >
              <ExternalLink size={13.5} strokeWidth={1.85} aria-hidden="true" />
              前往下载新版
            </Button>
          )}
        </output>
      )}

      <div className="oc-surface-recessed grid grid-cols-1 gap-2.5 rounded-xl px-3.5 py-3 text-caption sm:grid-cols-3">
        <div className="flex flex-col gap-0.5">
          <span className="text-muted">系统平台</span>
          <span data-testid="desktop-current-platform" className="font-medium text-fg">
            {platformLabel}
          </span>
        </div>
        <div className="flex flex-col gap-0.5">
          <span className="text-muted">桌面版版本</span>
          <span className="font-mono font-medium text-fg">{versionLabel}</span>
        </div>
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-muted">服务地址</span>
          <span
            data-testid="desktop-current-host"
            title={host}
            className="inline-flex items-center gap-1.5 truncate font-mono font-medium text-fg"
          >
            <Server size={12.5} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden="true" />
            <span className="truncate">{host}</span>
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="desktop-action-settings"
          onClick={() => {
            onCloseSettings?.();
            triggerDesktopShellAction("settings");
          }}
          className="oc-btn-tactile oc-btn-secondary-craft gap-1.5 [@media(hover:none)]:min-h-11"
        >
          <Settings2 size={14} strokeWidth={1.8} aria-hidden="true" />
          {isOfficialHost ? "桌面版设置" : "桌面版设置与服务器切换"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="desktop-action-local-host"
          onClick={() => {
            onCloseSettings?.();
            triggerDesktopShellAction("local-host");
          }}
          className="oc-btn-tactile oc-btn-secondary-craft gap-1.5 [@media(hover:none)]:min-h-11"
        >
          <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
          本机文件夹设置
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="desktop-action-check-update"
          onClick={() => triggerDesktopShellAction("check-update")}
          className="oc-btn-tactile oc-btn-secondary-craft gap-1.5 [@media(hover:none)]:min-h-11"
        >
          <RefreshCw size={13.5} strokeWidth={1.85} aria-hidden="true" />
          检查更新
        </Button>
      </div>
    </div>
  );
}

function InstallerRow({
  item, primary, secondary, recommended, distinguishMac,
}: {
  item: ResolvedPlatformDownload;
  primary: boolean;
  secondary: boolean;
  recommended: boolean;
  distinguishMac: boolean;
}) {
  const [copy, setCopy] = useState<"idle" | "ok" | "failed">("idle");
  useEffect(() => {
    if (copy !== "ok") return;
    const timer = window.setTimeout(() => setCopy("idle"), 1_500);
    return () => window.clearTimeout(timer);
  }, [copy]);
  const { platform, label, fileName, sha256 } = item;
  const arch = platform === "win32-x64" ? "10 / 11 · x64" : platform === "darwin-arm64" ? "Apple Silicon" : "Intel";
  const size = formatDesktopFileSize(item.size);
  const suffix = primary ? "" : secondary ? "-secondary" : `-${platform}`;
  const testId = (name: string) =>
    `desktop-download${secondary ? `${suffix}-${name}` : `-${name}${suffix}`}`;
  const downloadLabel = distinguishMac && platform !== "win32-x64" ? `${label} (${arch})` : label;
  return (
    <li data-testid={`desktop-download${suffix || "-primary"}`} className="flow-root min-w-0 py-3 first:pt-0 last:pb-0">
      <a
        href={item.href ?? undefined}
        download={fileName}
        data-testid={testId("cta")}
        aria-label={`下载 ${downloadLabel} 安装包`}
        className={cn(
          buttonVariants({ variant: recommended ? "primary" : "secondary", size: "sm" }),
          "oc-btn-tactile float-right ml-2 mt-1 min-w-20 shrink-0 gap-1.5 max-sm:min-h-11 [@media(hover:none)]:min-h-11",
        )}
      >
        <Download size={14} aria-hidden="true" />
        下载<span className="sr-only"> {downloadLabel} 安装包</span>
      </a>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-body font-semibold text-fg">{label}</span>
        <span className="text-meta text-muted">{arch}</span>
        {recommended && <Badge tone="accent" size="sm">推荐</Badge>}
      </div>
      <details className="group mt-1 text-caption text-muted">
        <summary className="flex w-fit cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 rounded hover:text-fg focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
          {size && <span className="tabular-nums">{size}</span>}
          {item.signed && (
            <span className="inline-flex items-center gap-1">
              <ShieldCheck size={13} aria-hidden="true" />
              官方签名
            </span>
          )}
          <span className="inline-flex items-center gap-0.5">
            <span>文件校验信息</span>
            <ChevronRight size={13} aria-hidden="true" className="group-open:rotate-90" />
          </span>
        </summary>
        <div className="oc-surface-recessed mt-2 space-y-1.5 rounded-lg p-3">
          <p className="break-all font-mono text-fg">{fileName}</p>
          {sha256 && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-1">
                SHA-256
                <Button type="button" size="sm" variant="ghost" className="gap-1 text-caption"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(sha256);
                      setCopy("ok");
                    } catch {
                      setCopy("failed");
                    }
                  }}>
                  {copy === "ok" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  <span aria-live="polite">{copy === "ok" ? "已复制" : "复制校验码"}</span>
                </Button>
              </div>
              <code data-testid={testId("sha256")} className="block select-all break-all font-mono text-fg">{sha256}</code>
              {copy === "failed" && <p role="alert" className="text-danger">复制失败，请手动选中校验码复制。</p>}
            </>
          )}
        </div>
      </details>
    </li>
  );
}

function DesktopWebDownloadCard({
  env, release, releaseLoading, refreshRelease,
}: {
  env: UseClientEnvResult;
  release: DesktopReleaseLatest | null;
  releaseLoading: boolean;
  refreshRelease: (force?: boolean) => Promise<DesktopReleaseLatest | null>;
}) {
  const [macArch, setMacArch] = useState<DesktopArch | null>(() => detectMacArchSync());
  useEffect(() => {
    if (env.visitorOs !== "darwin") return;
    let alive = true;
    void detectVisitorMacArch().then((detected) => {
      if (alive) setMacArch(detected);
    });
    return () => { alive = false; };
  }, [env.visitorOs]);

  const { primary, secondaryMac, others } = resolveVisitorDownloads(release, {
    visitorOs: env.visitorOs, macArch,
  });
  const installers = [primary, secondaryMac, ...others].filter(
    (item): item is ResolvedPlatformDownload => Boolean(item?.isDirect && item.href),
  );
  const dualMac = installers.filter((item) => item.platform.startsWith("darwin")).length > 1;
  const isPersonalEdition = release?.edition === "personal";
  return (
    <div data-testid="desktop-download-card" className="oc-surface-card flex min-w-0 flex-col gap-4 rounded-2xl p-4 sm:p-5">
      <div className="flex min-w-0 items-start gap-3">
        <span className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl" aria-hidden="true">
          <Monitor size={18} strokeWidth={1.75} />
        </span>
        <div className="min-w-0">
          <h3 className="flex flex-wrap items-center gap-2 text-section font-semibold text-fg">
            {BRAND.name}桌面版
            {isPersonalEdition && <Badge tone="accent" size="sm">个人版</Badge>}
            {installers.length > 0 && <span className="text-meta font-normal text-muted">v{release?.version}</span>}
          </h3>
          {installers.length > 0 && (
            <p className="mt-1 break-words text-meta leading-relaxed text-muted">
              {isPersonalEdition
                ? "安装后默认连接个人版，直接读写电脑本地文件与项目。"
                : "直接读写电脑本地文件与项目，免反复上传。"}
            </p>
          )}
        </div>
      </div>
      {installers.length ? (
        <>
          <ul aria-label="桌面版安装包" className="divide-y divide-border border-t border-border pt-3">
            {installers.map((item, idx) => (
              <InstallerRow key={item.platform + item.fileName} item={item}
                primary={primary ? item === primary : idx === 0}
                secondary={primary ? item === others[0] : idx === 1}
                distinguishMac={dualMac}
                recommended={item.platform === "win32-x64" ? env.visitorOs === "win32" :
                  env.visitorOs === "darwin" && macArch !== null && item.platform === `darwin-${macArch}`} />
            ))}
          </ul>
          {env.visitorOs === "darwin" && !macArch && dualMac && (
            <p className="text-caption text-muted">不确定选哪款？在苹果菜单 →「关于本机」中查看芯片或处理器。</p>
          )}
          {release?.notes?.trim() && (
            <details className="group border-t border-border pt-3 text-meta text-muted">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded hover:text-fg focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
                <ChevronRight size={14} aria-hidden="true" className="group-open:rotate-90" />更新说明
              </summary>
              <p className="mt-2 whitespace-pre-wrap break-words leading-relaxed">{release.notes.trim()}</p>
            </details>
          )}
        </>
      ) : releaseLoading ? (
        <output className="inline-flex items-center gap-2 text-meta text-muted"><Spinner size={14} />正在获取安装包…</output>
      ) : primary?.href ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-meta text-muted">
          <span>请前往官方发布页获取最新安装包。</span>
          <a href={primary.href} target="_blank" rel="noopener noreferrer" data-testid="desktop-download-cta"
            className={cn(buttonVariants({ variant: "secondary", size: "sm" }), "gap-1.5 max-sm:min-h-11")}>
            <ExternalLink size={14} aria-hidden="true" />前往发布页下载
          </a>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 text-meta text-muted">
          <output>{release ? "当前站点暂无匹配的安装包。" : "无法获取安装包，请检查网络。"}</output>
          <Button type="button" size="sm" variant="secondary" onClick={() => void refreshRelease(true)}>重新获取版本</Button>
          {release?.edition === "personal" && location.protocol === "https:" && (
            <div className="flex min-w-0 basis-full flex-wrap items-center gap-2 border-t border-border pt-3">
              <span>已有桌面版？在「设置 → 我的电脑 → 服务器与诊断」中管理服务器，粘贴本站地址。</span>
              <CopyChip value={location.origin} label="复制本站地址" mono={false} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function DesktopDevicesSection({
  auth,
  onCloseSettings,
}: {
  auth: AuthSession | null;
  onCloseSettings?: () => void;
}) {
  const env = useClientEnv();
  const integrated = desktopVersionAtLeast("0.6.2", env);
  const { release, loading: releaseLoading, refresh: refreshRelease } = useDesktopRelease({
    enabled: !env.isDesktopApp || Boolean(env.desktopVersion),
  });

  const {
    nativeLocal, devices, deviceLimit, localModeAvailable, killSwitch, loading, switching, loaded, loadFailed,
    refresh, setDeviceRoutingMode,
  } = useDesktopExecutionEnv(auth, { manageDevices: true, watchFocus: true });
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, confirmEl] = useConfirm();
  const [prompt, promptEl] = usePrompt();
  const busy = loading || switching || pending !== null;
  const visible = auth && loaded && (localModeAvailable || devices.length > 0);
  const full = deviceLimit != null && devices.length >= deviceLimit;
  const thisMachineDevice =
    env.isDesktopApp && nativeLocal?.device_id
      ? devices.find((d) => d.id === nativeLocal.device_id)
      : undefined;
  const needsEnableThisMachine = env.isDesktopApp && !integrated && !thisMachineDevice;
  const showGuide = adding && !killSwitch && !full && localModeAvailable;
  const available = devices.filter(d => d.online && d.routing_mode === "desktop").length;

  function enableThisMachine() {
    setError(null);
    triggerDesktopShellAction("local-host");
    setNotice("已打开这台电脑的启用设置，完成后将自动刷新列表。");
  }

  async function manage(device: DesktopDeviceSummary, action: "rename" | "revoke" | "toggle") {
    if (!auth || busy || loadFailed) return;
    const epoch = auth.snapshot().epoch;
    const name = device.public_name || "未命名电脑";
    const identity = [formatPlatformLabel(device.platform), lastActiveLabel(device.last_seen_at)].filter(Boolean).join(" · ");
    const pause = device.routing_mode === "desktop";
    const revoke = action === "revoke";
    setPending(device.id);
    try {
      let nextName: string | null = null;
      if (action === "rename") {
        nextName = await prompt({
          title: "重命名电脑", body: identity + "。仅修改列表中的名称，不改变系统名称。",
          initial: name, maxLength: 64, confirmText: "保存名称",
        });
        if (!nextName || nextName === name) return;
      } else if (revoke || pause) {
        const accepted = await confirm({
          title: (revoke ? "移除" : "暂停") + "「" + name + "」？",
          body: identity + "。这会断开该电脑，可能中断正在执行的任务。其他电脑和云端不受影响。" +
            (revoke ? "再次使用需要重新授权。" : "保留绑定，稍后可随时重新启用。"),
          confirmText: revoke ? "确认移除" : "确认暂停", cancelText: "取消", danger: true,
        });
        if (!accepted) return;
      }
      if (auth.snapshot().epoch !== epoch) return;
      setError(null);
      setNotice(null);
      if (action === "toggle") {
        const isThisMachine =
          env.isDesktopApp &&
          Boolean(nativeLocal?.device_id) &&
          device.id === nativeLocal?.device_id;
        if (!pause && !device.online && isThisMachine) {
          const result = await api.setDesktopRoutingMode(auth, "desktop", device.id);
          if (!result?.ok) {
            setError("电脑状态已变化，请刷新后重试。");
            return;
          }
          await refresh({ force: true });
          setNotice(`「${name}」已启用，正在重新连接。`);
          return;
        }
        const result = await setDeviceRoutingMode(pause ? "cloud" : "desktop", device.id);
        if (!result) {
          setError("电脑状态已变化，请刷新后重试。");
          return;
        }
        setNotice(`「${name}」${result.mode === "cloud" ? "已暂停。" : "已启用。"}`);
        return;
      }
      if (revoke) {
        await api.revokeDesktopDevice(auth, device.id);
        setNotice("已移除「" + name + "」。");
      } else if (nextName) {
        await api.renameDesktopDevice(auth, device.id, nextName);
        setNotice("已更新电脑名称。");
      }
      await refresh({ force: true });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : (err as { code?: unknown } | null)?.code;
      setError(desktopDeviceErrorByCode(code) ?? apiErrorMessage(err, "未能更新电脑状态，请刷新后重试。"));
    } finally {
      setPending(null);
    }
  }

  return (
    <section id="settings-devices" className="flex min-w-0 flex-col gap-4">
      <h3 className="sr-only">管理我的电脑和桌面版</h3>
      {integrated && (
        <DesktopPreferencesCard
          key={auth?.snapshot().epoch}
          env={env}
          release={release}
          activationBlocked={!loaded || loadFailed || killSwitch || !localModeAvailable || (full && !thisMachineDevice)}
        />
      )}
      {loadFailed ? (
        <Alert tone="warning">
          无法获取电脑状态，请检查网络。
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh()}>重试</Button>
        </Alert>
      ) : !loaded && auth ? (
        <div className="flex items-center gap-2 text-caption text-muted"><Spinner size={14} />正在读取我的电脑…</div>
      ) : null}
      {visible && !loadFailed && (
        <div data-testid="desktop-devices-card" className="oc-surface-card flex min-w-0 flex-col gap-4 rounded-2xl p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-section font-semibold text-fg">已绑定电脑</h3>
              <span className="text-caption text-muted">{devices.length} 台已绑定 · {killSwitch ? 0 : available} 台可用</span>
            </div>
            <DesktopDevicesHeaderActions
              busy={busy}
              loading={loading}
              needsEnableThisMachine={needsEnableThisMachine}
              showGuide={showGuide}
              addDisabled={killSwitch || !localModeAvailable || full}
              onRefresh={() => void refresh()}
              onEnableThisMachine={enableThisMachine}
              onToggleAdding={() => setAdding(!adding)}
            />
          </div>
          {killSwitch && (
            <Alert tone="warning" data-testid="desktop-killswitch-alert">
              本机连接服务正在临时维护。在电脑上运行的对话不会自动转到云端。
            </Alert>
          )}
          {full && <Alert tone="warning">已绑定 {deviceLimit} 台电脑。要添加新电脑，请先移除不再使用的电脑。</Alert>}
          {showGuide && (
            <div id="devices-add-guide" className="oc-surface-recessed space-y-2 rounded-xl p-4 text-body">
              <h4 className="font-medium text-fg">在其他电脑上启用</h4>
              {deviceLimit && <p className="text-caption text-muted">最多绑定 {deviceLimit} 台，还可添加 {deviceLimit - devices.length} 台。</p>}
              <ol className="list-decimal space-y-1.5 pl-5 text-caption leading-relaxed text-muted">
                <li>在目标电脑安装并打开{BRAND.name}桌面版，登录同一账号。</li>
                <li>在目标电脑的「设置 → 我的电脑」按提示启用，确认本机已就绪。</li>
                <li>如需从其他设备使用它，在目标电脑开启「允许同账号跨设备访问」。</li>
              </ol>
              {!env.isDesktopApp && (
                <a className="inline-flex text-caption font-medium text-accent hover:underline"
                  href="#devices-installer" onClick={e => {
                    e.preventDefault();
                    document.getElementById("devices-installer")?.scrollIntoView({ block: "start" });
                  }}>查看 Windows 和 macOS 下载</a>
              )}
            </div>
          )}
          {error && <Alert tone="danger">{error}</Alert>}
          {notice && <Alert tone="success" role="status">{notice}</Alert>}
          {devices.length === 0 ? (
            <div data-testid="desktop-devices-empty" className="oc-surface-recessed flex items-center gap-3 rounded-xl p-4 text-caption text-muted">
              <Laptop size={20} aria-hidden="true" />
              {needsEnableThisMachine
                ? "还没有启用电脑。点击上方「启用这台电脑」即可直接读写本地文件夹。"
                : "还没有连接电脑。在桌面版启用后就能在对话中选择它。"}
            </div>
          ) : (
            <ul className="divide-y divide-border border-t border-border" aria-label="我的电脑列表">
              {devices.map((device) => (
                <DesktopDeviceRow
                  key={device.id}
                  device={device}
                  isDesktopApp={env.isDesktopApp}
                  integrated={integrated}
                  nativeDeviceId={nativeLocal?.device_id}
                  killSwitch={killSwitch}
                  localModeAvailable={localModeAvailable}
                  busy={busy}
                  onManage={(action) => void manage(device, action)}
                />
              ))}
            </ul>
          )}
          <p className="border-t border-border pt-3 text-caption leading-relaxed text-muted">
            新对话可在「＋ → 运行位置」中选择云端或在线的电脑。电脑离线时，消息不会自动转到云端。
            {!env.isDesktopApp && "网页端支持重命名与移除绑定；如需临时暂停或重新启用某台电脑，请在该电脑的桌面版「设置 → 我的电脑」中操作。"}
          </p>
        </div>
      )}
      {env.isDesktopApp && !integrated && (
        <LegacyDesktopClientCard env={env} latestRelease={release} onCloseSettings={onCloseSettings} />
      )}
      {!env.isDesktopApp && (
        <div id="devices-installer" className="min-w-0">
          <DesktopWebDownloadCard env={env} release={release} releaseLoading={releaseLoading} refreshRelease={refreshRelease} />
        </div>
      )}
      {confirmEl}
      {promptEl}
    </section>
  );
}

function DesktopDevicesHeaderActions({
  busy,
  loading,
  needsEnableThisMachine,
  showGuide,
  addDisabled,
  onRefresh,
  onEnableThisMachine,
  onToggleAdding,
}: {
  busy: boolean;
  loading: boolean;
  needsEnableThisMachine: boolean;
  showGuide: boolean;
  addDisabled: boolean;
  onRefresh: () => void;
  onEnableThisMachine: () => void;
  onToggleAdding: () => void;
}) {
  return (
    <div className="flex items-center gap-2 max-sm:[&_button]:min-h-11">
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onRefresh}>
        <RefreshCw size={14} className={cn("mr-1.5", loading && "animate-spin")} aria-hidden="true" />
        刷新
      </Button>
      {needsEnableThisMachine ? (
        <>
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-testid="desktop-enable-this-machine-btn"
            disabled={addDisabled}
            onClick={onEnableThisMachine}
          >
            启用这台电脑
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={showGuide}
            aria-controls="devices-add-guide"
            disabled={addDisabled}
            onClick={onToggleAdding}
          >
            添加其他电脑
          </Button>
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="primary"
          aria-expanded={showGuide}
          aria-controls="devices-add-guide"
          disabled={addDisabled}
          onClick={onToggleAdding}
        >
          <Plus size={15} className="mr-1" aria-hidden="true" />
          添加电脑
        </Button>
      )}
    </div>
  );
}

function DesktopDeviceOfflineHint({
  device,
  isThisMachine,
  paused,
  integrated,
}: {
  device: DesktopDeviceSummary;
  isThisMachine: boolean;
  paused: boolean;
  integrated: boolean;
}) {
  if (device.online) return null;
  let text: string;
  if (device.local_only) {
    text = `请在「${device.public_name || "目标电脑"}」的桌面版「设置 → 我的电脑」中开启「允许同账号跨设备访问」。`;
  } else if (isThisMachine && paused) {
    text = integrated ? "在上方点击「启用这台电脑」重新连接。" : "点击「启用」重新连接。";
  } else {
    text = `在这台电脑上打开${BRAND.name}桌面版即可重新连接。`;
  }
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2 text-caption text-muted">
      <span>{text}</span>
    </div>
  );
}

function DesktopDeviceRowActions({
  device,
  isDesktopApp,
  integrated,
  isThisMachine,
  paused,
  killSwitch,
  localModeAvailable,
  busy,
  onManage,
}: {
  device: DesktopDeviceSummary;
  isDesktopApp: boolean;
  integrated: boolean;
  isThisMachine: boolean;
  paused: boolean;
  killSwitch: boolean;
  localModeAvailable: boolean;
  busy: boolean;
  onManage: (action: "rename" | "revoke" | "toggle") => void;
}) {
  const showToggle = isDesktopApp && !(integrated && isThisMachine) && !device.local_only;
  const toggleDisabled =
    busy || (paused && ((!device.online && !isThisMachine) || killSwitch || !localModeAvailable));
  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-1 max-sm:[&_button]:min-h-11">
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => onManage("rename")}>
        重命名
      </Button>
      {showToggle && (
        <Button size="sm" variant="secondary" disabled={toggleDisabled} onClick={() => onManage("toggle")}>
          {paused ? "启用" : "暂停"}
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        className="gap-1.5 text-muted hover:bg-danger-soft/40 hover:text-danger"
        onClick={() => onManage("revoke")}
      >
        <Unlink size={13} aria-hidden="true" />
        移除
      </Button>
    </div>
  );
}

function DesktopDeviceRow({
  device,
  isDesktopApp,
  integrated,
  nativeDeviceId,
  killSwitch,
  localModeAvailable,
  busy,
  onManage,
}: {
  device: DesktopDeviceSummary;
  isDesktopApp: boolean;
  integrated: boolean;
  nativeDeviceId?: string | null;
  killSwitch: boolean;
  localModeAvailable: boolean;
  busy: boolean;
  onManage: (action: "rename" | "revoke" | "toggle") => void;
}) {
  const paused = device.routing_mode === "cloud";
  const ready = !paused && device.online && !killSwitch;
  const isThisMachine = isDesktopApp && Boolean(nativeDeviceId) && device.id === nativeDeviceId;
  const statusLabel = paused
    ? "已暂停"
    : device.local_only
      ? "仅本机可用"
      : device.online
        ? "在线"
        : "离线";
  return (
    <li
      data-testid={"desktop-device-" + device.id}
      className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2 py-4 last:pb-0"
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="oc-icon-badge size-9 shrink-0 rounded-xl" aria-hidden="true">
          <Laptop size={18} strokeWidth={1.75} />
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-all text-body font-semibold text-fg">
              {device.public_name || "未命名电脑"}
            </span>
            {isThisMachine && (
              <Badge tone="accent" size="sm">
                本机
              </Badge>
            )}
            <Badge
              tone={ready ? "success" : "neutral"}
              size="sm"
              data-testid={"desktop-device-status-" + device.id}
            >
              <StatusDot tone={ready ? "success" : "neutral"} />
              {statusLabel}
            </Badge>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted">
            <span>{formatPlatformLabel(device.platform)}</span>
            <span>
              最后活跃：{device.last_seen_at ? <TimeAgo value={device.last_seen_at} /> : "暂无记录"}
            </span>
            <details className="group inline-block">
              <summary className="inline-flex cursor-pointer list-none items-center gap-0.5 text-caption text-faint hover:text-muted [&::-webkit-details-marker]:hidden">
                <span>诊断信息</span>
                <ChevronRight size={11} aria-hidden="true" className="group-open:rotate-90" />
              </summary>
              <span className="ml-2 inline-flex align-middle">
                <CopyChip value={deviceDiagnostics(device)} label="复制诊断信息" mono={false} />
              </span>
            </details>
          </div>
          <DesktopDeviceOfflineHint
            device={device}
            isThisMachine={isThisMachine}
            paused={paused}
            integrated={integrated}
          />
        </div>
      </div>
      <DesktopDeviceRowActions
        device={device}
        isDesktopApp={isDesktopApp}
        integrated={integrated}
        isThisMachine={isThisMachine}
        paused={paused}
        killSwitch={killSwitch}
        localModeAvailable={localModeAvailable}
        busy={busy}
        onManage={onManage}
      />
    </li>
  );
}
