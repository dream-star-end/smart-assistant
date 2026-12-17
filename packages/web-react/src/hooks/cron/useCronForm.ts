import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { buildSchedule, cronHuman, formatShanghaiTimeInLocal, type ScheduleMode, scheduleToPreset } from "../../lib/cron";
import { useProjectScope } from "../useProjectScope";
import type { AuthSession, CronJob, PublicModel } from "../../lib/types";
import { isValidWebchatOriginSessionKey, useActiveCronOriginSessionKey } from "./CronExecutionFields";
import { type CronProjectOption, deliverCopy, type FormSeed } from "./cronPresentation";

/**
 * 新建 / 编辑共用表单。编辑态（传入 job）：预填全部字段；schedule 能还原成
 * 每天/每周 预设就还原，否则落高级 cron（并给出解释与「改用友好模式」出口）。
 * 送达方式与一次性属性同样可改；把一次性改回重复时若任务已因触发被自动停用，
 * 会随保存一并重新启用。
 *
 * 失败一律**内联**报在本表单底部（发起它的容器内）：改造前错误被扔到面板顶部的
 * 顶层 Alert 里，列表一长就在视口之外，用户只会觉得「点了没反应」。
 */
export interface CronFormProps {
  auth: AuthSession;
  job?: CronJob;
  seed?: FormSeed | null;
  deliverSelect: Array<{ value: string; label: string }>;
  onCancel: () => void;
  /** 创建时后端可能不回显 job（此时给 null，由调用方走后台对账补齐）。 */
  onSaved: (saved: CronJob | null) => void;
  /** 编辑态的删除入口(OCV5-360:删除从行内挪进编辑表单底部,危险操作在左、保存在右)。 */
  onDelete?: () => void;
  deleteDisabled?: boolean;
  /** 精简友好模式：用清晰胶囊切换周期并收纳次要项，适合「我的任务」新建/编辑弹窗。 */
  simplified?: boolean;
  /** 可选的工作项目列表（用于选择「固定项目」时显式指定归属项目）。 */
  projects?: ReadonlyArray<CronProjectOption>;
  /** 默认选中的工作项目 ID（例如任务看板当前活跃项目，优先于聊天侧全局工作项目）。 */
  defaultBoardProjectId?: string | null;
  /** 外部 Modal footer 绑定表单标识（与 hideActions 配合固定底栏提交按钮）。 */
  formId?: string;
  /** 当外部 Modal 使用固定 footer 渲染操作按钮时隐藏表单内联操作行。 */
  hideActions?: boolean;
  /** 向外同步提交态与可提交状态，供 Modal 固定底栏驱动 loading / disabled。 */
  onSubmitStateChange?: (state: { busy: boolean; canSubmit: boolean }) => void;
  /** 向外暴露显式提交触发器，供 Modal 固定底栏按钮直接触发表单提交。 */
  submitRef?: React.MutableRefObject<(() => void) | null>;
  /** 当前活跃的 webchat DM 会话键（`agent:<agentId>:webchat:dm:<sessionId>`）；存在时允许选 `origin-session`。 */
  currentSessionKey?: string | null;
  /** 可选公开模型清单，供独立后台执行模式选择模型。 */
  models?: ReadonlyArray<PublicModel>;
}

