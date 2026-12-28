import { userFacingError } from "../../lib/userErrorView";
import { RefreshCw } from "lucide-react";
import { useMemo } from "react";
import {
  ActiveCronOriginSessionContext,
  isValidWebchatOriginSessionKey,
  useActiveCronOriginSessionKey,
} from "../useCronOriginSessionContext";
import type { CronRunRecord, CronRunStatus, PublicModel } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Field, Select, StatusDot, TimeAgo } from "../../components/ui";

export {
  ActiveCronOriginSessionContext,
  isValidWebchatOriginSessionKey,
  useActiveCronOriginSessionKey,
};

/** Matches `packages/gateway/src/cronModelPolicy.ts` (`CRON_MASTER_ROUTE_REQUIRED_ENGINES`). */
export const CRON_ROUTE_REQUIRED_ENGINES: ReadonlySet<string> = new Set([
  "antigravity",
  "grok",
  "zcode",
]);

export const CRON_ORIGIN_MODEL_CONFLICT_REASON =
  "「在当前对话里继续执行」会自动沿用原对话的模型与思考深度，无需单独指定。";

export const CRON_ORIGIN_REQUIRES_WEBCHAT_REASON =
  "当前未处于活跃的网页对话，仅支持独立后台运行；在具体网页对话中打开时可选择「在当前对话里继续执行」。";

export const CRON_EFFORT_SELECT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "", label: "跟随默认" },
  { value: "low", label: "轻快" },
  { value: "medium", label: "标准" },
  { value: "high", label: "深度" },
  { value: "xhigh", label: "极致" },
];

export function buildCronModelSelectOptions(
  models?: ReadonlyArray<PublicModel>,
  currentModel?: string,
): Array<{ value: string; label: string }> {
  const base: Array<{ value: string; label: string }> = [
    { value: "", label: "跟随默认（按专家配置）" },
  ];
  const seen = new Set<string>([""]);
  if (models && models.length > 0) {
    for (const item of models) {
      if (!item.id || seen.has(item.id) || item.degraded) continue;
      if (item.engine && CRON_ROUTE_REQUIRED_ENGINES.has(item.engine)) continue;
      seen.add(item.id);
      const display = typeof item.display_name === "string" && item.display_name.trim()
        ? item.display_name.trim()
        : item.id;
      base.push({ value: item.id, label: display });
    }
  }
  const trimmedCurrent = currentModel?.trim() ?? "";
  if (trimmedCurrent && !seen.has(trimmedCurrent)) {
    base.push({ value: trimmedCurrent, label: trimmedCurrent });
  }
  return base;
}

export function CronExecutionFields({
  resume,
  canSelectOrigin,
  onResumeChange,
  model,
  onModelChange,
  effort,
  onEffortChange,
  models,
}: {
  resume: "isolated" | "origin-session";
  canSelectOrigin: boolean;
  onResumeChange: (next: "isolated" | "origin-session") => void;
  model: string;
  onModelChange: (next: string) => void;
  effort: string;
  onEffortChange: (next: string) => void;
  models?: ReadonlyArray<PublicModel>;
}) {
  const isOrigin = resume === "origin-session";
  const modelOptions = useMemo(
    () => buildCronModelSelectOptions(models, model),
    [models, model],
  );
  const effortOptions = useMemo(() => {
    const trimmed = effort.trim();
    if (trimmed && !CRON_EFFORT_SELECT_OPTIONS.some((o) => o.value === trimmed)) {
      return [
        ...CRON_EFFORT_SELECT_OPTIONS,
        { value: trimmed, label: trimmed === "max" ? "极致" : trimmed },
      ];
    }
    return CRON_EFFORT_SELECT_OPTIONS;
  }, [effort]);
  const resumeHint = isOrigin
    ? "到点后直接在当前网页对话里继续执行，自动携带该对话的完整上下文。"
    : !canSelectOrigin
      ? CRON_ORIGIN_REQUIRES_WEBCHAT_REASON
      : "独立在后台运行，不打断当前对话。";

  return (
    <div className="flex flex-col gap-3" data-testid="cron-execution-fields">
      <Field label="执行方式" hint={resumeHint}>
        <Select
          aria-label="执行方式"
          data-testid="cron-resume-mode-select"
          value={resume}
          onValueChange={(v) => onResumeChange(v as "isolated" | "origin-session")}
          options={[
            { value: "isolated", label: "独立后台运行（推荐）" },
            {
              value: "origin-session",
              label: "在当前对话里继续执行",
              disabled: !canSelectOrigin,
            },
          ]}
          inputSize="sm"
          className="sm:w-72"
        />
      </Field>

      <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
        <Field label="指定模型">
          <Select
            aria-label="指定模型"
            data-testid="cron-model-select"
            value={isOrigin ? "" : model}
            onValueChange={onModelChange}
            disabled={isOrigin}
            options={modelOptions}
            inputSize="sm"
          />
        </Field>
        <Field label="思考深度">
          <Select
            aria-label="思考深度"
            data-testid="cron-effort-select"
            value={isOrigin ? "" : effort}
            onValueChange={onEffortChange}
            disabled={isOrigin}
            options={effortOptions}
            inputSize="sm"
          />
        </Field>
      </div>

      {isOrigin && (
        <p
          data-testid="cron-origin-model-disabled-hint"
          className="text-caption text-muted"
        >
          {CRON_ORIGIN_MODEL_CONFLICT_REASON}
        </p>
      )}
    </div>
  );
}

