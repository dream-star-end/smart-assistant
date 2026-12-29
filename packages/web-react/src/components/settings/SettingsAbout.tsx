import { ArrowUpRight, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatChangelogVersion } from "../../hooks/useChangelog";
import { appUpdate } from "../../lib/appUpdate";
import { BRAND } from "../../lib/brand";
import {
  getClientEnvironment,
  isRunningInDesktopApp,
  triggerDesktopShellAction,
} from "../../lib/desktopClientEnv";
import { filedIcp } from "../../lib/legal";
import { cn } from "../../lib/utils";
import { WechatAboutCard } from "../WechatFollowCard";
import { Avatar, Button } from "../ui";
import { AtelierIcon } from "../ui/AtelierIcons";

/** 构建号来自 index.html 的 `<meta name="oc-build">`(FeedbackTab 同源);缺失时不显示该行。 */
export function currentBuildId(): string | null {
  if (typeof document === "undefined") return null;
  const value = document.querySelector<HTMLMetaElement>('meta[name="oc-build"]')?.content.trim();
  return value || null;
}

const SERVER_BUILD_META_RE =
  /<meta\s+(?:[^>]*?\s)?name=["']oc-build["'][^>]*?\scontent=["']([^"']+)["']|<meta\s+(?:[^>]*?\s)?content=["']([^"']+)["'][^>]*?\sname=["']oc-build["']/i;

export async function fetchServerBuild(fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const res = await fetchImpl("/", { cache: "no-store", headers: { Accept: "text/html" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const m = SERVER_BUILD_META_RE.exec(html);
  const value = (m?.[1] ?? m?.[2] ?? "").trim();
  return value || null;
}

type UpdateCheck =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; build: string }
  | { kind: "unknown" }
  | { kind: "failed" };

function UpdateCheckRow({ clientBuild }: { clientBuild: string }) {
  const [state, setState] = useState<UpdateCheck>({ kind: "idle" });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function check() {
    setState({ kind: "checking" });
    try {
      const server = await fetchServerBuild();
      if (!alive.current) return;
      if (!server) setState({ kind: "unknown" });
      else if (server === clientBuild) setState({ kind: "latest" });
      else setState({ kind: "available", build: server });
    } catch {
      if (alive.current) setState({ kind: "failed" });
    }
  }

  const message =
    state.kind === "checking"
      ? "正在检查…"
      : state.kind === "latest"
        ? "已是最新版本"
        : state.kind === "available"
          ? "发现新版本，刷新页面即可更新"
          : state.kind === "unknown"
            ? "暂时无法检查更新，请稍后再试"
            : state.kind === "failed"
              ? "检查失败，请检查网络后重试"
              : null;

  return (
    <div
      className={cn(
        "oc-callout mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3 text-caption",
        state.kind === "available" && "oc-callout-info",
        state.kind === "latest" && "oc-callout-success",
        state.kind === "failed" && "oc-callout-warning",
      )}
    >
      <Button
        type="button"
        size="sm"
        variant="secondary"
        className="oc-btn-tactile oc-btn-secondary-craft"
        onClick={() => void check()}
        disabled={state.kind === "checking"}
      >
        <RefreshCw
          size={13}
          strokeWidth={1.9}
          className={state.kind === "checking" ? "animate-spin" : undefined}
          aria-hidden="true"
        />
        检查更新
      </Button>
      <output className="break-all text-muted" aria-live="polite" data-testid="about-update-status">
        {message}
      </output>
      {state.kind === "available" && (
        <Button
          type="button"
          size="sm"
          variant="primary"
          className="oc-btn-tactile oc-btn-primary-craft ml-auto"
          onClick={() => appUpdate.reloadNow()}
        >
          立即刷新
        </Button>
      )}
    </div>
  );
}

function DesktopUpdateCheckRow() {
  const [status, setStatus] = useState<"idle" | "triggered" | "failed">("idle");

  function checkDesktopUpdate() {
    const ok = triggerDesktopShellAction("check-update");
    setStatus(ok ? "triggered" : "failed");
  }

  return (
    <div
      className={cn(
        "oc-callout mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3 text-caption",
        status === "failed" && "oc-callout-warning",
      )}
    >
      <Button
        type="button"
        size="sm"
        variant="secondary"
        data-testid="about-desktop-check-update"
        className="oc-btn-tactile oc-btn-secondary-craft"
        onClick={checkDesktopUpdate}
      >
        <RefreshCw size={13} strokeWidth={1.9} aria-hidden="true" />
        检查更新
      </Button>
      <output className="break-all text-muted" aria-live="polite" data-testid="about-update-status">
        {status === "triggered"
          ? "已在桌面版发起更新检查"
          : status === "failed"
            ? "暂时无法唤起更新检查，请从桌面端菜单重试"
            : "检查桌面版是否有新版本"}
      </output>
    </div>
  );
}

export function AboutSection({
  changelogVersion,
  onOpenChangelog,
}: {
  changelogVersion?: string | null;
  onOpenChangelog?: () => void;
}) {
  const build = currentBuildId();
  const isDesktopApp = isRunningInDesktopApp();
  const clientEnv = getClientEnvironment();
  const formattedVersion =
    (isDesktopApp && clientEnv.desktopVersion ? `v${clientEnv.desktopVersion}` : null) ??
    formatChangelogVersion(changelogVersion);
  const clientLabel = isDesktopApp ? `${BRAND.name}桌面版` : `${BRAND.name}网页版`;
  return (
    <div className="max-w-2xl px-5 py-4 md:px-7 md:py-5">
      <div className="border-b border-border pb-5">
        <div className="flex items-center gap-3.5">
          <Avatar
            tone="brand"
            size="lg"
            shape="square"
            className="oc-icon-badge oc-icon-badge-accent rounded-xl shadow-soft"
          >
            <AtelierIcon name="sparkles" size={21} />
          </Avatar>
          <div className="min-w-0">
            <div className="text-title font-semibold tracking-tight text-fg">{BRAND.name}</div>
            <div className="mt-0.5 text-caption text-faint">
              {BRAND.nameEn} · {BRAND.slogan}
            </div>
          </div>
        </div>
        <p className="mt-4 text-body leading-relaxed text-muted">{BRAND.intro}</p>
      </div>

      <dl className="divide-y divide-border text-body">
        <div className="flex items-center justify-between gap-4 py-3.5">
          <dt className="shrink-0 text-muted">运营主体</dt>
          <dd className="truncate font-medium text-fg">{BRAND.company}</dd>
        </div>
        {filedIcp(BRAND.icp) && (
          <div className="flex items-center justify-between gap-4 py-3.5">
            <dt className="shrink-0 text-muted">备案</dt>
            <dd className="truncate text-fg">{filedIcp(BRAND.icp)}</dd>
          </div>
        )}
        <div className="flex items-center justify-between gap-4 py-3.5">
          <dt className="shrink-0 text-muted">客户端</dt>
          <dd className="truncate text-fg" data-testid="about-client-label">
            {clientLabel} · © {BRAND.year}
          </dd>
        </div>
        {(formattedVersion || onOpenChangelog) && (
          <div className="flex flex-wrap items-center justify-between gap-3 py-3.5">
            <dt className="shrink-0 text-muted">产品版本</dt>
            <dd className="flex flex-wrap items-center gap-2.5">
              {formattedVersion && (
                <span
                  data-testid="about-product-version"
                  className="rounded-md border border-border bg-bg px-2 py-0.5 font-mono text-caption tabular-nums text-fg"
                >
                  {formattedVersion}
                </span>
              )}
              {onOpenChangelog && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="oc-btn-tactile oc-btn-secondary-craft [@media(hover:none)]:min-h-11"
                  onClick={onOpenChangelog}
                >
                  查看更新日志
                </Button>
              )}
            </dd>
          </div>
        )}
        {build && (
          <div className="flex items-center justify-between gap-4 py-3 text-caption">
            <dt className="shrink-0 text-faint">构建信息</dt>
            <dd
              className="truncate font-mono text-caption text-faint"
              data-testid="about-build"
            >
              {build}
            </dd>
          </div>
        )}
      </dl>

      {isDesktopApp ? (
        <DesktopUpdateCheckRow />
      ) : (
        build && <UpdateCheckRow clientBuild={build} />
      )}


      <WechatAboutCard info={BRAND.wechatMp} />

      <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-border pt-4 text-caption">
        <a
          href="/terms"
          target="_blank"
          rel="noopener noreferrer"
          className="oc-btn-tactile inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          用户协议
          <ArrowUpRight size={12} strokeWidth={1.8} className="text-faint" aria-hidden="true" />
        </a>
        <a
          href="/privacy"
          target="_blank"
          rel="noopener noreferrer"
          className="oc-btn-tactile inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          隐私政策
          <ArrowUpRight size={12} strokeWidth={1.8} className="text-faint" aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}
