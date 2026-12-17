/**
 * SwarmElapsedTicker — Isolated 1-second timer leaf component.
 *
 * Keeps elapsed time updates strictly inside this leaf so parent trees
 * (SwarmBoardDrawer with up to 120 Markdown posts, SwarmInlineCard,
 * PinnedSwarmDock, LiveAgentCapsule) never re-render every second.
 * Supports both wall-clock (`startedAt` → `endedAt`) and incremental member
 * telemetry (`baseElapsedMs` + live delta while `active === true`) with zero
 * client/server clock-skew drift.
 */
import { memo, useEffect, useState } from "react";
import { formatSwarmElapsed, formatTelemetryDuration } from "../../lib/ui/elapsed";

function computeSwarmTickerText(opts: {
  hasBaseElapsed: boolean;
  baseElapsedMs?: number;
  startedAt?: number;
  endedAt?: number;
  active: boolean;
  now: number;
  anchorAt: number;
  format: "clock" | "telemetry";
}): string {
  if (opts.hasBaseElapsed) {
    const base = opts.baseElapsedMs ?? 0;
    const liveMs = opts.active ? base + Math.max(0, opts.now - opts.anchorAt) : base;
    return opts.format === "telemetry"
      ? formatTelemetryDuration(liveMs)
      : formatSwarmElapsed(1, 1 + liveMs);
  }
  if (!opts.startedAt || opts.startedAt <= 0) return "";
  const endRef = opts.active ? opts.now : opts.endedAt;
  if (!opts.active && (!endRef || endRef < opts.startedAt)) return "";
  const elapsedMs = Math.max(0, (endRef ?? opts.now) - opts.startedAt);
  return opts.format === "telemetry"
    ? formatTelemetryDuration(elapsedMs)
    : formatSwarmElapsed(opts.startedAt, endRef);
}

export const SwarmElapsedTicker = memo(function SwarmElapsedTicker({
  startedAt,
  endedAt,
  baseElapsedMs,
  format = "clock",
  approx = false,
  active,
  prefix,
  className,
  title,
  "data-testid": testId,
}: {
  startedAt?: number;
  endedAt?: number;
  baseElapsedMs?: number;
  format?: "clock" | "telemetry";
  approx?: boolean;
  active: boolean;
  prefix?: string;
  className?: string;
  title?: string;
  "data-testid"?: string;
}) {
  const hasBaseElapsed =
    typeof baseElapsedMs === "number" && Number.isFinite(baseElapsedMs) && baseElapsedMs >= 0;
  const [anchor, setAnchor] = useState(() => ({
    base: hasBaseElapsed ? baseElapsedMs : -1,
    at: Date.now(),
  }));
  const [now, setNow] = useState(() => Date.now());

  const effectiveAnchor =
    hasBaseElapsed && anchor.base !== baseElapsedMs
      ? { base: baseElapsedMs, at: Date.now() }
      : anchor;
  if (effectiveAnchor !== anchor) setAnchor(effectiveAnchor);

  const canTick = active && (hasBaseElapsed || Boolean(startedAt && startedAt > 0));

  useEffect(() => {
    if (!canTick) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [canTick]);

  const text = computeSwarmTickerText({
    hasBaseElapsed,
    baseElapsedMs,
    startedAt,
    endedAt,
    active,
    now,
    anchorAt: effectiveAnchor.at,
    format,
  });
  if (!text) return null;
  const fullPrefix = `${prefix ?? ""}${approx ? "~" : ""}`;

  return (
    <span data-testid={testId} title={title} className={className}>
      {fullPrefix ? `${fullPrefix}${text}` : text}
    </span>
  );
});
