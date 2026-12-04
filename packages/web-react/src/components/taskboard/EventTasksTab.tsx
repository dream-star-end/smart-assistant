import {
  ArrowRight,
  BellRing,
  ExternalLink,
  MessageSquarePlus,
  Pencil,
  Plug,
  Radar,
  Settings2,
  Trash2,
  Webhook,
  Zap,
} from "lucide-react";
import { type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type { RuntimePluginAccount } from "../../lib/connectors";
import { cronHuman } from "../../lib/cron";
import type { Ticket } from "../../lib/taskboard";
import type { AuthSession, CronJob } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  CronForm,
  FALLBACK_DELIVER_SELECT,
  NextRunMeta,
  deliverCopy,
  deliverLabel,
  jobStatus,
  jobTitle,
  shortTitle,
  type FormSeed,
} from "../manage/CronPanel";
import { KnowledgePlanetAutomationPanel } from "../settings/KnowledgePlanetAutomationPanel";
import {
  Alert,
  Badge,
  Button,
  Modal,
  StatusDot,
  Switch,
  TimeAgo,
  useConfirm,
  useToast,
} from "../ui";
import { humanizeTicketStatus } from "./fourColumnModel";

const EVENT_MONITOR_KEYWORD_RE =
  /监测|监控|变化|变更|更新时|当.+时|触发|巡检|差异|告警|波动|新主题|新提问|条件满足/;

/**
 * 识别以「变更监测 / 条件触发」为目的的真实自动化规则。
 */
export function isEventMonitorCronJob(job: CronJob): boolean {
  if (job.heartbeat) return true;
  const text = `${job.label ?? ""} ${job.prompt ?? ""}`;
  return EVENT_MONITOR_KEYWORD_RE.test(text);
}

const EVENT_CHAT_PROMPT = `我想创建一个事件/条件触发任务，请你帮我用自然语言编排并确认：

1. 问清楚触发条件（When）：当什么网页/动态发生变化、或满足什么条件时触发。
2. 问清楚执行动作（Then）：触发后需要你分析整理什么内容、推送到哪里。
3. 确认后帮我创建好对应的监测与触发规则。

我想设置的触发场景：【例如：当关注的竞品发布新版本或价格变动时，自动对比差异并推送要点给我】`;

interface EventTemplateItem {
  id: string;
  title: string;
  whenLabel: string;
  thenLabel: string;
  description: string;
  icon: typeof Radar;
  kind: "seed" | "chat";
  seed?: FormSeed;
}

const EVENT_TEMPLATES: ReadonlyArray<EventTemplateItem> = [
  {
    id: "change-monitor",
    title: "网页 / 动态变更监测",
    whenLabel: "发现内容更新时",
    thenLabel: "分析差异并通知",
    description: "定期检查目标页面或信息源，无变化静默跳过，发现实质变化时立即提醒。",
    icon: Radar,
    kind: "seed",
    seed: {
      mode: "advanced",
      cron: "*/30 * * * *",
      label: "网页动态变更监测",
      prompt: "监测我关注的网页与动态更新，对比上次状态；仅当发现实质变化时整理差异并通知我。",
      deliver: "webchat",
    },
  },
  {
    id: "condition-alert",
    title: "指定条件满足时通知",
    whenLabel: "满足设定条件时",
    thenLabel: "立即推送提醒",
    description: "持续跟踪特定指标、状态或关键词，一旦达到你设定的条件立刻推送摘要。",
    icon: BellRing,
    kind: "seed",
    seed: {
      mode: "advanced",
      cron: "0 * * * *",
      label: "条件满足提醒",
      prompt: "检查指定条件是否满足（如关键指标波动或目标状态变更）；当条件满足时整理结论并立即通知我。",
      deliver: "webchat",
    },
  },
  {
    id: "natural-event",
    title: "对话编排触发条件",
    whenLabel: "自然语言描述条件",
    thenLabel: "智能体自动配置",
    description: "用日常白话说出“当什么发生时，帮我做什么”，在对话中一步生成规则。",
    icon: MessageSquarePlus,
    kind: "chat",
  },
];

export interface EventTasksTabProps {
  auth: AuthSession;
  webhookTickets?: readonly Ticket[];
  createNonce?: number;
  onOpenTicket?: (ticket: Ticket) => void;
  onAskInChat?: (text: string) => void;
  onOpenPlugins?: () => void;
  onActiveCountChange?: (count: number) => void;
}

