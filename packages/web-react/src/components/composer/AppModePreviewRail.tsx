import { Activity, Bot, TerminalSquare } from "lucide-react";
import { HarmonySimulator } from "./HarmonySimulator";

/**
 * The application-mode preview is intentionally a rail, not another modal.
 * The agent can keep the conversation/code surface visible while the isolated
 * device stays in a browser-like preview card on the right.
 */
export function AppModePreviewRail() {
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

      <div className="oc-surface-recessed min-w-0 rounded-xl p-2">
        <HarmonySimulator embedded autoStart />
      </div>

      <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-1">
        <section className="oc-surface-card grid gap-1.5 p-3" aria-label="运行状态">
          <div className="flex items-center gap-2">
            <Activity size={15} className="text-info" aria-hidden />
            <strong className="text-meta">运行状态</strong>
          </div>
          <p className="text-caption text-muted">独占 HarmonyOS 实例 · VP8 实时画面 · 离开工作台自动释放</p>
        </section>
        <section className="oc-surface-card grid gap-1.5 p-3" aria-label="Agent 控制">
          <div className="flex items-center gap-2">
            <Bot size={15} className="text-info" aria-hidden />
            <strong className="text-meta">Agent 控制</strong>
          </div>
          <p className="text-caption text-muted">需要验证前台画面时自动启动；交互仍需在画面中显式启用。</p>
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