export const CRON_RUN_STATUS_META: Record<
  CronRunStatus,
  { label: string; shortLabel: string; tone: "success" | "neutral" | "danger" }
> = {
  succeeded: { label: "成功", shortLabel: "最近成功", tone: "success" },
  silent: { label: "静默完成", shortLabel: "最近静默", tone: "neutral" },
  failed: { label: "执行失败", shortLabel: "最近失败", tone: "danger" },
};

export function formatCronDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}分${rem}秒` : `${mins}分`;
}

function formatRunClock(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export interface CronRunHistoryState {
  loading: boolean;
  error: string | null;
  runs: CronRunRecord[] | null;
}

export function CronRunHistoryPanel({
  jobId,
  state,
  onRefresh,
  testId,
}: {
  jobId: string;
  state: CronRunHistoryState;
  onRefresh: () => void;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId ?? `cron-history-panel-${jobId}`}
      className="flex flex-col gap-2 rounded-xl border border-border/70 bg-bg/60 p-3 text-caption"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-muted">最近执行记录</span>
        <button
          type="button"
          onClick={onRefresh}
          disabled={state.loading}
          aria-label="刷新执行记录"
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption text-faint transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          <RefreshCw size={11} className={cn(state.loading && "animate-spin")} aria-hidden="true" />
          刷新
        </button>
      </div>
      {state.loading && state.runs === null ? (
        <div className="flex flex-col gap-1.5">
          <div className="h-8 animate-pulse rounded-lg bg-hover/70" />
          <div className="h-8 animate-pulse rounded-lg bg-hover/50" />
        </div>
      ) : state.error ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-danger-soft/60 px-2.5 py-2 text-danger">
          <span className="min-w-0 truncate">{state.error}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="shrink-0 font-medium underline underline-offset-2"
          >
            重试
          </button>
        </div>
      ) : !state.runs || state.runs.length === 0 ? (
        <p className="py-1 text-faint">暂无执行记录，可点击「立即试跑」验证指令效果。</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {state.runs.map((run) => {
            const stMeta = CRON_RUN_STATUS_META[run.status] ?? CRON_RUN_STATUS_META.failed;
            return (
              <li
                key={run.id}
                data-cron-run-item={run.id}
                className="flex flex-col gap-1 rounded-lg border border-border/60 bg-surface/90 px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <div className="flex items-center gap-1.5">
                    <StatusDot tone={stMeta.tone} />
                    <span
                      className={cn(
                        "font-medium",
                        run.status === "failed" ? "text-danger" : "text-fg",
                      )}
                    >
                      {stMeta.label}
                    </span>
                    <span className="rounded bg-hover px-1.5 py-0.5 text-caption text-muted">
                      {run.trigger === "manual" ? "试跑" : "定时"}
                    </span>
                    <span className="tabular-nums text-faint">
                      耗时 {formatCronDuration(run.durationMs)}
                    </span>
                  </div>
                  <span className="tabular-nums text-faint">
                    <TimeAgo value={run.finishedAt} /> · {formatRunClock(run.finishedAt)}
                  </span>
                </div>
                {run.status === "failed" && (run.error || run.summary) ? (
                  <p className="line-clamp-2 break-words text-danger">{userFacingError(run.error || run.summary, "本次任务未完成，请检查任务设置或稍后再试。")}</p>
                ) : run.summary ? (
                  <p className="line-clamp-2 break-words text-muted">{run.summary}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
