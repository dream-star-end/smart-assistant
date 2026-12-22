import { usePersistentControl } from "./persistentTurn";

export function PersistentTurnControl() {
  const control = usePersistentControl();
  if (!control) return null;
  const { active, stale, select } = control;
  return (
    <div className="space-y-2">
      <button type="button" data-effort="persistent" aria-pressed={active && !stale}
        className="oc-btn-tactile flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-border px-3 text-meta font-medium text-fg hover:bg-hover aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent"
        onClick={() => select(!active)}>
        <span>∞ 持续模式</span>
        <span className="text-caption">{stale ? "已失效 · 清除" : active ? "已开启 · 仅本页下一条" : "仅本页下一条"}</span>
      </button>
      {active && !stale && (
        <p className="text-caption text-muted">自动持续迭代，无时长和 Token 上限，可随时停止；按实际用量结算，持续模式不能与会话目标同时开启。</p>
      )}
    </div>
  );
}
