import {
  Check,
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
  api,
  apiErrorMessage,
  type DesktopDeviceSummary,
  type DesktopReleaseLatest,
} from "../../lib/api";
import { BRAND } from "../../lib/brand";
import {
  DESKTOP_UPDATE_STATE_EVENT,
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
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  buttonVariants,
  usePrompt,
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
  const currentOrigin =
    typeof location !== "undefined" && location.origin ? location.origin : "";
  const platformLabel = env.desktopPlatform ? formatPlatformLabel(env.desktopPlatform) : "桌面端";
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
              {updateCap.canDownloadInApp
                ? `当前为 ${versionLabel}，可直接下载并校验安装包完成更新`
                : updateCap.externalOnly
                  ? `当前为 ${versionLabel}，当前实例仅支持前往官方发布页下载新版`
                  : `当前为 ${versionLabel}，当前平台请前往官方发布页下载新版`}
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
  labelOverride,
}: {
  download: ResolvedPlatformDownload;
  testId: string;
  variant?: "primary" | "secondary";
  labelOverride?: string;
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
        {labelOverride ?? `下载 ${download.label} 安装包`}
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
  const [macArch, setMacArch] = useState<DesktopArch | null>(() => detectMacArchSync());

  useEffect(() => {
    if (env.visitorOs !== "darwin") {
      setMacArch(null);
      return;
    }
    let alive = true;
    const syncArch = detectMacArchSync();
    setMacArch(syncArch);
    if (syncArch) return;
    void detectVisitorMacArch().then((detected) => {
      if (alive && detected) setMacArch(detected);
    });
    return () => {
      alive = false;
    };
  }, [env.visitorOs]);

  const { primary, secondaryMac, others } = resolveVisitorDownloads(release, {
    visitorOs: env.visitorOs,
    macArch,
  });
  const primaryFileSize = formatDesktopFileSize(primary?.size);
  const hasIntelMac = Boolean(release?.platforms?.["darwin-x64"]);
  const hasMultiplePlatforms = others.length > 0 || Boolean(secondaryMac);
  const primaryCtaLabel =
    secondaryMac && primary
      ? primary.platform === "darwin-x64"
        ? "下载 macOS (Intel) 安装包"
        : "下载 macOS (Apple Silicon) 安装包"
      : undefined;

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
  const cardSubtitle = hasMultiplePlatforms
    ? hasIntelMac
      ? "支持 Windows (x64) 与 macOS (Apple Silicon / Intel) · 原生工作区、托盘常驻与本地运行环境"
      : "支持 Windows (x64) 与 macOS (Apple Silicon) · 原生工作区、托盘常驻与本地运行环境"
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
          <DownloadCtaLink
            download={primary}
            testId="desktop-download-cta"
            variant="primary"
            labelOverride={primaryCtaLabel}
          />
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

      {secondaryMac && (
        <div
          data-testid={`desktop-download-${secondaryMac.platform}`}
          className="oc-surface-recessed flex flex-col gap-2 rounded-xl px-3.5 py-3 text-caption"
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-fg">
                  macOS · {secondaryMac.archLabel}
                </span>
                {formatDesktopFileSize(secondaryMac.size) && (
                  <span className="tabular-nums text-muted">
                    · {formatDesktopFileSize(secondaryMac.size)}
                  </span>
                )}
              </div>
              <p className="mt-0.5 truncate font-mono text-caption text-muted">
                {secondaryMac.fileName}
              </p>
            </div>
            <DownloadCtaLink
              download={secondaryMac}
              testId={`desktop-download-cta-${secondaryMac.platform}`}
              variant="secondary"
              labelOverride={
                secondaryMac.platform === "darwin-x64"
                  ? "下载 macOS (Intel) 安装包"
                  : "下载 macOS (Apple Silicon) 安装包"
              }
            />
          </div>

          {secondaryMac.sha256 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-muted">SHA-256</span>
                <code
                  title={secondaryMac.sha256}
                  data-testid={`desktop-download-sha256-${secondaryMac.platform}`}
                  className="truncate font-mono text-caption text-fg"
                >
                  {truncateSha256(secondaryMac.sha256)}
                </code>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 gap-1 px-2 text-caption"
                onClick={() => void copySha256(secondaryMac.platform, secondaryMac.sha256!)}
              >
                {copiedKey === secondaryMac.platform ? (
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

      {others.map((other, idx) => {
        const otherFileSize = formatDesktopFileSize(other.size);
        const isFirst = idx === 0;
        const otherCtaLabel =
          other.platform === "darwin-x64"
            ? "下载 macOS (Intel) 安装包"
            : other.platform === "darwin-arm64" && hasIntelMac
              ? "下载 macOS (Apple Silicon) 安装包"
              : undefined;
        return (
          <div
            key={other.platform}
            data-testid={isFirst ? "desktop-download-secondary" : `desktop-download-${other.platform}`}
            className="oc-surface-recessed flex flex-col gap-2 rounded-xl px-3.5 py-3 text-caption"
          >
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-fg">其他平台：{other.label}</span>
                  <span className="text-muted">{other.archLabel}</span>
                  {otherFileSize && (
                    <span className="tabular-nums text-muted">· {otherFileSize}</span>
                  )}
                </div>
                <p className="mt-0.5 truncate font-mono text-caption text-muted">
                  {other.fileName}
                </p>
              </div>
              <DownloadCtaLink
                download={other}
                testId={isFirst ? "desktop-download-secondary-cta" : `desktop-download-cta-${other.platform}`}
                variant="secondary"
                labelOverride={otherCtaLabel}
              />
            </div>

            {other.sha256 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-muted">SHA-256</span>
                  <code
                    title={other.sha256}
                    data-testid={
                      isFirst ? "desktop-download-secondary-sha256" : `desktop-download-sha256-${other.platform}`
                    }
                    className="truncate font-mono text-caption text-fg"
                  >
                    {truncateSha256(other.sha256)}
                  </code>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 gap-1 px-2 text-caption"
                  onClick={() => void copySha256(other.platform, other.sha256!)}
                >
                  {copiedKey === other.platform ? (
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
        );
      })}
    </div>
  );
}

export function DesktopDevicesSection({ auth }: { auth: AuthSession | null }) {
  const env = useClientEnv();
  const { release, loading: releaseLoading, refresh: refreshRelease } = useDesktopRelease({
    enabled: !env.isDesktopApp || Boolean(env.desktopVersion),
  });

  const {
    nativeLocal, devices, deviceLimit, localModeAvailable, killSwitch, loading, switching, loaded, loadFailed,
    refresh, switchExecutionEnv,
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
  const showGuide = adding && !killSwitch && !full && localModeAvailable;
  const available = devices.filter(d => d.online && d.routing_mode === "desktop").length;

  async function manage(device: DesktopDeviceSummary, action: "rename" | "revoke" | "toggle") {
    if (!auth || busy || loadFailed) return;
    const epoch = auth.snapshot().epoch;
    const name = device.public_name || "未命名电脑";
    const identity = formatPlatformLabel(device.platform) + " · " + device.id.slice(0, 8);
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
          title: (revoke ? "解绑" : "暂停") + "「" + name + "」？",
          body: identity + "。这会断开该电脑，可能中断正在执行的任务。其他电脑和云端不受影响。" +
            (revoke ? "再次使用需要重新授权。" : "保留绑定，稍后可在这台电脑上重新连接。"),
          confirmText: revoke ? "确认解绑" : "确认暂停", cancelText: "取消", danger: true,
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
            setError("设备状态已改变，请刷新后重试。");
            return;
          }
          await refresh({ force: true });
          setNotice(name + "已启用，正在重新连接本机服务。");
          return;
        }
        const result = await switchExecutionEnv(pause ? "cloud" : "desktop", device.id);
        if (!result) {
          setError("设备状态已改变，请刷新后重试。");
          return;
        }
        setNotice(name + (result.mode === "cloud" ? "已暂停执行。" : "已启用执行。"));
        return;
      }
      if (revoke) {
        await api.revokeDesktopDevice(auth, device.id);
        setNotice("已解绑「" + name + "」。");
      } else if (nextName) {
        await api.renameDesktopDevice(auth, device.id, nextName);
        setNotice("已更新电脑名称。");
      }
      await refresh({ force: true });
    } catch (err) {
      setError(apiErrorMessage(err, "未能更新设备，请刷新后重试。"));
    } finally {
      setPending(null);
    }
  }

  return (
    <section id="settings-devices" className="flex min-w-0 flex-col gap-4">
      <h3 className="sr-only">管理已绑定电脑和桌面客户端</h3>
      {loadFailed ? (
        <Alert tone="warning">
          无法更新设备状态，请检查网络。
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh()}>重试</Button>
        </Alert>
      ) : !loaded && auth ? (
        <div className="flex items-center gap-2 text-caption text-muted"><Spinner size={14} />正在读取设备…</div>
      ) : null}
      {visible && !loadFailed && (
        <div data-testid="desktop-devices-card" className="oc-surface-card flex min-w-0 flex-col gap-4 rounded-2xl p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-section font-semibold text-fg">我的电脑</h3>
              <span className="text-caption text-muted">{devices.length} 台已绑定 · {killSwitch ? 0 : available} 台可用</span>
            </div>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void refresh()}>
                <RefreshCw size={14} className={cn("mr-1.5", loading && "animate-spin")} aria-hidden="true" />
                刷新
              </Button>
              <Button type="button" size="sm" variant="primary" aria-expanded={showGuide}
                aria-controls="devices-add-guide" disabled={killSwitch || !localModeAvailable || full}
                onClick={() => setAdding(!adding)}>
                <Plus size={15} className="mr-1" aria-hidden="true" />添加电脑
              </Button>
            </div>
          </div>
          {killSwitch && (
            <Alert tone="warning" data-testid="desktop-killswitch-alert">
              本机模式临时维护中。已选择本机的会话不会自动切换至云端。
            </Alert>
          )}
          {full && <Alert tone="warning">已绑定 {deviceLimit} 台电脑。要添加新电脑，请先解绑不再使用的设备。</Alert>}
          {showGuide && (
            <div id="devices-add-guide" className="oc-surface-recessed space-y-2 rounded-xl p-4 text-body">
              <h4 className="font-medium text-fg">在要添加的电脑上操作</h4>
              {deviceLimit && <p className="text-caption text-muted">最多绑定 {deviceLimit} 台，还可添加 {deviceLimit - devices.length} 台。</p>}
              <ol className="list-decimal space-y-1.5 pl-5 text-caption leading-relaxed text-muted">
                <li>安装并打开 {BRAND.name} 桌面版，登录同一账号。</li>
                <li>打开「本机工作区」，选择要授权的工作目录，按提示连接。</li>
                <li>核对电脑名称并确认配对。返回这里刷新，查看连接状态。</li>
              </ol>
              {env.isDesktopApp ? (
                <Button size="sm" variant="secondary" onClick={() => triggerDesktopShellAction("local-host")}>
                  打开此机的本机工作区
                </Button>
              ) : (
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
              <Laptop size={20} aria-hidden="true" />还没有绑定电脑。添加后就能在会话中选择它。
            </div>
          ) : (
            <ul className="divide-y divide-border" aria-label="已绑定桌面设备">
              {devices.map(device => {
                const paused = device.routing_mode === "cloud";
                const ready = !paused && device.online && !killSwitch;
                const isThisMachine =
                  env.isDesktopApp &&
                  Boolean(nativeLocal?.device_id) &&
                  device.id === nativeLocal?.device_id;
                return (
                  <li key={device.id} data-testid={"desktop-device-" + device.id}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-4 first:pt-0 last:pb-0">
                    <div className="flex min-w-0 items-start gap-3">
                      <span className="oc-icon-badge size-9 shrink-0 rounded-xl" aria-hidden="true">
                        <Laptop size={18} strokeWidth={1.75} />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-all text-body font-medium text-fg">{device.public_name || "未命名电脑"}</span>
                          <Badge tone={ready ? "success" : "neutral"} size="sm" data-testid={"desktop-device-status-" + device.id}>
                            <StatusDot tone={ready ? "success" : "neutral"} />
                            {paused ? "已暂停" : device.online ? "在线" : "离线"}
                          </Badge>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-caption text-muted">
                          <span>{formatPlatformLabel(device.platform)} · {device.id.slice(0, 8)}</span>
                          <span>最后活跃：{device.last_seen_at ? <TimeAgo value={device.last_seen_at} /> : "暂无记录"}</span>
                          {device.cert_expires_at && <span>证书到期：{formatDate(device.cert_expires_at, "date")}</span>}
                        </div>
                        {!device.online && (
                          <p className="mt-1 text-caption text-muted">
                            {isThisMachine && paused
                              ? "本机代理已暂停，点击「启用此电脑」即可重新连接。"
                              : "请在这台电脑的本机工作区重新连接。"}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void manage(device, "rename")}>重命名</Button>
                      {env.isDesktopApp && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={
                            busy ||
                            (paused && ((!device.online && !isThisMachine) || killSwitch || !localModeAvailable))
                          }
                          onClick={() => void manage(device, "toggle")}
                        >
                          {paused ? "启用此电脑" : "暂停此电脑"}
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" disabled={busy} className="gap-1.5 text-danger hover:bg-danger-soft/40"
                        onClick={() => void manage(device, "revoke")}>
                        <Unlink size={13} aria-hidden="true" />解绑设备
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="border-t border-border pt-3 text-caption leading-relaxed text-muted">
            在输入框「＋ → 运行环境」选择云端或已授权的在线电脑。每个会话单独选择，可同时执行。电脑离线时，任务不会自动转到云端。
          </p>
        </div>
      )}
      {env.isDesktopApp ? (
        <DesktopCurrentClientCard env={env} latestRelease={release} />
      ) : (
        <div id="devices-installer" className="min-w-0">
          <DesktopWebDownloadCard env={env} release={release} releaseLoading={releaseLoading} refreshRelease={refreshRelease} />
        </div>
      )}
      {confirmEl}
      {promptEl}
    </section>
  );
}
