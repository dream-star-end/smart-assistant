import {
  Check,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Laptop,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Unlink,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useDesktopRelease } from "../../hooks/useDesktopRelease";
import {
  api,
  apiErrorMessage,
  type DesktopDeviceSummary,
  type DesktopDevicesResponse,
  type DesktopRoutingMode,
} from "../../lib/api";
import { BRAND } from "../../lib/brand";
import {
  formatDesktopFileSize,
  isRunningInDesktopApp,
  resolveWindowsDownload,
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

export function DesktopDevicesSection({ auth }: { auth: AuthSession | null }) {
  const runningInDesktop = isRunningInDesktopApp();
  const { release, loading: releaseLoading, refresh: refreshRelease } = useDesktopRelease();
  const download = resolveWindowsDownload(release);
  const fileSizeLabel = formatDesktopFileSize(download?.size);

  const [copiedSha, setCopiedSha] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const [devicesState, setDevicesState] = useState<DesktopDevicesResponse | null>(null);
  const [devicesLoading, setDevicesLoading] = useState<boolean>(Boolean(auth));
  const [switchingMode, setSwitchingMode] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [confirmDialog, confirmDialogEl] = useConfirm();

  const loadDevices = useCallback(async () => {
    if (!auth) {
      setDevicesState(null);
      setDevicesLoading(false);
      return;
    }
    const epoch = auth.snapshot().epoch;
    setDevicesLoading(true);
    try {
      const next = await api.getDesktopDevices(auth);
      if (auth.snapshot().epoch !== epoch) return;
      setDevicesState(next);
    } catch {
      // 未开旗或旧服务端不阻断关于页渲染
    } finally {
      setDevicesLoading(false);
    }
  }, [auth]);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  async function copySha256(hash: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(hash);
      setCopiedSha(true);
      window.setTimeout(() => setCopiedSha(false), 1_500);
    } catch {
      setCopiedSha(false);
      setCopyError("复制失败，请手动选中校验码复制。");
    }
  }

  async function handleModeChange(nextMode: DesktopRoutingMode) {
    if (!auth || !devicesState || switchingMode) return;
    if (nextMode === devicesState.active_routing_mode) return;
    setSwitchingMode(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await api.setDesktopRoutingMode(auth, nextMode);
      setDevicesState((prev) =>
        prev
          ? {
              ...prev,
              active_routing_mode: res.mode,
              devices: prev.devices.map((d) => ({ ...d, routing_mode: res.mode })),
            }
          : prev,
      );
      setActionNotice(
        res.mode === "cloud"
          ? "已切换至云端容器模式，已绑定设备仍保留授权。"
          : "已切换至本地电脑模式，后续对话将优先连往你的电脑。",
      );
    } catch (err) {
      setActionError(apiErrorMessage(err, "切换运行模式失败，请稍后重试"));
    } finally {
      setSwitchingMode(false);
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
      await loadDevices();
    } catch (err) {
      setActionError(apiErrorMessage(err, "解绑设备失败，请重试"));
    } finally {
      setRevokingId(null);
    }
  }

  const showDeviceManagement = Boolean(
    auth &&
      devicesState &&
      (devicesState.local_mode_available || devicesState.devices.length > 0),
  );

  return (
    <section id="settings-about-desktop" className="mt-5 flex flex-col gap-4 border-t border-border pt-5">
      {/* ── Windows 桌面版下载卡 ── */}
      <div
        data-testid="desktop-download-card"
        className="oc-surface-card flex flex-col gap-3.5 rounded-2xl p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <span className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl" aria-hidden="true">
              <Monitor size={18} strokeWidth={1.75} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-section font-semibold text-fg">
                  {BRAND.name} Windows 桌面版
                </h3>
                {download && (
                  <Badge tone="neutral" size="sm">
                    v{download.version}
                  </Badge>
                )}
                {runningInDesktop && (
                  <Badge tone="success" size="sm" data-testid="desktop-running-badge">
                    当前正在从简桌面端运行
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 text-caption text-muted">
                支持 Windows 10 / 11 (x64) · 原生工作区、托盘常驻与本地运行环境
              </p>
            </div>
          </div>

          {download?.href ? (
            download.isDirect ? (
              <a
                href={download.href}
                download={download.fileName}
                data-testid="desktop-download-cta"
                className={cn(
                  buttonVariants({ variant: "primary", size: "sm" }),
                  "oc-btn-tactile shrink-0 gap-1.5 [@media(hover:none)]:min-h-11",
                )}
              >
                <Download size={14} strokeWidth={1.85} aria-hidden="true" />
                下载 Windows 安装包
              </a>
            ) : (
              <a
                href={download.href}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="desktop-download-cta"
                className={cn(
                  buttonVariants({ variant: "secondary", size: "sm" }),
                  "oc-btn-tactile oc-btn-secondary-craft shrink-0 gap-1.5 [@media(hover:none)]:min-h-11",
                )}
              >
                <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
                前往发布页下载
              </a>
            )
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

        {download && (
          <div className="oc-surface-recessed flex flex-col gap-2 rounded-xl px-3.5 py-3 text-caption">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="truncate font-mono text-meta font-medium text-fg">
                {download.fileName}
              </span>
              <div className="flex flex-wrap items-center gap-2 text-muted">
                <span>Windows 10 / 11 x64</span>
                {fileSizeLabel && (
                  <>
                    <span aria-hidden="true" className="text-border-strong">
                      ·
                    </span>
                    <span className="tabular-nums">{fileSizeLabel}</span>
                  </>
                )}
                {download.signed && (
                  <span className="inline-flex items-center gap-1 text-success">
                    <ShieldCheck size={13} strokeWidth={1.85} aria-hidden="true" />
                    已签名
                  </span>
                )}
              </div>
            </div>

            {!download.isDirect && (
              <p className="text-caption text-muted">
                当前实例未配置直连下载镜像，点击上方按钮将前往官方发布页获取最新安装包。
              </p>
            )}

            {download.sha256 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-muted">SHA-256</span>
                  <code
                    title={download.sha256}
                    data-testid="desktop-download-sha256"
                    className="truncate font-mono text-caption text-fg"
                  >
                    {truncateSha256(download.sha256)}
                  </code>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 gap-1 px-2 text-caption"
                  onClick={() => void copySha256(download.sha256!)}
                >
                  {copiedSha ? (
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
      </div>

      {/* ── 桌面设备管理与云端/本地模式切换卡 ── */}
      {showDeviceManagement && devicesState && (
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
                  查看已绑定电脑在线状态，按需在云端容器与本地电脑之间切换
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="gap-1.5 text-caption"
              disabled={devicesLoading}
              onClick={() => void loadDevices()}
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

          {devicesState.kill_switch && (
            <Alert tone="warning" data-testid="desktop-killswitch-alert">
              本地模式当前处于临时维护熔断状态，对话将自动走云端容器；你仍可在此切回云端模式或解绑设备。
            </Alert>
          )}

          {actionError && <Alert tone="danger">{actionError}</Alert>}
          {actionNotice && (
            <Alert tone="success" role="status">
              {actionNotice}
            </Alert>
          )}

          {devicesState.devices.length > 0 && (
            <div className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-body font-medium text-fg">
                  <Cloud size={15} strokeWidth={1.8} className="text-muted" aria-hidden="true" />
                  <span>默认运行模式</span>
                </div>
                <SegmentedControl<DesktopRoutingMode>
                  aria-label="桌面运行模式"
                  size="sm"
                  value={devicesState.active_routing_mode}
                  disabled={switchingMode}
                  onValueChange={(mode) => void handleModeChange(mode)}
                  options={[
                    { value: "cloud", label: "云端容器" },
                    {
                      value: "desktop",
                      label: "本地电脑",
                      disabled: devicesState.kill_switch,
                    },
                  ]}
                />
              </div>
              <p className="text-caption leading-relaxed text-muted">
                切到「云端容器」不会解绑你的电脑，电脑离线或外出时可随时切回云端继续对话，回到电脑旁可再切回本地模式。
              </p>
            </div>
          )}

          {devicesState.devices.length === 0 ? (
            <div
              data-testid="desktop-devices-empty"
              className="oc-surface-recessed rounded-xl px-4 py-4 text-caption leading-relaxed text-muted"
            >
              当前账号尚未绑定本地电脑。安装并打开 {BRAND.name} Windows 桌面版，在应用内发起「本地模式」授权即可完成绑定。
            </div>
          ) : (
            <ul className="flex flex-col gap-2.5" aria-label="已绑定桌面设备">
              {devicesState.devices.map((device) => (
                <li
                  key={device.id}
                  data-testid={`desktop-device-${device.id}`}
                  className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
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
