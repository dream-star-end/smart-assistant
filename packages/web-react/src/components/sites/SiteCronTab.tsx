import { Clock, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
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
  sitesApi,
} from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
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

const CRON_PRESETS = [
  { label: "每 15 分钟", expr: "*/15 * * * *" },
  { label: "每小时整点", expr: "0 * * * *" },
  { label: "每天 03:00", expr: "0 3 * * *" },
  { label: "每周一 09:00", expr: "0 9 * * 1" },
] as const;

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

type NewCronJobDraft = {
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
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <Field label="任务名称">
        <Input
          aria-label="任务名称"
          value={nameDraft}
          placeholder="例如：刷新热榜数据"
          onChange={(e) => onNameChange(e.target.value)}
        />
      </Field>
      <Field label="Cron 表达式（5 段标准格式）">
        <Input
          aria-label="Cron 表达式"
          value={cronDraft}
          placeholder="0 * * * *"
          className="font-mono"
          onChange={(e) => onCronChange(e.target.value)}
        />
      </Field>
      <Field label="触发服务端路径">
        <Input
          aria-label="触发路径"
          value={pathDraft}
          placeholder="/api/__cron/refresh"
          className="font-mono"
          onChange={(e) => onPathChange(e.target.value)}
        />
      </Field>
    </div>
  );
}

type SiteCronCreateFormProps = {
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (draft: NewCronJobDraft) => Promise<void>;
};

function SiteCronCreateForm({ submitting, onCancel, onSubmit }: SiteCronCreateFormProps) {
  const [nameDraft, setNameDraft] = useState("");
  const [cronDraft, setCronDraft] = useState("0 * * * *");
  const [pathDraft, setPathDraft] = useState("/api/__cron/refresh");
  const [enabledDraft, setEnabledDraft] = useState(true);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmedName = nameDraft.trim();
    const trimmedCron = cronDraft.trim();
    const rawPath = pathDraft.trim();
    if (!trimmedName || !trimmedCron || !rawPath) return;
    const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    void onSubmit({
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
      aria-label="新建站点定时任务"
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-section font-semibold text-fg">新建定时任务</h4>
        <div className="flex flex-wrap items-center gap-1.5">
          {CRON_PRESETS.map((preset) => (
            <button
              key={preset.expr}
              type="button"
              onClick={() => setCronDraft(preset.expr)}
              className="oc-btn-tactile rounded-full border border-border bg-bg px-2.5 py-1 text-caption text-muted transition-colors hover:border-border-strong hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {preset.label}
            </button>
          ))}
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
            aria-label="创建后立即启用"
            onCheckedChange={setEnabledDraft}
          />
          <span>创建后立即启用调度</span>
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
            {submitting ? "保存中…" : "保存任务"}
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
    <section className="oc-code-shell" aria-label="最近试跑结果">
      <div className="oc-code-shell-header flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="text-body font-medium text-fg">试跑响应：{latestRun.jobName}</span>
          <Badge tone={ok ? "success" : "danger"} size="sm" className="font-mono">
            HTTP {latestRun.result.status}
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
        {latestRun.result.bodyPreview || "（响应体为空）"}
      </pre>
    </section>
  );
}

type SiteCronJobRowProps = {
  job: SiteCronJobItem;
  busy: boolean;
  readOnly: boolean;
  onToggleEnabled: (job: SiteCronJobItem, next: boolean) => void;
  onRunNow: (job: SiteCronJobItem) => void;
  onDeleteJob: (job: SiteCronJobItem) => void;
};

function SiteCronJobRow({
  job,
  busy,
  readOnly,
  onToggleEnabled,
  onRunNow,
  onDeleteJob,
}: SiteCronJobRowProps) {
  const okStatus = isStatusSuccess(job.lastStatus);
  const hasLastStatus = job.lastStatus !== null && job.lastStatus !== undefined;
  const hasDuration = job.lastDurationMs !== null && job.lastDurationMs !== undefined;

  return (
    <div className="oc-surface-card flex flex-col gap-3 rounded-2xl p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-section font-semibold text-fg">{job.name}</p>
          <Badge tone="accent" size="sm" className="font-mono">
            {job.cronExpr}
          </Badge>
          <StatusPill
            variant="pill"
            tone={job.enabled ? "done" : "idle"}
            label={job.enabled ? "运行中" : "已暂停"}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2 text-caption text-muted">
          <span className="oc-surface-recessed rounded-md px-2 py-0.5 font-mono text-fg">
            POST {job.path}
          </span>
          <span>· 上次执行：{formatDateTime(job.lastRunAt)}</span>
          {hasLastStatus && (
            <Badge tone={okStatus ? "success" : "danger"} size="sm" className="font-mono">
              状态 {job.lastStatus}
            </Badge>
          )}
          {hasDuration && (
            <span className="font-mono tabular-nums text-faint">{job.lastDurationMs} ms</span>
          )}
        </div>
        {job.lastError && <p className="font-mono text-caption text-danger">{job.lastError}</p>}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2.5">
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
  onStartCreate: () => void;
  onToggleEnabled: (job: SiteCronJobItem, next: boolean) => void;
  onRunNow: (job: SiteCronJobItem) => void;
  onDeleteJob: (job: SiteCronJobItem) => void;
};

function SiteCronJobList({
  loading,
  jobs,
  busyJobId,
  readOnly,
  onStartCreate,
  onToggleEnabled,
  onRunNow,
  onDeleteJob,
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
          hint="为站点添加定时触发器（如 /api/__cron/refresh），无需常驻后台即可定期抓取数据、清理缓存或汇总日报。"
          action={
            !readOnly ? (
              <Button
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={onStartCreate}
              >
                <Plus size={14} aria-hidden="true" />
                创建第一个定时任务
              </Button>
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
          onRunNow={onRunNow}
          onDeleteJob={onDeleteJob}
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
  setCreating: (v: boolean) => void;
};

function useSiteCronCreate({
  auth,
  slug,
  readOnly,
  slugRef,
  setJobs,
  setCreating,
}: CronActionCtx) {
  const toast = useToast();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    slugRef.current = slug;
    setSubmitting(false);
  }, [slug, slugRef]);

  const createJob = async (draft: NewCronJobDraft) => {
    if (readOnly || submitting) return;
    const reqSlug = slug;
    setSubmitting(true);
    try {
      const res = await sitesApi.upsertSiteCronJob(auth, reqSlug, draft);
      if (slugRef.current !== reqSlug) return;
      setJobs(res.jobs ?? [res.job]);
      setCreating(false);
      toast(`已保存定时任务「${res.job.name}」`, "success");
    } catch (err) {
      if (slugRef.current === reqSlug) toast(apiErrorMessage(err, "创建定时任务失败"), "error");
    } finally {
      if (slugRef.current === reqSlug) setSubmitting(false);
    }
  };

  return { submitting, createJob };
}

function useSiteCronRowActions({
  auth,
  slug,
  readOnly,
  slugRef,
  setJobs,
}: Omit<CronActionCtx, "setCreating">) {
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
        if (slugRef.current === reqSlug) toast(apiErrorMessage(err, "更新定时任务状态失败"), "error");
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
            ? `「${job.name}」试跑成功（HTTP ${res.run.status} · ${res.run.durationMs}ms）`
            : `「${job.name}」返回 HTTP ${res.run.status}`,
          ok ? "success" : "error",
        );
      } catch (err) {
        if (slugRef.current === reqSlug) toast(apiErrorMessage(err, `试跑「${job.name}」失败`), "error");
      }
    });
  };

  const deleteJob = (job: SiteCronJobItem) => {
    if (readOnly || busyJobId) return;
    const reqSlug = slug;
    void confirmDialog({
      title: `删除定时任务「${job.name}」？`,
      body: `删除后平台将不再按 ${job.cronExpr} 自动请求 ${job.path}。`,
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
          if (slugRef.current === s) toast(apiErrorMessage(err, "删除定时任务失败"), "error");
        }
      });
    });
  };

  return { busyJobId, latestRun, setLatestRun, toggleEnabled, runNow, deleteJob, confirmDialogEl };
}

