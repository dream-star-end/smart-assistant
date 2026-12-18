import type { PersistentLimits } from "@openclaude/protocol/browser";
import { usePersistentControl } from "./persistentTurn";

const options = [
  ["minutes", "最长用时", [[5, "5 分钟"], [15, "15 分钟"], [60, "1 小时"], [240, "4 小时"], [1440, "24 小时"]]],
  ["tokens", "Token 预算", [[100_000, "10 万"], [500_000, "50 万"], [1_000_000, "100 万"], [5_000_000, "500 万"], [20_000_000, "2,000 万"]]],
] as const satisfies readonly [keyof PersistentLimits, string, readonly [number, string][]][];

export function PersistentTurnControl() {
  const control = usePersistentControl();
  if (!control) return null;
  const { active, stale, limits, select } = control;
  return (
    <div className="space-y-2">
      <button type="button" data-effort="persistent" aria-pressed={active}
        className="oc-btn-tactile flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-border px-3 text-meta font-medium text-fg hover:bg-hover aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent"
        onClick={() => select(!active)}>
        <span>∞ 持续模式</span>
        <span className="text-caption">{stale ? "已失效 · 清除" : active ? "仅下条 · 关闭" : "仅下一条"}</span>
      </button>
      {active && !stale && (
        <>
          <div className="grid grid-cols-2 gap-2">
            {options.map(([field, label, values]) => (
              <label className="min-w-0 text-caption text-muted" key={field}>
                {label}
                <select aria-label={label} className="mt-1 min-h-11 w-full rounded-lg border border-border bg-surface px-2 text-meta text-fg"
                  value={limits[field]} onChange={e => select(true, { ...limits, [field]: Number(e.target.value) })}>
                  {values.map(([value, title]) => <option key={value} value={value}>{title}</option>)}
                </select>
              </label>
            ))}
          </div>
          <p className="text-caption text-muted">自动迭代，可随时停止。主对话按用量回报检查预算，实际可能超出；子任务另计。不能与目标或计划模式同用。</p>
        </>
      )}
    </div>
  );
}
