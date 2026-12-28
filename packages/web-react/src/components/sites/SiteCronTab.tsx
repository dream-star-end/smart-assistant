import { Clock, Pencil, Play, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import {
  type Dispatch,
  type FormEvent,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { apiErrorMessage } from "../../lib/api";
import {
  type SiteCronJobItem,
  type SiteCronRunResult,
  type SiteItem,
  sitesApi,
} from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { userFacingError } from "../../lib/userErrorView";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Field,
  IconButton,
  Input,
  Skeleton,
  StatusPill,
  Switch,
  useConfirm,
  useToast,
} from "../ui";
import { type SitePromptTarget, buildSiteAgentPrompt } from "./siteAgentPrompts";

function fallbackPromptTarget(slug: string, site?: SiteItem): SitePromptTarget {
  return (
    site ?? {
      title: slug,
      slug,
      url: "",
      customDomain: null,
      customDomainStatus: "none",
      sourceDir: null,
    }
  );
}

const CRON_PRESET_EXPRS = [
  "*/15 * * * *",
  "0 * * * *",
  "0 3 * * *",
  "0 9 * * 1",
] as const;

const WEEKDAY_LABELS: Record<string, string> = {
  "0": "周日",
  "1": "周一",
  "2": "周二",
  "3": "周三",
  "4": "周四",
  "5": "周五",
  "6": "周六",
  "7": "周日",
};

function formatUtcAndLocalTime(
  hour: number,
  minute: number,
  offsetMinutes: number,
): { utcHhmm: string; localHhmm: string; dayShift: number } {
  const utcHhmm = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const rawLocalMin = hour * 60 + minute + offsetMinutes;
  const dayShift = Math.floor(rawLocalMin / 1440);
  const localMinMod = ((rawLocalMin % 1440) + 1440) % 1440;
  const localH = Math.floor(localMinMod / 60);
  const localM = localMinMod % 60;
  const localHhmm = `${String(localH).padStart(2, "0")}:${String(localM).padStart(2, "0")}`;
  return { utcHhmm, localHhmm, dayShift };
}

export function humanizeCronExpr(
  expr: string,
  offsetMinutes = -new Date().getTimezoneOffset(),
): string {
  const trimmed = expr.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hour, dom, mon, dow] = parts;

  if (trimmed === "* * * * *") return "每分钟";

  const everyMin = /^\*\/(\d+)$/.exec(min);
  if (everyMin && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    const n = Number.parseInt(everyMin[1], 10);
    if (n === 1) return "每分钟";
    if (n > 1 && n < 60) return `每 ${n} 分钟`;
  }

  if (min === "0" && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return "每小时整点";
  }

  const everyHour = /^\*\/(\d+)$/.exec(hour);
  if (min === "0" && everyHour && dom === "*" && mon === "*" && dow === "*") {
    const n = Number.parseInt(everyHour[1], 10);
    if (n === 1) return "每小时整点";
    if (n > 1 && n < 24) return `每 ${n} 小时`;
  }

  if (/^\d{1,2}$/.test(min) && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    const m = Number.parseInt(min, 10);
    if (m >= 0 && m <= 59) return `每小时第 ${m} 分`;
  }

  if (/^\d{1,2}$/.test(min) && /^\d{1,2}$/.test(hour) && mon === "*") {
    const m = Number.parseInt(min, 10);
    const h = Number.parseInt(hour, 10);
    if (m >= 0 && m <= 59 && h >= 0 && h <= 23) {
      const { utcHhmm, localHhmm, dayShift } = formatUtcAndLocalTime(h, m, offsetMinutes);
      if (dom === "*" && dow === "*") {
        return `每天 UTC ${utcHhmm}（本地 ${localHhmm}）`;
      }
      if (dom === "*" && WEEKDAY_LABELS[dow]) {
        const localDow = ((Number.parseInt(dow, 10) % 7) + dayShift + 7) % 7;
        const localDayPrefix = dayShift !== 0 ? `${WEEKDAY_LABELS[String(localDow)]} ` : "";
        return `每${WEEKDAY_LABELS[dow]} UTC ${utcHhmm}（本地 ${localDayPrefix}${localHhmm}）`;
      }
      if (/^\d{1,2}$/.test(dom) && dow === "*") {
        const d = Number.parseInt(dom, 10);
        if (d >= 1 && d <= 31) {
          const localDayPrefix = dayShift > 0 ? "次日 " : dayShift < 0 ? "前一日 " : "";
          return `每月 ${d} 日 UTC ${utcHhmm}（本地 ${localDayPrefix}${localHhmm}）`;
        }
      }
    }
  }

  return expr;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "尚未执行";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function isStatusSuccess(status: number | string | null): boolean {
  if (status === null || status === undefined) return false;
  if (typeof status === "number") return status >= 200 && status < 400;
  const norm = status.trim().toLowerCase();
  return norm === "ok" || norm === "success" || norm === "200" || norm === "204";
}

type CronJobUpsertDraft = {
  id?: string;
  name: string;
  cronExpr: string;
  path: string;
  enabled: boolean;
};

type SiteCronDraftFieldsProps = {
  nameDraft: string;
  cronDraft: string;
  pathDraft: string;
  onNameChange: (v: string) => void;
  onCronChange: (v: string) => void;
  onPathChange: (v: string) => void;
};

function SiteCronDraftFields({
  nameDraft,
  cronDraft,
  pathDraft,
  onNameChange,
  onCronChange,
  onPathChange,
}: SiteCronDraftFieldsProps) {
  const friendlySchedule = humanizeCronExpr(cronDraft);
  const cronHint =
    cronDraft.trim() && friendlySchedule !== cronDraft.trim()
      ? friendlySchedule.includes("UTC")
        ? `将按「${friendlySchedule}」自动执行`
        : `将按「${friendlySchedule}」自动执行（Cron 按 UTC 调度）`
      : "支持标准 5 段 Cron 表达式（按 UTC 调度），也可直接点选上方常用频率";

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <Field label="任务名称" hint="起个容易识别的名字，方便日后管理">
        <Input
          aria-label="任务名称"
          value={nameDraft}
          placeholder="例如：刷新热榜数据"
          onChange={(e) => onNameChange(e.target.value)}
        />
      </Field>
      <Field label="执行频率（Cron 表达式 · 按 UTC 调度）" hint={cronHint}>
        <Input
          aria-label="Cron 表达式"
          value={cronDraft}
          placeholder="0 * * * *"
          className="font-mono"
          onChange={(e) => onCronChange(e.target.value)}
        />
      </Field>
      <Field label="触发路径" hint="到期后自动调用的网站接口路径">
        <Input
          aria-label="触发路径"
          value={pathDraft}
          placeholder="/api/refresh"
          className="font-mono"
          onChange={(e) => onPathChange(e.target.value)}
        />
      </Field>
    </div>
  );
}