export function useCronForm({
  auth,
  job,
  seed,
  deliverSelect,
  onSaved,
  projects,
  defaultBoardProjectId,
  onSubmitStateChange,
  submitRef,
  currentSessionKey,
}: CronFormProps) {
  const editing = !!job;
  const scheduleModeGroupName = useId();
  const preset = editing ? scheduleToPreset(job?.schedule) : null;
  /** 编辑态且还原不出友好预设（一次性/复杂 cron）：要给解释，不能把人直接扔进裸表达式。 */
  const unrestorable = editing && !preset;

  const initialMode: ScheduleMode =
    seed?.mode ?? (editing ? (preset?.mode ?? "advanced") : "daily");
  const [mode, setMode] = useState<ScheduleMode>(initialMode);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(initialMode === "advanced");
  const [time, setTime] = useState(
    seed?.time ?? (preset && "time" in preset ? preset.time : "09:00"),
  );
  const [weekday, setWeekday] = useState(
    seed?.weekday ?? (preset?.mode === "weekly" ? preset.weekday : 1),
  );
  const [monthday, setMonthday] = useState(
    seed?.monthday ?? (preset?.mode === "monthly" ? preset.monthday : 1),
  );
  const [everyHours, setEveryHours] = useState(
    seed?.everyHours ?? (preset?.mode === "hourly" ? preset.everyHours : 2),
  );
  const [hourlyMinute, setHourlyMinute] = useState(
    seed?.minute ?? (preset?.mode === "hourly" ? preset.minute : 0),
  );
  const [minutes, setMinutes] = useState(seed?.minutes ?? 10);
  const [at, setAt] = useState(seed?.at ?? "");
  const [cron, setCron] = useState(seed?.cron ?? job?.schedule ?? "0 9 * * *");
  const [advOneshot, setAdvOneshot] = useState(editing ? !!job?.oneshot : false);
  const [label, setLabel] = useState(seed?.label ?? job?.label ?? "");
  const [prompt, setPrompt] = useState(seed?.prompt ?? job?.prompt ?? "");
  const [deliver, setDeliver] = useState(seed?.deliver ?? job?.deliver ?? "webchat");
  const contextSessionKey = useActiveCronOriginSessionKey();
  const rawSessionKey = currentSessionKey !== undefined ? currentSessionKey : contextSessionKey;
  const validCurrentSessionKey = isValidWebchatOriginSessionKey(rawSessionKey)
    ? rawSessionKey!.trim()
    : null;
  const existingExtendedJob = job as
    | (CronJob & { sourceSessionKey?: string; model?: string; effort?: string })
    | undefined;
  const existingOriginKey =
    existingExtendedJob?.resume === "origin-session" &&
    isValidWebchatOriginSessionKey(existingExtendedJob.sourceSessionKey)
      ? existingExtendedJob.sourceSessionKey!.trim()
      : null;
  const canSelectOrigin = Boolean(
    validCurrentSessionKey || (editing && existingExtendedJob?.resume === "origin-session"),
  );
  const [resume, setResume] = useState<"isolated" | "origin-session">(() => {
    const desired = seed?.resume ?? existingExtendedJob?.resume ?? "isolated";
    return desired === "origin-session" && canSelectOrigin ? "origin-session" : "isolated";
  });
  const [model, setModel] = useState<string>(() =>
    resume === "origin-session" ? "" : (seed?.model ?? existingExtendedJob?.model ?? ""),
  );
  const [effort, setEffort] = useState<string>(() =>
    resume === "origin-session" ? "" : (seed?.effort ?? existingExtendedJob?.effort ?? ""),
  );
  const handleResumeChange = useCallback((next: "isolated" | "origin-session") => {
    setResume(next);
    if (next === "origin-session") {
      setModel("");
      setEffort("");
    }
  }, []);
  const [projectMode, setProjectMode] = useState<"follow_session" | "fixed">(
    job?.projectMode === "fixed" ? "fixed" : "follow_session",
  );
  const { scope, workProjects } = useProjectScope();
  const availableProjects = useMemo(
    () => (projects ?? workProjects).filter((p) => !p.archivedAt),
    [projects, workProjects],
  );
  const [fixedProjectId, setFixedProjectId] = useState<string>(() => {
    const candidates = [
      job?.boardProjectId,
      defaultBoardProjectId,
      scope.workProject?.id,
      availableProjects[0]?.id,
    ];
    for (const id of candidates) {
      if (typeof id === "string" && id.trim()) return id;
    }
    return "";
  });

  useEffect(() => {
    if (fixedProjectId && availableProjects.some((p) => p.id === fixedProjectId)) return;
    if (job?.boardProjectId && fixedProjectId === job.boardProjectId) return;
    const nextId =
      (defaultBoardProjectId && availableProjects.some((p) => p.id === defaultBoardProjectId)
        ? defaultBoardProjectId
        : null) ??
      (scope.workProject?.id && availableProjects.some((p) => p.id === scope.workProject?.id)
        ? scope.workProject.id
        : null) ??
      availableProjects[0]?.id ??
      "";
    if (nextId !== fixedProjectId) setFixedProjectId(nextId);
  }, [availableProjects, defaultBoardProjectId, fixedProjectId, job?.boardProjectId, scope.workProject?.id]);

  const fixedProjectOptions = useMemo(() => {
    const opts = availableProjects.map((p) => {
      const base = p.name || p.key || p.id;
      const duplicated =
        Boolean(p.name) &&
        availableProjects.some((other) => other.id !== p.id && other.name === p.name);
      return {
        value: p.id,
        label: duplicated && p.key ? `${base} (${p.key})` : base,
      };
    });
    if (fixedProjectId && !opts.some((o) => o.value === fixedProjectId)) {
      opts.push({ value: fixedProjectId, label: `${fixedProjectId}（已归档或不存在）` });
    }
    return opts;
  }, [availableProjects, fixedProjectId]);

  const hasFixableProject = availableProjects.length > 0 || Boolean(fixedProjectId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 还没填 ≠ 填错：这两种状态以前共用同一个灰色文本槽，切到「某时一次」还没输入
  // 就先弹「请选择日期时间」，把引导写成了报错。
  const incomplete = (mode === "once" && !at.trim()) || (mode === "advanced" && !cron.trim());

  // 实时把当前表单解析成 { 人类可读, cron, 是否一次性 }；非法时给出原因。
  const preview = useMemo(() => {
    try {
      const built = buildSchedule(mode, {
        time,
        weekday,
        monthday,
        everyHours,
        minute: hourlyMinute,
        minutes,
        at,
        cron,
        oneshot: advOneshot,
      });
      const human = cronHuman(built.schedule);
      return {
        ok: true as const,
        schedule: built.schedule,
        human,
        oneshot: built.oneshot,
        // cronHuman 解析不了就原样回退 —— 这时预览与用户刚敲的一字不差，看起来像「已确认」，
        // 实际是解析失败，必须换成 warning 语气点破。
        unparsed: human.trim() === built.schedule.trim(),
      };
    } catch (e) {
      return { ok: false as const, msg: (e as Error).message };
    }
  }, [mode, time, weekday, monthday, everyHours, hourlyMinute, minutes, at, cron, advOneshot]);

  const usesBeijingClock =
    mode === "daily" || mode === "weekdays" || mode === "weekly" || mode === "monthly";
  const localTimePreview = useMemo(
    () => (usesBeijingClock ? formatShanghaiTimeInLocal(time) : null),
    [time, usesBeijingClock],
  );

  /** 排程非法时错误贴在**出错的那个控件**下（Field.error 自动接 aria-invalid/describedby）。 */
  const scheduleError = !incomplete && !preview.ok ? preview.msg : undefined;
  const resolvedBoardProjectId = projectMode === "fixed" ? fixedProjectId || null : null;
  const canSubmit =
    prompt.trim().length > 0 && preview.ok && (projectMode !== "fixed" || Boolean(resolvedBoardProjectId));

  const submitForm = async () => {
    if (busy) return;
    const text = prompt.trim();
    if (!text) return setError("请填写内容 / 指令");
    if (!preview.ok) return setError(preview.msg);
    if (projectMode === "fixed" && !resolvedBoardProjectId) {
      return setError("请选择一个未归档的工作项目");
    }
    const effectiveOriginKey = validCurrentSessionKey ?? existingOriginKey;
    if (resume === "origin-session" && !effectiveOriginKey && !editing) {
      return setError("续跑当前对话需要处于活跃的网页对话中");
    }
    setBusy(true);
    setError(null);
    try {
      const trimmedModel = resume === "origin-session" ? "" : model.trim();
      const trimmedEffort = resume === "origin-session" ? "" : effort.trim();
      if (editing && job) {
        const nextLabel = label.trim();
        const patch: Record<string, unknown> = {
          schedule: preview.schedule,
          prompt: text,
          label: nextLabel,
          deliver,
          oneshot: preview.oneshot,
          projectMode,
          boardProjectId: resolvedBoardProjectId,
        };
        if (resume === "origin-session") {
          patch.resume = "origin-session";
          if (effectiveOriginKey) {
            patch.sourceSessionKey = effectiveOriginKey;
            patch.originSessionKey = effectiveOriginKey;
          }
          if (existingExtendedJob?.model) patch.model = "";
          if (existingExtendedJob?.effort) patch.effort = "";
        } else {
          if (existingExtendedJob?.resume === "origin-session") patch.resume = "isolated";
          if (trimmedModel !== (existingExtendedJob?.model ?? "")) patch.model = trimmedModel;
          if (trimmedEffort !== (existingExtendedJob?.effort ?? "")) patch.effort = trimmedEffort;
        }
        const reEnable =
          job.enabled === false && !!job.oneshot && (!preview.oneshot || !!job.lastRunAt);
        if (reEnable) patch.enabled = true;
        await api.updateCron(auth, job.id, patch);
        onSaved({
          ...job,
          schedule: preview.schedule,
          prompt: text,
          label: nextLabel,
          deliver,
          oneshot: preview.oneshot,
          projectMode,
          boardProjectId: resolvedBoardProjectId,
          resume: resume === "origin-session" ? "origin-session" : undefined,
          enabled: reEnable ? true : job.enabled,
          nextRunAt: undefined,
        });
      } else {
        const res = await api.createCron(auth, {
          schedule: preview.schedule,
          prompt: text,
          label: label.trim() || undefined,
          deliver,
          oneshot: preview.oneshot,
          projectMode,
          boardProjectId: resolvedBoardProjectId,
          ...(resume === "origin-session" && effectiveOriginKey
            ? {
                resume: "origin-session",
                sourceSessionKey: effectiveOriginKey,
                originSessionKey: effectiveOriginKey,
              }
            : {
                ...(trimmedModel ? { model: trimmedModel } : {}),
                ...(trimmedEffort ? { effort: trimmedEffort } : {}),
              }),
        });
        onSaved(res.job ?? null);
      }
    } catch (e) {
      setError(apiErrorMessage(e, editing ? "保存失败" : "创建失败"));
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void submitForm();
  };

  if (submitRef) {
    submitRef.current = () => {
      void submitForm();
    };
  }

  useEffect(() => {
    onSubmitStateChange?.({ busy, canSubmit });
  }, [busy, canSubmit, onSubmitStateChange]);

  const deliverHint = deliverCopy(deliver).hint;
  const deliverOptions = deliverSelect.some((o) => o.value === deliver)
    ? deliverSelect
    : [...deliverSelect, { value: deliver, label: deliverCopy(deliver).label }];

  return {
    editing, scheduleModeGroupName, unrestorable, mode, setMode, advancedOpen, setAdvancedOpen, time,
    setTime, weekday, setWeekday, monthday, setMonthday, everyHours, setEveryHours, hourlyMinute,
    setHourlyMinute, minutes, setMinutes, at, setAt, cron, setCron, advOneshot, setAdvOneshot, label,
    setLabel, prompt, setPrompt, deliver, setDeliver, canSelectOrigin, resume, model, setModel, effort,
    setEffort, handleResumeChange, projectMode, setProjectMode, fixedProjectId, setFixedProjectId,
    fixedProjectOptions, hasFixableProject, busy, error, setError, incomplete, preview,
    localTimePreview, scheduleError, canSubmit, submit, deliverHint, deliverOptions,
  };
}
