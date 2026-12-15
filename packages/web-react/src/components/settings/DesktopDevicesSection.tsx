import {
  Check,
  Cloud,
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
import { useState } from "react";
import { useClientEnv, type UseClientEnvResult } from "../../hooks/useClientEnv";
import { useDesktopExecutionEnv } from "../../hooks/useDesktopExecutionEnv";
import { useDesktopRelease } from "../../hooks/useDesktopRelease";
import {
  api,
  apiErrorMessage,
  type DesktopDeviceSummary,
  type DesktopReleaseLatest,
  type DesktopRoutingMode,
} from "../../lib/api";
import { BRAND } from "../../lib/brand";
import {
  formatDesktopFileSize,
  isNewerDesktopVersion,
  resolvePlatformDownloads,
  triggerDesktopShellAction,
  type ResolvedPlatformDownload,
} from "../../lib/desktopClientEnv";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  buttonVariants,
  SegmentedControl,
  Spinner,
  StatusDot,
  TimeAgo,
  formatDate,
  useConfirm,
} from "../ui";

function formatPlatformLabel(platform: string): string {
  const normalized = platform.trim().toLowerCase();
  if (normalized === "windows" || normalized === "win32") return "Windows";
  if (normalized === "darwin" || normalized === "macos") return "macOS";
  if (normalized === "linux") return "Linux";
  if (normalized === "sim") return "模拟设备";
  return platform || "桌面端";
}

function truncateSha256(hash: string): string {
  if (hash.length <= 24) return hash;
  return `${hash.slice(0, 12)}…${hash.slice(-10)}`;
}

function DesktopCurrentClientCard({
  env,
  latestRelease,
}: {
  env: UseClientEnvResult;
  latestRelease: DesktopReleaseLatest | null;
}) {
  const host =
    typeof location !== "undefined" && location.host ? location.host : "claudeai.chat";
  const platformLabel = env.desktopPlatform ? formatPlatformLabel(env.desktopPlatform) : "桌面端";
  const versionLabel = env.desktopVersion ? `v${env.desktopVersion}` : "当前版本";
  const normalizedLatestVersion = latestRelease?.version?.trim().replace(/^[vV]/, "") || null;
  const hasNewVersion = Boolean(
    normalizedLatestVersion && isNewerDesktopVersion(env.desktopVersion, normalizedLatestVersion),
  );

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
              <h3 className="text-section font-semibold text-fg">当前桌面客户端</h3>
              {env.desktopVersion && (
                <Badge tone="neutral" size="sm" data-testid="desktop-current-version">
                  v{env.desktopVersion}
                </Badge>
              )}
              <Badge tone="success" size="sm" data-testid="desktop-running-badge">
                当前正在从简桌面端运行
              </Badge>
            </div>
            <p className="mt-0.5 text-caption text-muted">
              可直接调起桌面端原生配置、本地工作目录代理与版本更新检查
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
              当前为 {versionLabel}，可直接下载并校验安装包完成更新
            </span>
          </div>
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
          <span className="text-muted">客户端版本</span>
          <span className="font-mono font-medium text-fg">{versionLabel}</span>
        </div>
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-muted">当前实例</span>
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
          onClick={() => triggerDesktopShellAction("settings")}
          className="oc-btn-tactile oc-btn-secondary-craft gap-1.5 [@media(hover:none)]:min-h-11"
        >
          <Settings2 size={14} strokeWidth={1.8} aria-hidden="true" />
          桌面端设置与实例切换
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="desktop-action-local-host"
          onClick={() => triggerDesktopShellAction("local-host")}
          className="oc-btn-tactile oc-btn-secondary-craft gap-1.5 [@media(hover:none)]:min-h-11"
        >
          <FolderOpen size={14} strokeWidth={1.8} aria-hidden="true" />
          本地工作目录与代理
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
          检查桌面端更新
        </Button>
      </div>
    </div>
  );
}

function DownloadCtaLink({
  download,
  testId,
  variant = "primary",
}: {
  download: ResolvedPlatformDownload;
  testId: string;
  variant?: "primary" | "secondary";
}) {
  if (!download.href) return null;
  if (download.isDirect) {
    return (
      <a
        href={download.href}
        download={download.fileName}
        data-testid={testId}
        className={cn(
          buttonVariants({ variant, size: "sm" }),
          variant === "secondary" && "oc-btn-secondary-craft",
          "oc-btn-tactile shrink-0 gap-1.5 [@media(hover:none)]:min-h-11",
        )}
      >
        <Download size={14} strokeWidth={1.85} aria-hidden="true" />
        下载 {download.label} 安装包
      </a>
    );
  }
  return (
    <a
      href={download.href}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={testId}
      className={cn(
        buttonVariants({ variant: "secondary", size: "sm" }),
        "oc-btn-tactile oc-btn-secondary-craft shrink-0 gap-1.5 [@media(hover:none)]:min-h-11",
      )}
    >
      <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
      前往发布页下载
    </a>
  );
}