type SiteCronCreateFormProps = {
  initialJob?: SiteCronJobItem | null;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (draft: CronJobUpsertDraft) => Promise<void>;
};

function SiteCronCreateForm({
  initialJob = null,
  submitting,
  onCancel,
  onSubmit,
}: SiteCronCreateFormProps) {
  const isEditing = Boolean(initialJob);
  const [nameDraft, setNameDraft] = useState(initialJob?.name ?? "");
  const [cronDraft, setCronDraft] = useState(initialJob?.cronExpr ?? "0 * * * *");
  const [pathDraft, setPathDraft] = useState(initialJob?.path ?? "/api/__cron/refresh");
  const [enabledDraft, setEnabledDraft] = useState(initialJob?.enabled ?? true);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmedName = nameDraft.trim();
    const trimmedCron = cronDraft.trim();
    const rawPath = pathDraft.trim();
    if (!trimmedName || !trimmedCron || !rawPath) return;
    const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    void onSubmit({
      ...(initialJob ? { id: initialJob.id } : {}),
      name: trimmedName,
      cronExpr: trimmedCron,
      path: normalizedPath,
      enabled: enabledDraft,
    });
  };

  const canSave = !submitting && Boolean(nameDraft.trim() && cronDraft.trim() && pathDraft.trim());

  return (
    <form
      onSubmit={handleSubmit}
      className="oc-surface-card space-y-4 rounded-2xl p-5"
      aria-label={isEditing ? "编辑站点定时任务" : "新建站点定时任务"}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-section font-semibold text-fg">
          {isEditing ? "编辑定时任务" : "新建定时任务"}
        </h4>
        <div className="flex flex-wrap items-center gap-1.5">
          {CRON_PRESET_EXPRS.map((expr) => {
            const active = cronDraft.trim() === expr;
            const label = humanizeCronExpr(expr);
            return (
              <button
                key={expr}
                type="button"
                aria-pressed={active}
                onClick={() => setCronDraft(expr)}
                className={cn(
                  "oc-btn-tactile rounded-full border px-2.5 py-1 text-caption transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-accent bg-accent-soft font-medium text-accent"
                    : "border-border bg-bg text-muted hover:border-border-strong hover:text-fg",
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <SiteCronDraftFields
        nameDraft={nameDraft}
        cronDraft={cronDraft}
        pathDraft={pathDraft}
        onNameChange={setNameDraft}
        onCronChange={setCronDraft}
        onPathChange={setPathDraft}
      />

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
        <div className="inline-flex items-center gap-2 text-body text-fg">
          <Switch
            checked={enabledDraft}
            aria-label={isEditing ? "启用该定时任务" : "创建后立即启用"}
            onCheckedChange={setEnabledDraft}
          />
          <span>{isEditing ? "启用该定时任务" : "创建后立即启用"}</span>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            取消
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            className="rounded-full"
            disabled={!canSave}
          >
            {submitting ? "保存中…" : isEditing ? "保存修改" : "保存任务"}
          </Button>
        </div>
      </div>
    </form>
  );
}

type LatestRunState = { jobName: string; result: SiteCronRunResult };

function SiteCronLatestRunCard({
  latestRun,
  onDismiss,
}: {
  latestRun: LatestRunState;
  onDismiss: () => void;
}) {
  const ok = latestRun.result.status >= 200 && latestRun.result.status < 400;
  return (
    <section
      className="oc-surface-card overflow-hidden rounded-2xl"
      aria-label="最近试跑结果"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-bg/50 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-body font-medium text-fg">试跑结果：{latestRun.jobName}</span>
          <Badge tone={ok ? "success" : "danger"} size="sm">
            {ok ? "正常" : `异常 (${latestRun.result.status})`}
          </Badge>
          <Badge tone="neutral" size="sm" className="font-mono">
            {latestRun.result.durationMs} ms
          </Badge>
        </div>
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          收起
        </Button>
      </div>
      <pre className="max-h-40 overflow-auto bg-surface p-4 font-mono text-caption text-fg">
        {latestRun.result.bodyPreview || "（返回内容为空）"}
      </pre>
    </section>
  );
}

type SiteCronJobRowProps = {
  job: SiteCronJobItem;
  busy: boolean;
  readOnly: boolean;
  onToggleEnabled: (job: SiteCronJobItem, next: boolean) => void;
  onEditJob: (job: SiteCronJobItem) => void;
  onRunNow: (job: SiteCronJobItem) => void;
  onDeleteJob: (job: SiteCronJobItem) => void;
  onFixWithAi?: (job: SiteCronJobItem) => void;
};

function SiteCronJobRow({
  job,
  busy,
  readOnly,
  onToggleEnabled,
  onEditJob,
  onRunNow,
  onDeleteJob,
  onFixWithAi,
}: SiteCronJobRowProps) {
  const okStatus = isStatusSuccess(job.lastStatus);
  const hasLastStatus = job.lastStatus !== null && job.lastStatus !== undefined;
  const hasDuration = job.lastDurationMs !== null && job.lastDurationMs !== undefined;
  const hasError = Boolean(job.lastError) || (hasLastStatus && !okStatus);
  const friendlyExpr = humanizeCronExpr(job.cronExpr);
  const badgeExpr = friendlyExpr === job.cronExpr ? `${job.cronExpr} (UTC)` : friendlyExpr;

  return (
    <div className="oc-surface-card flex flex-col gap-3 rounded-2xl p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-section font-semibold text-fg">{job.name}</p>
          <Badge tone="accent" size="sm" title={`Cron 表达式（UTC）：${job.cronExpr}`}>
            {badgeExpr}
          </Badge>
          <StatusPill
            variant="pill"
            tone={job.enabled ? "done" : "idle"}
            label={job.enabled ? "运行中" : "已暂停"}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2 text-caption text-muted">
          <span className="oc-surface-recessed rounded-md px-2 py-0.5 font-mono text-fg">
            {job.path}
          </span>
          <span>· 上次执行：{formatDateTime(job.lastRunAt)}</span>
          {hasLastStatus && (
            <Badge tone={okStatus ? "success" : "danger"} size="sm">
              {okStatus ? "正常" : "异常"}
            </Badge>
          )}
          {hasDuration && (
            <span className="font-mono tabular-nums text-faint">{job.lastDurationMs} ms</span>
          )}
        </div>
        {job.lastError && (
          <p className="text-caption text-danger">{userFacingError(job.lastError, "上次执行异常，请检查运行日志。")}</p>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2.5">
        {hasError && onFixWithAi && !readOnly && (
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full"
            disabled={busy}
            onClick={() => onFixWithAi(job)}
          >
            <Sparkles size={13} aria-hidden="true" />
            让 AI 排查
          </Button>
        )}
        <Switch
          checked={job.enabled}
          disabled={readOnly || busy}
          aria-label={`启用定时任务 ${job.name}`}
          onCheckedChange={(checked) => onToggleEnabled(job, checked)}
        />
        <Button
          variant="secondary"
          size="sm"
          className="rounded-full"
          disabled={readOnly || busy}
          onClick={() => onRunNow(job)}
        >
          <Play size={13} aria-hidden="true" />
          立即试跑
        </Button>
        {!readOnly && (
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full"
            disabled={busy}
            aria-label={`编辑定时任务 ${job.name}`}
            onClick={() => onEditJob(job)}
          >
            <Pencil size={13} aria-hidden="true" />
            编辑
          </Button>
        )}
        {!readOnly && (
          <IconButton
            variant="ghost"
            size="sm"
            disabled={busy}
            aria-label={`删除定时任务 ${job.name}`}
            onClick={() => onDeleteJob(job)}
          >
            <Trash2 size={15} className="text-muted" aria-hidden="true" />
          </IconButton>
        )}
      </div>
    </div>
  );
}

type SiteCronJobListProps = {
  loading: boolean;
  jobs: SiteCronJobItem[];
  busyJobId: string | null;
  readOnly: boolean;
  onAskAiCreate?: () => void;
  onStartCreate: () => void;
  onToggleEnabled: (job: SiteCronJobItem, next: boolean) => void;
  onEditJob: (job: SiteCronJobItem) => void;
  onRunNow: (job: SiteCronJobItem) => void;
  onDeleteJob: (job: SiteCronJobItem) => void;
  onFixWithAi?: (job: SiteCronJobItem) => void;
};

function SiteCronJobList({
  loading,
  jobs,
  busyJobId,
  readOnly,
  onAskAiCreate,
  onStartCreate,
  onToggleEnabled,
  onEditJob,
  onRunNow,
  onDeleteJob,
  onFixWithAi,
}: SiteCronJobListProps) {
  if (loading && jobs.length === 0) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-24 w-full rounded-2xl" />
        <Skeleton className="h-24 w-full rounded-2xl" />
      </div>
    );
  }
  if (jobs.length === 0) {
    return (
      <div className="oc-surface-card rounded-2xl py-10">
        <EmptyState
          icon={Clock}
          title="暂未配置定时任务"
          hint={
            onAskAiCreate
              ? "直接告诉 AI 想定时做什么，AI 会自动写好服务端逻辑并开启调度，无需手填 Cron 表达式。"
              : "按固定频率自动刷新网站数据、清理过期内容或生成汇总，无需手动操作。"
          }
          action={
            !readOnly ? (
              onAskAiCreate ? (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    className="rounded-full"
                    onClick={onAskAiCreate}
                  >
                    <Sparkles size={14} aria-hidden="true" />
                    让 AI 帮我配置定时任务
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="rounded-full"
                    onClick={onStartCreate}
                  >
                    <Plus size={14} aria-hidden="true" />
                    手动新增
                  </Button>
                </div>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  className="rounded-full"
                  onClick={onStartCreate}
                >
                  <Plus size={14} aria-hidden="true" />
                  创建第一个定时任务
                </Button>
              )
            ) : undefined
          }
        />
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {jobs.map((job) => (
        <SiteCronJobRow
          key={job.id}
          job={job}
          busy={busyJobId === job.id}
          readOnly={readOnly}
          onToggleEnabled={onToggleEnabled}
          onEditJob={onEditJob}
          onRunNow={onRunNow}
          onDeleteJob={onDeleteJob}
          onFixWithAi={onFixWithAi}
        />
      ))}
    </div>
  );
}

type CronActionCtx = {
  auth: AuthSession;
  slug: string;
  readOnly: boolean;
  slugRef: MutableRefObject<string>;
  setJobs: Dispatch<SetStateAction<SiteCronJobItem[]>>;
  onSaved: () => void;
};

function useSiteCronSave({
  auth,
  slug,
  readOnly,
  slugRef,
  setJobs,
  onSaved,
}: CronActionCtx) {
  const toast = useToast();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    slugRef.current = slug;
    setSubmitting(false);
  }, [slug, slugRef]);

  const saveJob = async (draft: CronJobUpsertDraft) => {
    if (readOnly || submitting) return;
    const reqSlug = slug;
    setSubmitting(true);
    try {
      const res = await sitesApi.upsertSiteCronJob(auth, reqSlug, draft);
      if (slugRef.current !== reqSlug) return;
      setJobs((prev) =>
        res.jobs ??
        (draft.id ? prev.map((j) => (j.id === res.job.id ? res.job : j)) : [...prev, res.job]),
      );
      onSaved();
      toast(
        draft.id ? `已更新定时任务「${res.job.name}」` : `已保存定时任务「${res.job.name}」`,
        "success",
      );
    } catch (err) {
      if (slugRef.current === reqSlug) {
        toast(apiErrorMessage(err, draft.id ? "更新定时任务失败" : "创建定时任务失败", "toast"), "error");
      }
    } finally {
      if (slugRef.current === reqSlug) setSubmitting(false);
    }
  };

  return { submitting, saveJob };
}

function useSiteCronRowActions({
  auth,
  slug,
  readOnly,
  slugRef,
  setJobs,
}: Omit<CronActionCtx, "onSaved">) {
  const toast = useToast();
  const [confirmDialog, confirmDialogEl] = useConfirm();
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [latestRun, setLatestRun] = useState<LatestRunState | null>(null);

  useEffect(() => {
    slugRef.current = slug;
    setBusyJobId(null);
    setLatestRun(null);
  }, [slug, slugRef]);

  const withBusyJob = async (jobId: string, fn: (reqSlug: string) => Promise<void>) => {
    if (readOnly || busyJobId) return;
    const reqSlug = slug;
    setBusyJobId(jobId);
    try {
      await fn(reqSlug);
    } finally {
      if (slugRef.current === reqSlug) setBusyJobId(null);
    }
  };

  const toggleEnabled = (job: SiteCronJobItem, nextEnabled: boolean) => {
    void withBusyJob(job.id, async (reqSlug) => {
      try {
        const res = await sitesApi.upsertSiteCronJob(auth, reqSlug, {
          id: job.id,
          name: job.name,
          cronExpr: job.cronExpr,
          path: job.path,
          enabled: nextEnabled,
        });
        if (slugRef.current !== reqSlug) return;
        setJobs((prev) => res.jobs ?? prev.map((j) => (j.id === job.id ? res.job : j)));
        toast(nextEnabled ? `已启用「${job.name}」` : `已暂停「${job.name}」`, "success");
      } catch (err) {
        if (slugRef.current === reqSlug) toast(apiErrorMessage(err, "更新定时任务状态失败", "toast"), "error");
      }
    });
  };

  const runNow = (job: SiteCronJobItem) => {
    void withBusyJob(job.id, async (reqSlug) => {
      try {
        const res = await sitesApi.runSiteCronJob(auth, reqSlug, job.id);
        if (slugRef.current !== reqSlug) return;
        setJobs((prev) => prev.map((j) => (j.id === job.id ? res.job : j)));
        setLatestRun({ jobName: job.name, result: res.run });
        const ok = res.run.status >= 200 && res.run.status < 400;
        toast(
          ok
            ? `「${job.name}」试跑正常（耗时 ${res.run.durationMs}ms）`
            : `「${job.name}」执行异常，请查看试跑结果`,
          ok ? "success" : "error",
        );
      } catch (err) {
        if (slugRef.current === reqSlug) toast(apiErrorMessage(err, `试跑「${job.name}」失败`, "toast"), "error");
      }
    });
  };

  const deleteJob = (job: SiteCronJobItem) => {
    if (readOnly || busyJobId) return;
    const reqSlug = slug;
    const friendlySchedule = humanizeCronExpr(job.cronExpr);
    void confirmDialog({
      title: `删除定时任务「${job.name}」？`,
      body: `删除后将不再按「${friendlySchedule}」自动执行 ${job.path}。`,
      confirmText: "确认删除",
      danger: true,
    }).then((ok) => {
      if (ok !== true || slugRef.current !== reqSlug) return;
      void withBusyJob(job.id, async (s) => {
        try {
          const res = await sitesApi.deleteSiteCronJob(auth, s, job.id);
          if (slugRef.current !== s) return;
          setJobs((prev) => res.jobs ?? prev.filter((j) => j.id !== job.id));
          toast(`已删除定时任务「${job.name}」`, "info");
        } catch (err) {
          if (slugRef.current === s) toast(apiErrorMessage(err, "删除定时任务失败", "toast"), "error");
        }
      });
    });
  };

  return { busyJobId, latestRun, setLatestRun, toggleEnabled, runNow, deleteJob, confirmDialogEl };
}

function useSiteCronLoader(auth: AuthSession, slug: string, enabled: boolean) {
  const [jobs, setJobs] = useState<SiteCronJobItem[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [err, setErr] = useState<string | null>(null);
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const reqIdRef = useRef(0);

  useEffect(() => {
    slugRef.current = slug;
    setJobs([]);
    setErr(null);
  }, [slug]);

  const loadJobs = useCallback(async () => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    const reqSlug = slug;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setErr(null);
    try {
      const res = await sitesApi.listSiteCronJobs(auth, reqSlug);
      if (slugRef.current !== reqSlug || reqIdRef.current !== reqId) return;
      setJobs(res.jobs ?? []);
    } catch (e) {
      if (slugRef.current !== reqSlug || reqIdRef.current !== reqId) return;
      setErr(apiErrorMessage(e, "加载站点定时任务失败"));
    } finally {
      if (slugRef.current === reqSlug && reqIdRef.current === reqId) setLoading(false);
    }
  }, [auth, enabled, slug]);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    void loadJobs();
  }, [enabled, loadJobs]);

  return { jobs, setJobs, loading, err, loadJobs, slugRef };
}

function SiteCronHeader({
  readOnly,
  loading,
  onAskAiCreate,
  onToggleCreate,
  onRefresh,
}: {
  readOnly: boolean;
  loading: boolean;
  onAskAiCreate?: () => void;
  onToggleCreate: () => void;
  onRefresh: () => void;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 className="text-section font-semibold text-fg">定时任务</h3>
        <p className="text-caption text-muted">
          按设定时间自动刷新网站内容或执行维护任务（定时表达式按 UTC 调度，已自动换算本地时间）
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!readOnly && onAskAiCreate && (
          <Button variant="primary" size="sm" className="rounded-full" onClick={onAskAiCreate}>
            <Sparkles size={14} aria-hidden="true" />
            让 AI 帮我配置定时任务
          </Button>
        )}
        {!readOnly && (
          <Button
            variant={onAskAiCreate ? "secondary" : "primary"}
            size="sm"
            className="rounded-full"
            onClick={onToggleCreate}
          >
            <Plus size={14} aria-hidden="true" />
            {onAskAiCreate ? "手动新增定时任务" : "新增定时任务"}
          </Button>
        )}
        <Button
          variant="secondary"
          size="sm"
          className="rounded-full"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCw size={14} className={cn(loading && "animate-spin")} aria-hidden="true" />
          {loading ? "正在刷新…" : "刷新"}
        </Button>
      </div>
    </div>
  );
}

export type SiteCronTabProps = {
  auth: AuthSession;
  slug: string;
  site?: SiteItem;
  readOnly?: boolean;
  onAskAgent?: (prompt: string) => void;
  onEditSite?: (site: SiteItem) => void;
};

export function SiteCronTab({
  auth,
  slug,
  site,
  readOnly = false,
  onAskAgent,
  onEditSite,
}: SiteCronTabProps) {
  const isStaticSite = site !== undefined && site.hasServerApi === false;
  const [creating, setCreating] = useState(false);
  const [editingJob, setEditingJob] = useState<SiteCronJobItem | null>(null);
  const loader = useSiteCronLoader(auth, slug, !isStaticSite);

  useEffect(() => {
    if (!slug) return;
    setCreating(false);
    setEditingJob(null);
  }, [slug]);

  const saver = useSiteCronSave({
    auth,
    slug,
    readOnly,
    slugRef: loader.slugRef,
    setJobs: loader.setJobs,
    onSaved: () => {
      setCreating(false);
      setEditingJob(null);
    },
  });
  const actions = useSiteCronRowActions({
    auth,
    slug,
    readOnly,
    slugRef: loader.slugRef,
    setJobs: loader.setJobs,
  });

  const handleUpgradeToInteractive =
    !readOnly && (onAskAgent || (site && onEditSite))
      ? () => {
          if (onAskAgent) {
            onAskAgent(buildSiteAgentPrompt(fallbackPromptTarget(slug, site), "upgrade_interactive"));
          } else if (site && onEditSite) {
            onEditSite(site);
          }
        }
      : undefined;

  if (isStaticSite) {
    return (
      <div className="space-y-4" data-testid="site-cron-static-guide">
        <div>
          <h3 className="text-section font-semibold text-fg">定时任务</h3>
          <p className="text-caption text-muted">
            自动刷新数据、清理过期记录或定时同步内容需要网站启用服务端接口
          </p>
        </div>
        <div className="oc-surface-card rounded-2xl py-10">
          <EmptyState
            icon={Clock}
            title="当前为静态展示站，暂未启用服务端接口"
            hint="静态展示站由边缘节点直接托管页面，暂不支持配置后端定时调度任务。如需定时刷新榜单、同步内容或处理表单数据，可以让 AI 帮你一键升级为互动应用。"
            action={
              handleUpgradeToInteractive ? (
                <Button
                  variant="primary"
                  size="sm"
                  className="rounded-full"
                  onClick={handleUpgradeToInteractive}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  让 AI 帮你升级为互动应用
                </Button>
              ) : undefined
            }
          />
        </div>
      </div>
    );
  }

  const handleAskAiCreate = onAskAgent
    ? () => {
        onAskAgent(buildSiteAgentPrompt(fallbackPromptTarget(slug, site), "add_cron"));
      }
    : undefined;

  const handleFixWithAi = onAskAgent
    ? (job: SiteCronJobItem) => {
        const errDetail = [
          `定时任务「${job.name}」（${humanizeCronExpr(job.cronExpr)}）最近执行异常`,
          typeof job.lastStatus === "number"
            ? `状态码：${job.lastStatus}`
            : null,
          job.lastError ? `错误信息：${userFacingError(job.lastError, "请检查该任务的运行日志")}` : null,
        ]
          .filter(Boolean)
          .join("；");
        onAskAgent(
          buildSiteAgentPrompt(fallbackPromptTarget(slug, site), "fix_errors", {
            errorSummary: errDetail,
          }),
        );
      }
    : undefined;

  const formOpen = !readOnly && (creating || editingJob !== null);

  return (
    <div className="space-y-4">
      <SiteCronHeader
        readOnly={readOnly}
        loading={loader.loading}
        onAskAiCreate={handleAskAiCreate}
        onToggleCreate={() => {
          setEditingJob(null);
          setCreating((v) => !v);
        }}
        onRefresh={() => void loader.loadJobs()}
      />

      {loader.err && <Alert tone="danger">{loader.err}</Alert>}

      {formOpen && (
        <SiteCronCreateForm
          key={editingJob ? `edit-${editingJob.id}` : `create-${slug}`}
          initialJob={editingJob}
          submitting={saver.submitting}
          onCancel={() => {
            setCreating(false);
            setEditingJob(null);
          }}
          onSubmit={saver.saveJob}
        />
      )}

      {actions.latestRun && (
        <SiteCronLatestRunCard
          latestRun={actions.latestRun}
          onDismiss={() => actions.setLatestRun(null)}
        />
      )}

      <SiteCronJobList
        loading={loader.loading}
        jobs={loader.jobs}
        busyJobId={actions.busyJobId}
        readOnly={readOnly}
        onAskAiCreate={handleAskAiCreate}
        onStartCreate={() => {
          setEditingJob(null);
          setCreating(true);
        }}
        onToggleEnabled={actions.toggleEnabled}
        onEditJob={(job) => {
          setCreating(false);
          setEditingJob(job);
        }}
        onRunNow={actions.runNow}
        onDeleteJob={actions.deleteJob}
        onFixWithAi={handleFixWithAi}
      />

      {actions.confirmDialogEl}
    </div>
  );
}
