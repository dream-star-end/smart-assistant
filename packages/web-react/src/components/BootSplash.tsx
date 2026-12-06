import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { BRAND } from "../lib/brand";

/** 慢网提示出现的时机:正常网络下启动续期 / 懒块远小于这个值,看不到任何变化。 */
export const BOOT_SLOW_HINT_MS = 4000;
export const BOOT_STALL_HINT_MS = 20_000;

/**
 * 全屏启动 / 懒块加载态（OCV5-421 / OCV5-1087）。
 * 与 index.html 的 `.oc-boot` 首帧占位像素级一致：无卡片全画幅编辑级构图、官方几何「从」徽标、
 * 中英字标与 112×2px 发丝线性进度轨，消除预加载到 React 水合的视觉跳变；
 * 超过 4s 淡入慢网提示，超过 20s 出现「刷新重试」。
 */
// 启动期会先后经过几个懒加载边界,每个边界挂自己的 BootSplash;若按「本实例挂载」计时,每次换边界
// 都从 0 重数,慢网下提示永远出不来。改为按「连续处于加载态」计时:上一个 splash 卸载后 1 秒内又挂上
// 视为同一段加载。首段从页面导航开始算(之前是 index.html 的静态占位)。
let splashSince: number | null = null;
let splashLeftAt = 0;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function stageAt(elapsed: number): 0 | 1 | 2 {
  return elapsed >= BOOT_STALL_HINT_MS ? 2 : elapsed >= BOOT_SLOW_HINT_MS ? 1 : 0;
}

export function BootSplash({ slowHint = "网络较慢，正在加载…" }: { slowHint?: string } = {}) {
  const [since] = useState(() => {
    // First splash of the page: count from navigation start, unless it only shows up much later
    // (a lazy chunk long after boot) — then count from now.
    if (splashSince === null) splashSince = now() < 30_000 ? 0 : now();
    else if (now() - splashLeftAt > 1000) splashSince = now();
    return splashSince;
  });
  const [stage, setStage] = useState<0 | 1 | 2>(() => stageAt(now() - since));
  useEffect(() => {
    const tick = () => setStage(stageAt(now() - since));
    const timers = [BOOT_SLOW_HINT_MS, BOOT_STALL_HINT_MS]
      .map((at) => at - (now() - since))
      .filter((ms) => ms > 0)
      .map((ms) => setTimeout(tick, ms + 20));
    tick();
    return () => {
      for (const t of timers) clearTimeout(t);
      splashLeftAt = now();
    };
  }, [since]);

  return (
    <output
      className="relative flex h-full w-full select-none flex-col items-center justify-center overflow-hidden bg-bg px-6 text-muted"
      aria-live="polite"
      aria-label={`${BRAND.name}正在加载`}
    >
      <div className="flex flex-col items-center pb-[6vh]">
        <div
          aria-hidden="true"
          className="oc-boot-emblem grid size-14 shrink-0 place-items-center rounded-2xl"
        >
          <svg
            viewBox="48 48 416 416"
            className="size-9"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M188 132c0 88-30 172-88 244"
              stroke="currentColor"
              strokeWidth="48"
              strokeLinecap="round"
            />
            <path
              d="M278 132c0 92 44 176 134 244"
              stroke="currentColor"
              strokeWidth="48"
              strokeLinecap="round"
            />
            <circle cx="246" cy="262" r="24" fill="currentColor" />
          </svg>
        </div>

        <div className="mt-5 flex flex-col items-center text-center">
          <span className="pl-[0.16em] text-lg font-semibold leading-none tracking-[0.16em] text-fg">
            {BRAND.name}
          </span>
          <span className="mt-2 pl-[0.32em] text-micro font-medium uppercase leading-none tracking-[0.32em] text-faint">
            {BRAND.nameEn}
          </span>
        </div>

        <div className="oc-boot-track mt-7" aria-hidden="true">
          <span className="oc-boot-rail" />
        </div>

        <div className="mt-4 flex min-h-14 flex-col items-center justify-start gap-3">
          {stage >= 1 && (
            <p
              className="animate-fade text-meta font-normal text-faint"
              data-testid="boot-slow-hint"
            >
              {slowHint}
            </p>
          )}
          {stage >= 2 && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="oc-btn-tactile oc-btn-secondary-craft animate-fade inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-meta font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />
              刷新重试
            </button>
          )}
        </div>
      </div>

      <p
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-[max(2rem,calc(env(safe-area-inset-bottom,0px)+1.25rem))] text-center pl-[0.2em] text-caption font-normal tracking-[0.2em] text-faint opacity-65"
      >
        {BRAND.tagline}
      </p>
    </output>
  );
}

/** Test hook: forget the shared splash period. */
export function resetBootSplashForTest(): void {
  splashSince = null;
  splashLeftAt = 0;
}
