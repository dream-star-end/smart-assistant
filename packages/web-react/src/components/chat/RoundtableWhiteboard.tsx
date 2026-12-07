/**
 * RoundtableWhiteboard — 活体白板侧栏（OCV5-1113 / OCV5-1128 · Clarvy Atelier）。
 *
 * 实时呈现结构化区块：
 *   - 共享摸排简报 (`planningBriefing` / `planningRationale`)
 *   - 待你拍板 🎯 (`decisionsNeeded`)
 *   - 已达共识 ✅ (`consensus`)
 *   - 核心分歧 ⚡ 及各方立场对比 (`conflicts`)
 *   - 下周期聚焦 🧭 (`nextFocus`)
 *   - 决议摘要 📄 (`resolutionSummary` / `summary` + 落盘路径)
 */
import type { RoundtableSnapshotMeta } from "@openclaude/protocol/browser";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  FileText,
  Info,
  Scale,
  Sparkles,
  Target,
  Zap,
} from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils";
import { Badge } from "../ui";
import { humanizeSwarmModel } from "./swarmUtils";

const BRIEFING_COLLAPSE_THRESHOLD = 260;

function keyedStrings(items: readonly string[]): Array<{ key: string; text: string }> {
  const seen = new Map<string, number>();
  return items.map((text) => {
    const count = (seen.get(text) ?? 0) + 1;
    seen.set(text, count);
    return { key: `${text}::${count}`, text };
  });
}

export type RoundtableWhiteboardProps = {
  meta?: RoundtableSnapshotMeta;
  className?: string;
};

