import { Coins } from "lucide-react";

export function TurnCostReminder({ credits }: { credits: string }) {
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="oc-status-banner oc-status-banner-warning flex items-start gap-2.5 rounded-2xl px-3.5 py-2.5 animate-in"
    >
      <span
        aria-hidden="true"
        className="oc-icon-badge oc-icon-badge-warning mt-0.5 size-7 rounded-full"
      >
        <Coins size={13.5} strokeWidth={1.9} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-body font-semibold text-fg">本轮消费提醒</div>
        <div className="mt-0.5 text-meta leading-relaxed text-muted">
          本轮多步骤任务已累计消耗{" "}
          <span className="font-mono font-semibold tabular-nums text-fg">{credits}</span>{" "}
          积分，任务仍在继续。
        </div>
      </div>
    </div>
  );
}
