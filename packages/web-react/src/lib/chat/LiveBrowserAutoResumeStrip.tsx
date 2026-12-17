import { Check, ShieldAlert } from "lucide-react";
import { type AutoResumeSnapshot, formatAutoResumeUiFilename } from "./liveBrowserAutoResume";

export function LiveBrowserAutoResumeStrip({
  snapshot,
  onContinueNow,
  onWait,
  onManualHandBack,
}: {
  snapshot: AutoResumeSnapshot;
  onContinueNow: () => void;
  onWait: () => void;
  onManualHandBack: () => void;
}) {
  if (snapshot.phase === "countdown") {
    const uiFile = formatAutoResumeUiFilename(snapshot.event?.filename);
    const fileHint = uiFile ? `（已捕获：${uiFile}）` : "";
    return (
      <output
        className="lb-autoresume-bar flex flex-wrap items-center justify-between"
        aria-live="polite"
        data-testid="live-browser-autoresume-banner"
      >
        <span className="lb-autoresume-copy inline-flex items-center min-w-0">
          <Check size={13} className="shrink-0 text-success" aria-hidden />
          <span>
            检测到已完成操作{fileHint}，<strong>{snapshot.remainingSec}</strong> 秒后自动交还助手继续…
          </span>
        </span>
        <div className="lb-autoresume-actions inline-flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            className="lb-autoresume-btn inline-flex items-center justify-center gap-1 rounded-full whitespace-nowrap oc-btn-tactile oc-btn-accent-craft"
            data-testid="live-browser-autoresume-now"
            onClick={onContinueNow}
          >
            立即继续
          </button>
          <button
            type="button"
            className="lb-autoresume-btn inline-flex items-center justify-center gap-1 rounded-full whitespace-nowrap oc-btn-tactile oc-btn-secondary-craft"
            data-testid="live-browser-autoresume-wait"
            onClick={onWait}
          >
            再等等
          </button>
        </div>
      </output>
    );
  }

  if (snapshot.phase === "circuit_open") {
    return (
      <output
        className="lb-autoresume-bar flex flex-wrap items-center justify-between"
        data-mode="manual-lock"
        aria-live="polite"
        data-testid="live-browser-autoresume-manual-lock"
      >
        <span className="lb-autoresume-copy inline-flex items-center min-w-0">
          <ShieldAlert size={13} className="shrink-0 text-warning" aria-hidden />
          <span>检测到已完成操作；连续往返保护已启用，请确认后手动交还助手。</span>
        </span>
        <div className="lb-autoresume-actions inline-flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            className="lb-autoresume-btn inline-flex items-center justify-center gap-1 rounded-full whitespace-nowrap oc-btn-tactile oc-btn-accent-craft"
            data-testid="live-browser-autoresume-manual-btn"
            onClick={onManualHandBack}
          >
            交还并继续
          </button>
        </div>
      </output>
    );
  }

  return null;
}

