/**
 * RoundtableHandoffBar — Soft Studio 圆桌结案态柔绿完工转交带（OCV5-1113 · 方案 A 预填确认）。
 *
 * 呈现三大动作：
 *   1. 转蜂群并行执行（自动切 swarm + Antigravity 模型 + 预填决议芯片）
 *   2. 转单兵执行（自动切 solo + 预填决议芯片）
 *   3. 存为任务待办（调用 taskboardApi.createTicket 建 backlog 单）
 */
import type { RoundtableHandoffPayload, SwarmSnapshot } from "@openclaude/protocol/browser";
import { Check, ClipboardList, Play, Quote } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils";
import { Button, Spinner } from "../ui";
import { SolarIcon } from "../ui/SolarIcons";
import { buildRoundtableHandoffPayload } from "./roundtableUtils";

export type RoundtableHandoffBarProps = {
  snapshot: SwarmSnapshot;
  compact?: boolean;
  onHandoff?: (handoff: RoundtableHandoffPayload, targetMode: "swarm" | "solo") => void;
  onSaveTicket?: (snapshot: SwarmSnapshot) => Promise<void> | void;
  onQuoteFollowUp?: () => void;
  className?: string;
};

export function RoundtableHandoffBar({
  snapshot,
  compact = false,
  onHandoff,
  onSaveTicket,
  onQuoteFollowUp,
  className,
}: RoundtableHandoffBarProps) {
  const [savingTicket, setSavingTicket] = useState(false);
  const [showAlternatives, setShowAlternatives] = useState(false);
  const automatic = snapshot.roundtable?.leaderExecutionRequested === true;

  const handleHandoff = (targetMode: "swarm" | "solo") => {
    if (!onHandoff) return;
    const payload = buildRoundtableHandoffPayload(snapshot, targetMode);
    if (!payload) return;
    onHandoff(payload, targetMode);
  };

  const handleSaveTicket = async () => {
    if (!onSaveTicket || savingTicket) return;
    setSavingTicket(true);
    try {
      await onSaveTicket(snapshot);
    } finally {
      setSavingTicket(false);
    }
  };

  return (
    <div
      data-testid="roundtable-handoff-bar"
      data-compact={compact ? "true" : undefined}
      data-tone="success"
      className={cn(
        "oc-studio-tint flex flex-wrap items-center justify-between gap-2.5",
        compact ? "rounded-xl px-3.5 py-2.5" : "rounded-none border-x-0 border-b-0 px-4 py-3 sm:px-5",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 text-caption">
        <span
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-success text-success-fg"
          aria-hidden
        >
          <Check size={11} strokeWidth={2.75} />
        </span>
        <span className="truncate font-semibold text-fg">
          {automatic ? "主模型负责执行，进度和结果见对话" : "圆桌已决议，可将结论直接转为执行任务"}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {onHandoff && automatic && !showAlternatives && (
          <Button type="button" size="sm" variant="secondary" onClick={() => setShowAlternatives(true)}>
            手动转交
          </Button>
        )}
        {onHandoff && (!automatic || showAlternatives) && (
          <>
            <Button
              type="button"
              size="sm"
              variant="accent"
              data-testid="roundtable-handoff-swarm-btn"
              onClick={() => handleHandoff("swarm")}
              className="oc-spring-press min-h-10 gap-1.5 rounded-full px-3 sm:min-h-8"
            >
              <SolarIcon name="swarm" size={13} tone="inherit" />
              <span>转蜂群并行执行</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="roundtable-handoff-solo-btn"
              onClick={() => handleHandoff("solo")}
              className="oc-spring-press min-h-10 gap-1.5 rounded-full px-3 sm:min-h-8"
            >
              <Play size={12} aria-hidden />
              <span>转单兵执行</span>
            </Button>
          </>
        )}
        {onSaveTicket && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={savingTicket}
            data-testid="roundtable-save-ticket-btn"
            onClick={() => void handleSaveTicket()}
            className="oc-spring-press min-h-10 gap-1.5 rounded-full px-3 sm:min-h-8"
          >
            {savingTicket ? <Spinner size={12} /> : <ClipboardList size={12} aria-hidden />}
            <span>存为任务待办</span>
          </Button>
        )}
        {onQuoteFollowUp && !compact && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="roundtable-quote-followup-btn"
            onClick={onQuoteFollowUp}
            className="oc-spring-press min-h-10 gap-1 rounded-full px-3 text-muted hover:text-fg sm:min-h-8"
          >
            <Quote size={12} aria-hidden />
            <span>引用继续追问</span>
          </Button>
        )}
      </div>
    </div>
  );
}