function useSiteCronLoader(auth: AuthSession, slug: string) {
  const [jobs, setJobs] = useState<SiteCronJobItem[]>([]);
  const [loading, setLoading] = useState(true);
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
  }, [auth, slug]);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs]);

  return { jobs, setJobs, loading, err, loadJobs, slugRef };
}

function SiteCronHeader({
  readOnly,
  loading,
  onToggleCreate,
  onRefresh,
}: {
  readOnly: boolean;
  loading: boolean;
  onToggleCreate: () => void;
  onRefresh: () => void;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 className="text-section font-semibold text-fg">定时任务</h3>
        <p className="text-caption text-muted">
          可视化调度站点服务端接口（自动发送 POST 请求与 x-oc-site-cron: 1 标识头，最长 60s 超时）
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!readOnly && (
          <Button variant="primary" size="sm" className="rounded-full" onClick={onToggleCreate}>
            <Plus size={14} aria-hidden="true" />
            新增定时任务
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

export function SiteCronTab({
  auth,
  slug,
  readOnly = false,
}: {
  auth: AuthSession;
  slug: string;
  readOnly?: boolean;
}) {
  const [creating, setCreating] = useState(false);
  const loader = useSiteCronLoader(auth, slug);

  useEffect(() => {
    if (!slug) return;
    setCreating(false);
  }, [slug]);

  const creator = useSiteCronCreate({
    auth,
    slug,
    readOnly,
    slugRef: loader.slugRef,
    setJobs: loader.setJobs,
    setCreating,
  });
  const actions = useSiteCronRowActions({
    auth,
    slug,
    readOnly,
    slugRef: loader.slugRef,
    setJobs: loader.setJobs,
  });

  return (
    <div className="space-y-4">
      <SiteCronHeader
        readOnly={readOnly}
        loading={loader.loading}
        onToggleCreate={() => setCreating((v) => !v)}
        onRefresh={() => void loader.loadJobs()}
      />

      {loader.err && <Alert tone="danger">{loader.err}</Alert>}

      {creating && !readOnly && (
        <SiteCronCreateForm
          key={slug}
          submitting={creator.submitting}
          onCancel={() => setCreating(false)}
          onSubmit={creator.createJob}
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
        onStartCreate={() => setCreating(true)}
        onToggleEnabled={actions.toggleEnabled}
        onRunNow={actions.runNow}
        onDeleteJob={actions.deleteJob}
      />

      {actions.confirmDialogEl}
    </div>
  );
}