export function RoundtableWhiteboard({ meta, className }: RoundtableWhiteboardProps) {
  const wb = meta?.whiteboard;
  const isPlanning = meta?.stage === "planning";
  const summaryText = meta?.resolutionSummary?.trim() || wb?.summary?.trim() || "";
  const planningBriefing = meta?.planningBriefing?.trim() || "";
  const planningRationale = meta?.planningRationale?.trim() || "";
  const planningFallback = Boolean(meta?.planningFallback);
  const plannerModelLabel = humanizeSwarmModel(meta?.plannerModel);
  const hasBriefingSection = Boolean(planningBriefing || planningRationale);
  const isLongBriefing = planningBriefing.length > BRIEFING_COLLAPSE_THRESHOLD;
  const [briefingExpanded, setBriefingExpanded] = useState(false);
  const displayedBriefing =
    isLongBriefing && !briefingExpanded
      ? `${planningBriefing.slice(0, BRIEFING_COLLAPSE_THRESHOLD).trimEnd()}…`
      : planningBriefing;

  const hasAnyContent = Boolean(
    hasBriefingSection ||
      summaryText ||
      wb?.consensus?.length ||
      wb?.conflicts?.length ||
      wb?.decisionsNeeded?.length ||
      wb?.nextFocus?.length,
  );

  return (
    <div
      data-testid="roundtable-whiteboard"
      className={cn("flex h-full flex-col overflow-y-auto bg-surface/55 p-3.5", className)}
    >
      <div className="mb-3 flex items-center justify-between gap-2 border-b border-border/70 pb-2">
        <span className="inline-flex items-center gap-1.5 text-meta font-semibold text-fg">
          <Scale size={14} aria-hidden className="text-accent" />
          <span>活体白板</span>
        </span>
        {wb && wb.updatedByRound > 0 && (
          <span
            data-testid="roundtable-whiteboard-round"
            className="font-mono text-micro text-faint tabular-nums"
          >
            更新于第 {wb.updatedByRound} 轮
          </span>
        )}
      </div>

      {!hasAnyContent ? (
        <div
          data-testid="roundtable-whiteboard-empty"
          className="flex flex-1 flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-border bg-bg/50 px-4 py-8 text-center"
        >
          <p className="text-meta font-medium text-fg">
            {isPlanning ? "主模型摸排组局中" : "白板待生成"}
          </p>
          <p className="text-caption leading-relaxed text-faint">
            {isPlanning
              ? "主模型正在摸排议题背景并规划席位，完成后将在此呈现共享简报与组局说明。"
              : "待首轮盲投与交锋推进后，Carbon 裁判将自动提炼共识、分歧与待拍板事项。"}
          </p>
        </div>
      ) : (
        <div className="space-y-3.5">
          {/* 待你拍板 */}
          {wb?.decisionsNeeded && wb.decisionsNeeded.length > 0 && (
            <section
              data-testid="roundtable-wb-decisions"
              className="rounded-xl border border-warning/35 bg-warning-soft/55 p-3"
            >
              <h3 className="mb-1.5 flex items-center gap-1.5 text-caption font-semibold text-warning">
                <Target size={13} aria-hidden />
                <span>待你拍板 ({wb.decisionsNeeded.length})</span>
              </h3>
              <ul className="space-y-1.5 text-caption leading-relaxed text-fg">
                {keyedStrings(wb.decisionsNeeded).map(({ key, text }) => (
                  <li key={key} className="flex items-start gap-1.5">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
                    <span>{text}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* 共享摸排简报 */}
          {hasBriefingSection && (
            <section
              data-testid="roundtable-wb-briefing"
              className="rounded-xl border border-border/80 bg-surface p-3"
            >
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                <h3 className="flex items-center gap-1.5 text-caption font-semibold text-fg">
                  <Sparkles size={13} aria-hidden className="text-accent" />
                  <span>共享摸排简报</span>
                </h3>
                {plannerModelLabel && (
                  <span
                    data-testid="roundtable-wb-briefing-model"
                    className="rounded-full border border-border/75 bg-bg px-2 py-0 text-micro text-muted"
                  >
                    {plannerModelLabel}
                  </span>
                )}
              </div>

              {planningFallback && (
                <div
                  data-testid="roundtable-wb-briefing-fallback"
                  className="mb-2 flex items-start gap-1.5 rounded-lg border border-warning/30 bg-warning-soft/45 px-2.5 py-1.5 text-micro leading-snug text-warning"
                >
                  <Info size={12} aria-hidden className="mt-0.5 shrink-0" />
                  <span>已启用默认组局回退，席位按基础配置启动。</span>
                </div>
              )}

              {planningRationale && (
                <p
                  data-testid="roundtable-wb-briefing-rationale"
                  className="mb-2 rounded-lg border border-border/65 bg-bg/70 px-2.5 py-1.5 text-micro leading-relaxed text-muted"
                >
                  <span className="font-medium text-fg/85">组局说明：</span>
                  {planningRationale}
                </p>
              )}

              {planningBriefing && (
                <div>
                  <p
                    data-testid="roundtable-wb-briefing-text"
                    className="whitespace-pre-wrap break-words text-caption leading-relaxed text-fg/90"
                  >
                    {displayedBriefing}
                  </p>
                  {isLongBriefing && (
                    <button
                      type="button"
                      data-testid="roundtable-wb-briefing-toggle"
                      aria-expanded={briefingExpanded}
                      onClick={() => setBriefingExpanded((v) => !v)}
                      className="mt-1.5 inline-flex items-center gap-1 text-micro font-medium text-accent transition-opacity hover:opacity-80"
                    >
                      {briefingExpanded ? (
                        <>
                          <ChevronUp size={12} aria-hidden />
                          <span>收起简报</span>
                        </>
                      ) : (
                        <>
                          <ChevronDown size={12} aria-hidden />
                          <span>展开完整简报</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 已达共识 */}
          {wb?.consensus && wb.consensus.length > 0 && (
            <section
              data-testid="roundtable-wb-consensus"
              className="rounded-xl border border-border/80 bg-surface p-3"
            >
              <h3 className="mb-1.5 flex items-center gap-1.5 text-caption font-semibold text-success">
                <CheckCircle2 size={13} aria-hidden />
                <span>已达共识 ({wb.consensus.length})</span>
              </h3>
              <ul className="space-y-1.5 text-caption leading-relaxed text-fg/90">
                {keyedStrings(wb.consensus).map(({ key, text }) => (
                  <li key={key} className="flex items-start gap-1.5">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-success" aria-hidden />
                    <span>{text}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* 核心分歧及各方立场对比 */}
          {wb?.conflicts && wb.conflicts.length > 0 && (
            <section
              data-testid="roundtable-wb-conflicts"
              className="rounded-xl border border-border/80 bg-surface p-3"
            >
              <h3 className="mb-2 flex items-center gap-1.5 text-caption font-semibold text-fg">
                <Zap size={13} aria-hidden className="text-accent" />
                <span>核心分歧 ({wb.conflicts.length})</span>
              </h3>
              <div className="space-y-2">
                {wb.conflicts.map((conflict) => (
                  <div
                    key={conflict.id}
                    data-testid={`roundtable-conflict-${conflict.id}`}
                    className="rounded-lg border border-border/70 bg-bg/75 p-2.5"
                  >
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="text-caption font-semibold text-fg">{conflict.topic}</span>
                      <Badge
                        tone={conflict.status === "resolved" ? "success" : "warning"}
                        size="sm"
                        className="shrink-0 py-0 text-micro"
                      >
                        {conflict.status === "resolved" ? "已收敛" : "待收敛"}
                      </Badge>
                    </div>
                    <div className="space-y-1">
                      {conflict.positions.map((pos, pIdx) => (
                        <div
                          key={`${conflict.id}-${pos.member}-${pIdx}`}
                          className="flex items-start gap-1.5 rounded-md bg-surface/85 px-2 py-1 text-micro leading-snug"
                        >
                          <span className="shrink-0 font-semibold text-fg">{pos.member}:</span>
                          <span className="min-w-0 flex-1 text-muted">{pos.stance}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* 下周期聚焦 */}
          {wb?.nextFocus && wb.nextFocus.length > 0 && (
            <section
              data-testid="roundtable-wb-next-focus"
              className="rounded-xl border border-border/80 bg-surface p-3"
            >
              <h3 className="mb-1.5 flex items-center gap-1.5 text-caption font-semibold text-muted">
                <Compass size={13} aria-hidden className="text-accent" />
                <span>下周期聚焦</span>
              </h3>
              <ul className="space-y-1 text-caption leading-relaxed text-fg/85">
                {keyedStrings(wb.nextFocus).map(({ key, text }) => (
                  <li key={key} className="flex items-start gap-1.5">
                    <span className="mt-1.5 size-1 shrink-0 rounded-full bg-fg/45" aria-hidden />
                    <span>{text}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* 决议摘要 */}
          {summaryText && (
            <section
              data-testid="roundtable-wb-summary"
              className="rounded-xl border border-border-strong/70 bg-bg/80 p-3"
            >
              <h3 className="mb-1.5 flex items-center gap-1.5 text-caption font-semibold text-fg">
                <FileText size={13} aria-hidden className="text-muted" />
                <span>决议摘要</span>
              </h3>
              <p className="whitespace-pre-wrap text-caption leading-relaxed text-fg/90">
                {summaryText}
              </p>
              {meta?.resolutionPath && (
                <p
                  data-testid="roundtable-resolution-path"
                  className="mt-2 truncate rounded-md border border-border/70 bg-surface px-2 py-1 font-mono text-micro text-faint"
                  title={meta.resolutionPath}
                >
                  {meta.resolutionPath}
                </p>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