function DesktopWebDownloadCard({
  env,
  release,
  releaseLoading,
  refreshRelease,
}: {
  env: UseClientEnvResult;
  release: DesktopReleaseLatest | null;
  releaseLoading: boolean;
  refreshRelease: (force?: boolean) => Promise<DesktopReleaseLatest | null>;
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const downloads = resolvePlatformDownloads(release);
  const preferMac = env.visitorOs === "darwin" && Boolean(downloads?.macos);
  const primary = preferMac
    ? downloads?.macos ?? null
    : (downloads?.windows ?? downloads?.macos ?? null);
  const secondary =
    primary?.platform === "darwin-arm64"
      ? (downloads?.windows ?? null)
      : (downloads?.macos ?? null);
  const primaryFileSize = formatDesktopFileSize(primary?.size);
  const secondaryFileSize = formatDesktopFileSize(secondary?.size);

  async function copySha256(key: string, hash: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(hash);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1_500);
    } catch {
      setCopiedKey(null);
      setCopyError("复制失败，请手动选中校验码复制。");
    }
  }

  const cardTitle = primary
    ? `${BRAND.name} ${primary.label} 桌面版`
    : `${BRAND.name} 桌面版`;
  const cardSubtitle = secondary
    ? "支持 Windows (x64) 与 macOS (Apple Silicon) · 原生工作区、托盘常驻与本地运行环境"
    : primary
      ? `支持 ${primary.archLabel} · 原生工作区、托盘常驻与本地运行环境`
      : "原生工作区、托盘常驻与本地运行环境";

  return (
    <div
      data-testid="desktop-download-card"
      className="oc-surface-card flex flex-col gap-3.5 rounded-2xl p-4 sm:p-5"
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
              <h3 className="text-section font-semibold text-fg">{cardTitle}</h3>
              {primary && (
                <Badge tone="neutral" size="sm">
                  v{primary.version}
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-caption text-muted">{cardSubtitle}</p>
          </div>
        </div>

        {primary?.href ? (
          <DownloadCtaLink download={primary} testId="desktop-download-cta" variant="primary" />
        ) : releaseLoading ? (
          <span className="inline-flex items-center gap-1.5 text-caption text-muted">
            <Spinner size={14} /> 获取版本中…
          </span>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => void refreshRelease(true)}
          >
            重新获取版本
          </Button>
        )}
      </div>

      {primary && (
        <div className="oc-surface-recessed flex flex-col gap-2 rounded-xl px-3.5 py-3 text-caption">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="truncate font-mono text-meta font-medium text-fg">
              {primary.fileName}
            </span>
            <div className="flex flex-wrap items-center gap-2 text-muted">
              <span>{primary.archLabel}</span>
              {primaryFileSize && (
                <>
                  <span aria-hidden="true" className="text-border-strong">
                    ·
                  </span>
                  <span className="tabular-nums">{primaryFileSize}</span>
                </>
              )}
              {primary.signed && (
                <span className="inline-flex items-center gap-1 text-success">
                  <ShieldCheck size={13} strokeWidth={1.85} aria-hidden="true" />
                  已签名
                </span>
              )}
            </div>
          </div>

          {!primary.isDirect && (
            <p className="text-caption text-muted">
              当前实例未配置直连下载镜像，点击上方按钮将前往官方发布页获取最新安装包。
            </p>
          )}

          {primary.sha256 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-muted">SHA-256</span>
                <code
                  title={primary.sha256}
                  data-testid="desktop-download-sha256"
                  className="truncate font-mono text-caption text-fg"
                >
                  {truncateSha256(primary.sha256)}
                </code>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 gap-1 px-2 text-caption"
                onClick={() => void copySha256(primary.platform, primary.sha256!)}
              >
                {copiedKey === primary.platform ? (
                  <>
                    <Check size={12.5} strokeWidth={2} aria-hidden="true" />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy size={12.5} strokeWidth={1.8} aria-hidden="true" />
                    复制校验码
                  </>
                )}
              </Button>
            </div>
          )}

          {copyError && <p className="text-caption text-danger">{copyError}</p>}

          {release?.notes?.trim() && (
            <p className="border-t border-border/70 pt-2 text-caption leading-relaxed text-muted">
              {release.notes.trim()}
            </p>
          )}
        </div>
      )}

      {secondary && (
        <div
          data-testid="desktop-download-secondary"
          className="oc-surface-recessed flex flex-col gap-2 rounded-xl px-3.5 py-3 text-caption"
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-fg">其他平台：{secondary.label}</span>
                <span className="text-muted">{secondary.archLabel}</span>
                {secondaryFileSize && (
                  <span className="tabular-nums text-muted">· {secondaryFileSize}</span>
                )}
              </div>
              <p className="mt-0.5 truncate font-mono text-caption text-muted">
                {secondary.fileName}
              </p>
            </div>
            <DownloadCtaLink
              download={secondary}
              testId="desktop-download-secondary-cta"
              variant="secondary"
            />
          </div>

          {secondary.sha256 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-muted">SHA-256</span>
                <code
                  title={secondary.sha256}
                  data-testid="desktop-download-secondary-sha256"
                  className="truncate font-mono text-caption text-fg"
                >
                  {truncateSha256(secondary.sha256)}
                </code>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 gap-1 px-2 text-caption"
                onClick={() => void copySha256(secondary.platform, secondary.sha256!)}
              >
                {copiedKey === secondary.platform ? (
                  <>
                    <Check size={12.5} strokeWidth={2} aria-hidden="true" />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy size={12.5} strokeWidth={1.8} aria-hidden="true" />
                    复制校验码
                  </>
                )}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function DesktopDevicesSection({ auth }: { auth: AuthSession | null }) {
  const env = useClientEnv();
  const { release, loading: releaseLoading, refresh: refreshRelease } = useDesktopRelease({
    enabled: !env.isDesktopApp || Boolean(env.desktopVersion),
  });

  const {
    routingMode,
    devices,
    localModeAvailable,
    killSwitch,
    loading: devicesLoading,
    switching: switchingMode,
    loaded: devicesLoaded,
    loadFailed,
    onlineDevice,
    refresh: refreshDevices,
    switchExecutionEnv,
  } = useDesktopExecutionEnv(auth, { manageDevices: true });
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [confirmDialog, confirmDialogEl] = useConfirm();

  async function handleModeChange(nextMode: DesktopRoutingMode, device?: DesktopDeviceSummary) {
    if (!auth || !devicesLoaded || switchingMode) return;
    if (nextMode === (device?.routing_mode ?? routingMode)) return;
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await switchExecutionEnv(nextMode, device?.id);
      if (!res) return;
      setActionNotice(
        device ? `${device.public_name || "这台电脑"}${res.mode === "cloud" ? "已暂停执行" : "已启用执行"}，其他电脑不受影响。`
          : res.mode === "cloud"
          ? "已切换至云端容器模式（全部模型），已绑定设备仍保留授权。"
          : "已切换至本机桌面模式（仅远程服务池模型），请在需要使用这台电脑的会话中选择它。",
      );
    } catch (err) {
      setActionError(apiErrorMessage(err, "切换运行模式失败，请稍后重试"));
    }
  }

  async function handleRevoke(device: DesktopDeviceSummary) {
    if (!auth || revokingId) return;
    const confirmed = await confirmDialog({
      title: `解绑「${device.public_name || "这台电脑"}」？`,
      body: "解绑后该电脑会立即断开本地模式连接，下次使用需重新授权；云端对话记录与文件不受影响。",
      confirmText: "确认解绑",
      cancelText: "取消",
      danger: true,
    });
    if (confirmed !== true) return;
    setRevokingId(device.id);
    setActionError(null);
    setActionNotice(null);
    try {
      await api.revokeDesktopDevice(auth, device.id);
      setActionNotice(`已解绑「${device.public_name || "该设备"}」。`);
      await refreshDevices({ force: true });
    } catch (err) {
      setActionError(apiErrorMessage(err, "解绑设备失败，请重试"));
    } finally {
      setRevokingId(null);
    }
  }

  const showDeviceManagement = Boolean(
    auth && devicesLoaded && (localModeAvailable || devices.length > 0),
  );

  return (
    <section id="settings-about-desktop" className="mt-5 flex flex-col gap-4 border-t border-border pt-5">
      {env.isDesktopApp ? (
        <DesktopCurrentClientCard env={env} latestRelease={release} />
      ) : (
        <DesktopWebDownloadCard
          env={env}
          release={release}
          releaseLoading={releaseLoading}
          refreshRelease={refreshRelease}
        />
      )}

      {/* ── 桌面设备管理与云端/本地模式切换卡 ── */}
      {loadFailed && (
        <Alert tone="warning">
          无法更新设备状态，请检查网络。
          <Button size="sm" variant="ghost" disabled={devicesLoading} onClick={() => void refreshDevices()}>重试</Button>
        </Alert>
      )}
      {showDeviceManagement && (
        <div
          data-testid="desktop-devices-card"
          className="oc-surface-card flex flex-col gap-4 rounded-2xl p-4 sm:p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <span className="oc-icon-badge size-9 shrink-0 rounded-xl" aria-hidden="true">
                <Laptop size={18} strokeWidth={1.75} />
              </span>
              <div className="min-w-0">
                <h3 className="text-section font-semibold text-fg">桌面设备与运行模式</h3>
                <p className="mt-0.5 text-caption text-muted">
                  在对话输入框的「＋」或运行环境按钮中，选择云端或已授权的在线电脑。
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="gap-1.5 text-caption"
              disabled={devicesLoading}
              onClick={() => void refreshDevices({ force: true })}
            >
              <RefreshCw
                size={13}
                strokeWidth={1.85}
                className={cn(devicesLoading && "animate-spin")}
                aria-hidden="true"
              />
              刷新
            </Button>
          </div>

          {env.isDesktopApp && killSwitch && (
            <Alert tone="warning" data-testid="desktop-killswitch-alert">
              本机模式临时维护中。已选择本机的会话不会自动切换至云端。
            </Alert>
          )}

          {actionError && <Alert tone="danger">{actionError}</Alert>}
          {actionNotice && (
            <Alert tone="success" role="status">
              {actionNotice}
            </Alert>
          )}

          {env.isDesktopApp && devices.length === 1 && (
            <div className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-body font-medium text-fg">
                  <Cloud size={15} strokeWidth={1.8} className="text-muted" aria-hidden="true" />
                  <span>设备连接模式</span>
                </div>
                <SegmentedControl<DesktopRoutingMode>
                  aria-label="桌面运行模式"
                  size="sm"
                  value={routingMode}
                  disabled={switchingMode}
                  onValueChange={(mode) => void handleModeChange(mode)}
                  options={[
                    { value: "cloud", label: "云端容器（全部模型）" },
                    {
                      value: "desktop",
                      label: "本机桌面（仅远程服务池模型）",
                      disabled: killSwitch || !onlineDevice || loadFailed || !localModeAvailable,
                    },
                  ]}
                />
              </div>
              <p className="text-caption leading-relaxed text-muted">
                这里控制设备连接。切到云端会断开本机连接，影响所有使用此电脑的会话。仅切换当前会话，请使用输入框中的运行环境按钮。
              </p>
            </div>
          )}

          {devices.length === 0 ? (
            <div
              data-testid="desktop-devices-empty"
              className="oc-surface-recessed rounded-xl px-4 py-4 text-caption leading-relaxed text-muted"
            >
              {env.isDesktopApp ? "还没有绑定电脑。在本机工作区中连接此设备。" : `还没有绑定电脑。打开 ${BRAND.name} 桌面版，在本机工作区中连接设备。`}
            </div>
          ) : (
            <ul className="flex flex-col gap-2.5" aria-label="已绑定桌面设备">
              {devices.map((device) => (
                <li
                  key={device.id}
                  data-testid={`desktop-device-${device.id}`}
                  className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {env.isDesktopApp && devices.length > 1 && (
                        <Button type="button" size="sm" variant="secondary"
                          disabled={switchingMode || (device.routing_mode === "cloud" && (!device.online || killSwitch || loadFailed))}
                          onClick={() => void handleModeChange(device.routing_mode === "desktop" ? "cloud" : "desktop", device)}>
                          {device.routing_mode === "desktop" ? "暂停此电脑" : "启用此电脑"}
                        </Button>
                      )}
                      <StatusDot tone={device.online ? "success" : "neutral"} />
                      <span className="truncate text-body font-medium text-fg">
                        {device.public_name || "未命名电脑"}
                      </span>
                      <Badge tone="neutral" size="sm">
                        {formatPlatformLabel(device.platform)}
                      </Badge>
                      <Badge
                        tone={device.online ? "success" : "neutral"}
                        size="sm"
                        data-testid={`desktop-device-status-${device.id}`}
                      >
                        {device.online ? "在线" : "离线"}
                      </Badge>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-muted">
                      <span>
                        证书到期：
                        {device.cert_expires_at
                          ? formatDate(device.cert_expires_at, "date")
                          : "—"}
                      </span>
                      <span>
                        最后活跃：
                        {device.last_seen_at ? (
                          <TimeAgo value={device.last_seen_at} />
                        ) : (
                          "暂无记录"
                        )}
                      </span>
                    </div>
                  </div>

                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="oc-btn-tactile shrink-0 gap-1.5 text-danger hover:border-danger/40 hover:bg-danger-soft/40 [@media(hover:none)]:min-h-11"
                    loading={revokingId === device.id}
                    disabled={Boolean(revokingId) || switchingMode}
                    onClick={() => void handleRevoke(device)}
                  >
                    <Unlink size={13.5} strokeWidth={1.85} aria-hidden="true" />
                    解绑设备
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {confirmDialogEl}
    </section>
  );
}