export function EventTasksTab({
  auth,
  webhookTickets = [],
  createNonce = 0,
  onOpenTicket,
  onAskInChat,
  onOpenPlugins,
  onActiveCountChange,
}: EventTasksTabProps) {
  const [jobs, setJobs] = useState<CronJob[] | null>(null);
  const [pluginAccounts, setPluginAccounts] = useState<RuntimePluginAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [deliverSelect, setDeliverSelect] = useState(FALLBACK_DELIVER_SELECT);
  const [pendingIds, setPendingIds] = useState<string[]>([]);
  const [expandedAccountId, setExpandedAccountId] = useState<string | null>(null);
  const [modalState, setModalState] = useState<{
    open: boolean;
    job?: CronJob;
    seed?: FormSeed | null;
    nonce: number;
  }>({ open: false, nonce: 0 });

  const [confirmDialog, confirmDialogEl] = useConfirm();
  const toast = useToast();
  const mounted = useRef(true);
  const epoch = useRef(0);
  const lastCreateNonce = useRef(createNonce);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const commitJobs = useCallback((next: SetStateAction<CronJob[] | null>) => {
    epoch.current += 1;
    setJobs(next);
  }, []);

  useEffect(() => {
    void reloadTick;
    let alive = true;
    setLoading(true);
    setErr(null);

    Promise.all([
      api.listCron(auth).catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载事件触发规则失败"));
        return null;
      }),
      api
        .getPluginManagement(auth)
        .then((res) => res.accounts ?? [])
        .catch(() => [] as RuntimePluginAccount[]),
      api
        .listCronChannels(auth)
        .then((channels) =>
          channels
            .filter((c) => c.available)
            .map((c) => ({ value: c.value, label: deliverCopy(c.value).label })),
        )
        .catch(() => FALLBACK_DELIVER_SELECT),
    ])
      .then(([cronList, accounts, channels]) => {
        if (!alive) return;
        if (cronList !== null) commitJobs(cronList);
        setPluginAccounts(accounts);
        if (channels.length > 0) setDeliverSelect(channels);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [auth, commitJobs, reloadTick]);

  const eventPluginAccounts = useMemo(
    () =>
      pluginAccounts.filter(
        (acc) => acc.provider === "knowledge_planet" && acc.status === "active",
      ),
    [pluginAccounts],
  );

  const monitorJobs = useMemo(
    () => (jobs ?? []).filter((j) => isEventMonitorCronJob(j)),
    [jobs],
  );

  const activeEventRuleCount = useMemo(() => {
    const activeMonitors = monitorJobs.filter((j) => jobStatus(j) === "active").length;
    return activeMonitors + eventPluginAccounts.length;
  }, [eventPluginAccounts.length, monitorJobs]);

  useEffect(() => {
    if (!loading) {
      onActiveCountChange?.(activeEventRuleCount);
    }
  }, [activeEventRuleCount, loading, onActiveCountChange]);

  const openCreateModal = useCallback((seed?: FormSeed) => {
    setModalState((cur) => ({
      open: true,
      job: undefined,
      seed: seed ?? EVENT_TEMPLATES[0].seed ?? null,
      nonce: cur.nonce + 1,
    }));
  }, []);

  const openEditModal = useCallback((job: CronJob) => {
    setModalState((cur) => ({
      open: true,
      job,
      seed: null,
      nonce: cur.nonce + 1,
    }));
  }, []);

  useEffect(() => {
    if (createNonce > lastCreateNonce.current) {
      lastCreateNonce.current = createNonce;
      openCreateModal(EVENT_TEMPLATES[0].seed);
    }
  }, [createNonce, openCreateModal]);

  const reconcile = useCallback(async () => {
    const ticket = (epoch.current += 1);
    try {
      const fresh = await api.listCron(auth);
      if (mounted.current && epoch.current === ticket) setJobs(fresh);
    } catch {
      // 后台静默对账
    }
  }, [auth]);

  const markPending = useCallback((id: string, on: boolean) => {
    setPendingIds((cur) =>
      on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id),
    );
  }, []);

  const patchJob = useCallback(
    (id: string, patch: Partial<CronJob>) => {
      commitJobs((cur) => cur?.map((j) => (j.id === id ? { ...j, ...patch } : j)) ?? cur);
    },
    [commitJobs],
  );

  const handleToggle = useCallback(
    async (job: CronJob) => {
      const next = job.enabled === false;
      const name = shortTitle(jobTitle(job));
      markPending(job.id, true);
      patchJob(job.id, { enabled: next, nextRunAt: next ? undefined : null });
      try {
        await api.updateCron(auth, job.id, { enabled: next });
        toast(next ? `已启用「${name}」` : `已暂停「${name}」`, "success");
        void reconcile();
      } catch (e) {
        patchJob(job.id, { enabled: job.enabled, nextRunAt: job.nextRunAt });
        toast(apiErrorMessage(e, "操作失败"), "error");
      } finally {
        if (mounted.current) markPending(job.id, false);
      }
    },
    [auth, markPending, patchJob, reconcile, toast],
  );

  const handleDelete = useCallback(
    async (job: CronJob) => {
      const name = shortTitle(jobTitle(job));
      const ok = await confirmDialog({
        title: `删除触发任务「${name}」？`,
        body: "删除后将停止该条件的自动监测与触发，且无法恢复。",
        confirmText: "删除",
        danger: true,
      });
      if (!ok) return;
      markPending(job.id, true);
      try {
        await api.deleteCron(auth, job.id);
        commitJobs((cur) => cur?.filter((j) => j.id !== job.id) ?? cur);
        setModalState((cur) => (cur.job?.id === job.id ? { open: false, nonce: cur.nonce } : cur));
        toast(`已删除「${name}」`, "success");
      } catch (e) {
        toast(apiErrorMessage(e, "删除失败"), "error");
      } finally {
        if (mounted.current) markPending(job.id, false);
      }
    },
    [auth, commitJobs, confirmDialog, markPending, toast],
  );

  const handleSaved = useCallback(
    (saved: CronJob | null, isEdit: boolean) => {
      setModalState((cur) => ({ open: false, nonce: cur.nonce }));
      if (isEdit && saved) {
        patchJob(saved.id, saved);
        toast("已保存触发规则", "success");
      } else {
        if (saved) commitJobs((cur) => (cur ? [...cur, saved] : [saved]));
        toast("已创建事件触发任务", "success");
      }
      void reconcile();
    },
    [commitJobs, patchJob, reconcile, toast],
  );

  const handleTemplateSelect = (tpl: EventTemplateItem) => {
    if (tpl.kind === "chat") {
      if (onAskInChat) {
        onAskInChat(EVENT_CHAT_PROMPT);
      } else {
        openCreateModal(EVENT_TEMPLATES[0].seed);
      }
      return;
    }
    openCreateModal(tpl.seed);
  };

  return (
    <div
      data-testid="event-tasks-tab"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-6 pt-3 sm:px-6"
    >
      {confirmDialogEl}
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        {err && jobs === null && (
          <Alert
            tone="danger"
            density="compact"
            action={
              <Button size="sm" variant="secondary" onClick={() => setReloadTick((n) => n + 1)}>
                重试
              </Button>
            }
          >
            {err}
          </Alert>
        )}

        {/* 1. 外部事件源自动触发（真实插件账号，如知识星球新主题/新提问） */}
        <section aria-label="外部事件源触发" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-section font-semibold tracking-tight text-fg">
                外部事件源自动触发
              </h2>
              <p className="mt-0.5 text-caption text-muted">
                连接外部应用后，当新动态或新消息到达时，自动按规则响应。
              </p>
            </div>
            {onOpenPlugins && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="events-open-plugins-link"
                onClick={onOpenPlugins}
                className="gap-1.5 text-muted hover:text-fg"
              >
                <Plug size={13} strokeWidth={1.75} aria-hidden="true" />
                管理已连接事件源
              </Button>
            )}
          </div>

          {loading ? (
            <div className="h-28 animate-pulse rounded-xl border border-border bg-surface/80" />
          ) : eventPluginAccounts.length > 0 ? (
            <div className="flex flex-col gap-3" data-testid="event-plugin-sources">
              {eventPluginAccounts.map((account) => {
                const expanded = expandedAccountId === account.id;
                const displayName = account.displayName || account.accountHint || "知识星球";
                return (
                  <div
                    key={account.id}
                    data-event-plugin-card={account.id}
                    className="oc-surface-card flex flex-col overflow-hidden rounded-xl"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <span
                          aria-hidden="true"
                          className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-9 shrink-0 rounded-lg"
                        >
                          <Zap size={16} strokeWidth={1.8} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-section font-semibold text-fg">
                              知识星球 · {displayName}
                            </span>
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                              <StatusDot tone="success" />
                              <span>已连接</span>
                            </span>
                          </div>
                          {/* When -> Then 流程图式摘要 */}
                          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-caption">
                            <span className="inline-flex items-center rounded-md border border-border/80 bg-bg px-2 py-0.5 font-medium text-fg">
                              当：收到新主题 / 新提问
                            </span>
                            <ArrowRight size={12} className="shrink-0 text-faint" aria-hidden="true" />
                            <span className="inline-flex items-center rounded-md border border-accent/25 bg-accent-soft/75 px-2 py-0.5 font-medium text-accent">
                              执行：按规则筛选并自动回复
                            </span>
                          </div>
                        </div>
                      </div>

                      <Button
                        type="button"
                        size="sm"
                        variant={expanded ? "secondary" : "primary"}
                        aria-expanded={expanded}
                        data-testid={`event-plugin-manage-${account.id}`}
                        onClick={() =>
                          setExpandedAccountId((cur) => (cur === account.id ? null : account.id))
                        }
                        className="shrink-0 gap-1.5 [@media(hover:none)]:min-h-11"
                      >
                        <Settings2 size={13} strokeWidth={1.75} aria-hidden="true" />
                        {expanded ? "收起规则" : "配置触发规则"}
                      </Button>
                    </div>

                    {expanded && (
                      <div className="border-t border-border/70 bg-bg/50 p-4">
                        <KnowledgePlanetAutomationPanel auth={auth} account={account} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              data-testid="event-plugin-empty"
              className="oc-surface-card flex flex-col items-start justify-between gap-4 rounded-xl p-4 sm:flex-row sm:items-center"
            >
              <div className="flex min-w-0 items-start gap-3">
                <span aria-hidden="true" className="oc-icon-badge mt-0.5 size-9 shrink-0 rounded-lg">
                  <Plug size={16} strokeWidth={1.75} />
                </span>
                <div className="min-w-0">
                  <div className="text-section font-semibold text-fg">尚未连接外部事件源</div>
                  <p className="mt-1 text-meta leading-relaxed text-muted">
                    连接知识星球等支持事件触发的插件后，可实现“新主题发布时”“收到新提问时”由智能体自动响应。
                  </p>
                </div>
              </div>
              {onOpenPlugins && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="event-connect-plugin-btn"
                  onClick={onOpenPlugins}
                  className="shrink-0 gap-1.5 [@media(hover:none)]:min-h-11"
                >
                  去插件与技能连接事件源
                  <ExternalLink size={13} aria-hidden="true" />
                </Button>
              )}
            </div>
          )}
        </section>

        {/* 2. 条件与变更触发任务（真实监测类定时规则） */}
        <section aria-label="条件与变更触发任务" className="flex flex-col gap-3">
          <div>
            <h2 className="text-section font-semibold tracking-tight text-fg">
              条件与变更触发任务
            </h2>
            <p className="mt-0.5 text-caption text-muted">
              当关注的网页、动态或指标满足设定条件时自动分析并通知你。
            </p>
          </div>

          {!loading && monitorJobs.length > 0 && (
            <ul
              data-testid="event-monitor-grid"
              className="grid grid-cols-1 gap-3.5 lg:grid-cols-2"
            >
              {monitorJobs.map((job) => {
                const status = jobStatus(job);
                const active = status === "active";
                const title = jobTitle(job);
                const name = shortTitle(title);
                const cadence = job.schedule ? cronHuman(job.schedule) : "按设定检测";
                const busy = pendingIds.includes(job.id);

                return (
                  <li
                    key={job.id}
                    data-event-monitor-card={job.id}
                    className="oc-surface-card oc-surface-card-hover flex flex-col justify-between gap-3 rounded-xl p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "oc-icon-badge mt-0.5 size-9 shrink-0 rounded-lg",
                            active ? "oc-icon-badge-info" : "",
                          )}
                        >
                          <Radar size={16} strokeWidth={1.75} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={cn(
                                "truncate text-section font-semibold tracking-tight",
                                active ? "text-fg" : "text-muted",
                              )}
                            >
                              {title}
                            </span>
                            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                              <StatusDot tone={active ? "success" : "neutral"} />
                              <span>{active ? "监听中" : "已暂停"}</span>
                            </span>
                          </div>

                          {/* When -> Then 流程图式摘要 */}
                          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-caption">
                            <span className="inline-flex items-center rounded-md border border-border/80 bg-bg px-2 py-0.5 font-medium text-fg">
                              当：{cadence}检测变更
                            </span>
                            <ArrowRight size={12} className="shrink-0 text-faint" aria-hidden="true" />
                            <span className="inline-flex items-center rounded-md border border-accent/25 bg-accent-soft/75 px-2 py-0.5 font-medium text-accent">
                              执行：{job.deliver ? `${deliverLabel(job.deliver)}通知` : "分析并提醒"}
                            </span>
                          </div>
                        </div>
                      </div>

                      <Switch
                        checked={active}
                        disabled={busy}
                        onCheckedChange={() => void handleToggle(job)}
                        aria-label={`启用「${name}」`}
                      />
                    </div>

                    {job.label && job.prompt && job.prompt !== job.label && (
                      <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                        {job.prompt}
                      </p>
                    )}

                    <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                      <div className="flex min-w-0 flex-wrap items-center gap-2 text-caption text-faint tabular-nums">
                        {active && <NextRunMeta nextRunAt={job.nextRunAt} />}
                        <span>
                          {job.lastRunAt ? (
                            <>
                              上次检测 <TimeAgo value={job.lastRunAt} />
                            </>
                          ) : (
                            "等待首次检测"
                          )}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          aria-label={`编辑「${name}」`}
                          onClick={() => openEditModal(job)}
                          className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                        >
                          <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                          编辑
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          aria-label={`删除「${name}」`}
                          onClick={() => void handleDelete(job)}
                          className="h-7 gap-1 rounded-lg px-2 text-caption text-faint hover:bg-danger-soft hover:text-danger [@media(hover:none)]:min-h-11"
                        >
                          <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                          删除
                        </Button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {/* 事件触发快捷创建模板（When -> Then 可读卡片） */}
          <div
            data-testid="event-quick-templates"
            className="grid grid-cols-1 gap-3 md:grid-cols-3"
          >
            {EVENT_TEMPLATES.map((tpl) => {
              const Icon = tpl.icon;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  data-testid={`event-template-${tpl.id}`}
                  onClick={() => handleTemplateSelect(tpl)}
                  className="oc-surface-card oc-surface-card-hover flex flex-col gap-2.5 rounded-xl p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="oc-icon-badge size-8 shrink-0 rounded-lg" aria-hidden="true">
                      <Icon size={15} strokeWidth={1.75} />
                    </span>
                    <span className="text-body font-semibold text-fg">{tpl.title}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-caption">
                    <span className="rounded-md bg-hover px-2 py-0.5 font-medium text-fg">
                      {tpl.whenLabel}
                    </span>
                    <ArrowRight size={11} className="shrink-0 text-faint" aria-hidden="true" />
                    <span className="rounded-md bg-accent-soft px-2 py-0.5 font-medium text-accent">
                      {tpl.thenLabel}
                    </span>
                  </div>
                  <p className="line-clamp-2 text-caption leading-relaxed text-muted">
                    {tpl.description}
                  </p>
                </button>
              );
            })}
          </div>
        </section>

        {/* 3. 来自外部事件/Webhook 触发的真实近期记录（无数据时不渲染假占位） */}
        {webhookTickets.length > 0 && (
          <section
            aria-label="近期外部事件触发记录"
            data-testid="event-webhook-records"
            className="flex flex-col gap-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-section font-semibold tracking-tight text-fg">
                近期外部事件触发记录
              </h2>
              <span className="text-caption tabular-nums text-faint">
                共 {webhookTickets.length} 条
              </span>
            </div>
            <ul className="oc-surface-card divide-y divide-border/70 overflow-hidden rounded-xl">
              {webhookTickets.slice(0, 10).map((ticket) => (
                <li key={ticket.id}>
                  <button
                    type="button"
                    onClick={() => onOpenTicket?.(ticket)}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-hover/65 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span className="oc-icon-badge size-7 shrink-0 rounded-md" aria-hidden="true">
                        <Webhook size={13} strokeWidth={1.75} />
                      </span>
                      <span className="truncate text-body font-medium text-fg">{ticket.title}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Badge tone="neutral" size="sm">
                        {humanizeTicketStatus(ticket.status)}
                      </Badge>
                      <span className="text-caption tabular-nums text-faint">
                        <TimeAgo value={ticket.updatedAt} format="short" />
                      </span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      {/* 新建 / 编辑事件触发规则弹窗 */}
      {modalState.open && (
        <Modal
          open={modalState.open}
          onOpenChange={(next) => {
            if (!next) setModalState((cur) => ({ open: false, nonce: cur.nonce }));
          }}
          title={modalState.job ? "编辑触发任务" : "新建事件触发任务"}
          description="设置监测频率、触发条件与提醒方式，仅在满足条件或发现变化时通知你。"
          size="lg"
          bodyClassName="p-0"
        >
          <CronForm
            key={`${modalState.job?.id ?? "new-event"}-${modalState.nonce}`}
            auth={auth}
            job={modalState.job}
            seed={modalState.seed}
            deliverSelect={deliverSelect}
            simplified
            onCancel={() => setModalState((cur) => ({ open: false, nonce: cur.nonce }))}
            onSaved={(saved) => handleSaved(saved, Boolean(modalState.job))}
            onDelete={modalState.job ? () => void handleDelete(modalState.job!) : undefined}
            deleteDisabled={modalState.job ? pendingIds.includes(modalState.job.id) : false}
          />
        </Modal>
      )}
    </div>
  );
}
