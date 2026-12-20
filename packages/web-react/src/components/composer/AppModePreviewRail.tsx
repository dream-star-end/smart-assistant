import { Activity, Bot, CheckCircle2, CircleAlert, MonitorSmartphone, Smartphone, TerminalSquare } from "lucide-react";
import { useEffect, useState } from "react";
import { useAuthAccessGeneration } from "../../hooks/useAuthAccessGeneration";
import { useOptionalAuth } from "../../hooks/useProjectScope";
import { fetchAuthenticatedJson } from "../../lib/api/http";
import { HarmonySimulator } from "./HarmonySimulator";

type Platform = "harmony" | "android" | "ios";
type Availability = "checking" | "available" | "unavailable";

const platforms: Record<Platform, { label: string; short: string; description: string }> = {
  harmony: { label: "鸿蒙", short: "HarmonyOS", description: "独占模拟器 · 实时视频 · 可交互" },
  android: { label: "安卓", short: "Android", description: "独占 Android 模拟器 · 实时视频 · 可交互" },
  ios: { label: "iOS", short: "iOS / iPadOS", description: "独占 iOS 模拟器 · 实时视频 · 可交互" },
};

function routeError(error: unknown) {
  const code = (error as { code?: string })?.code;
  if (code === "LAB_FORBIDDEN") return "仅已授权的个人版机主可用。";
  if (code === "LAB_BUSY") return "节点正在使用或释放中，请稍后再试。";
  if (code === "LAB_UNAVAILABLE") return "尚未配置该平台的隔离设备节点。";
  return "该平台的隔离设备节点尚未接入。";
}

/**
 * Android and iOS deliberately report capability from their own routes.  A
 * missing route is rendered as unavailable rather than a fake device preview;
 * the rail can therefore be shipped before a platform node is commissioned.
 */
function PlatformAvailability({ platform }: { platform: Exclude<Platform, "harmony"> }) {
  const auth = useOptionalAuth();
  const generation = useAuthAccessGeneration(auth);
  const [state, setState] = useState<Availability>("checking");
  const [reason, setReason] = useState("正在检查隔离节点…");

  useEffect(() => {
    let current = true;
    setState("checking");
    setReason(auth ? "正在检查隔离节点…" : "请先登录已授权的个人版账号。");
    if (!auth) {
      setState("unavailable");
      return () => { current = false; };
    }
    void fetchAuthenticatedJson<{ available?: boolean; reason?: string; setup?: string }>(auth, `/api/app-lab/${platform}`, {
      method: "POST",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ op: "availability" }),
    }).then((data) => {
      if (!current) return;
      if (data.available === true) {
        setState("available");
        setReason(data.reason || data.setup || "隔离节点已就绪，等待平台预览适配。");
      } else {
        setState("unavailable");
        setReason(data.setup || data.reason || "尚未配置该平台的隔离设备节点。");
      }
    }).catch((error) => {
      if (!current) return;
      setState("unavailable");
      setReason(routeError(error));
    });
    return () => { current = false; };
  }, [auth, generation, platform]);

  const meta = platforms[platform];
  const Icon = platform === "android" ? Smartphone : MonitorSmartphone;
  const ready = state === "available";
  return (
    <section className="grid min-h-64 place-content-center gap-3 rounded-xl border border-border bg-surface p-5 text-center" aria-label={`${meta.label} 设备预览`} data-testid={`app-mode-${platform}-preview`}>
      <Icon size={28} className={ready ? "mx-auto text-info" : "mx-auto text-muted"} aria-hidden />
      <div className="grid gap-1">
        <strong>{meta.short} 设备预览</strong>
        <span className="text-meta text-muted">{meta.description}</span>
      </div>
      <p className={state === "checking" ? "text-meta text-muted" : ready ? "text-meta text-info" : "text-meta text-warning-fg"} role="status">
        {state === "checking" ? reason : ready ? "节点可用，但实时预览适配仍在接入。" : reason}
      </p>
      {state !== "available" && <p className="text-caption text-muted">Agent 不会伪造设备画面；节点准备好后会在这里按需拉起。</p>}
    </section>
  );
}

/**
 * The application-mode preview is intentionally a rail, not another modal.
 * Keep the conversation/code surface visible while an isolated device stays
 * in a browser-like preview card on the right. Harmony is the first live
 * renderer; Android/iOS use their own capability routes and fail closed until
 * their real nodes are commissioned.
 */
export function AppModePreviewRail() {
  const [platform, setPlatform] = useState<Platform>("harmony");
  const meta = platforms[platform];
  return (
    <aside
      className="grid min-w-0 gap-3 rounded-2xl border border-border bg-surface p-3 shadow-sm"
      aria-label="应用开发右侧预览工作台"
      data-testid="composer-app-preview-rail"
    >
      <header className="flex items-start justify-between gap-3 border-b border-border pb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <strong className="truncate">应用开发预览</strong>
            <span className="rounded-full bg-info/10 px-2 py-0.5 text-caption text-info">实时</span>
          </div>
          <p className="mt-1 text-meta text-muted">像浏览器预览一样，Agent 需要时自动拉起隔离设备。</p>
        </div>
        <Activity size={16} className="shrink-0 text-info" aria-hidden />
      </header>

      <div className="grid grid-cols-3 gap-1 rounded-xl bg-surface-recessed p-1" role="tablist" aria-label="预览平台">
        {(Object.keys(platforms) as Platform[]).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={platform === id}
            aria-controls={`app-mode-${id}-panel`}
            className={`rounded-lg px-2 py-2 text-meta transition ${platform === id ? "bg-surface text-fg shadow-sm" : "text-muted hover:text-fg"}`}
            onClick={() => setPlatform(id)}
          >
            {platforms[id].label}
          </button>
        ))}
      </div>

      <div id={`app-mode-${platform}-panel`} role="tabpanel" aria-label={`${meta.label}预览`} className="oc-surface-recessed min-w-0 rounded-xl p-2">
        {platform === "harmony" ? <HarmonySimulator embedded autoStart /> : <PlatformAvailability platform={platform} />}
      </div>

      <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-1">
        <section className="oc-surface-card grid gap-1.5 p-3" aria-label="运行状态">
          <div className="flex items-center gap-2">
            {platform === "harmony" ? <CheckCircle2 size={15} className="text-info" aria-hidden /> : <CircleAlert size={15} className="text-muted" aria-hidden />}
            <strong className="text-meta">运行状态</strong>
          </div>
          <p className="text-caption text-muted">{meta.description} · 离开工作台自动释放</p>
        </section>
        <section className="oc-surface-card grid gap-1.5 p-3" aria-label="Agent 控制">
          <div className="flex items-center gap-2">
            <Bot size={15} className="text-info" aria-hidden />
            <strong className="text-meta">Agent 控制</strong>
          </div>
          <p className="text-caption text-muted">需要验证前台画面时按需启动；交互需在画面中显式启用。</p>
        </section>
        <section className="oc-surface-card hidden gap-1.5 p-3 xl:grid" aria-label="调试日志">
          <div className="flex items-center gap-2">
            <TerminalSquare size={15} className="text-info" aria-hidden />
            <strong className="text-meta">调试日志</strong>
          </div>
          <p className="text-caption text-muted">启动、帧流、交互 ACK 和释放状态会显示在设备卡片中。</p>
        </section>
      </div>
    </aside>
  );
}
