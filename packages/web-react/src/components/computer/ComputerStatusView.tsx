import {
  ArrowLeft,
  ArrowUpRight,
  Clock,
  Cpu,
  FolderLock,
  FolderOpen,
  Globe,
  HardDrive,
  Monitor,
  Power,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, apiErrorMessage } from "../../lib/api";
import type { AgentStatus, AuthSession } from "../../lib/types";
import type { SemanticTone } from "../../lib/ui/statusTone";
import { cn } from "../../lib/utils";
import { Alert, Button, IconButton, Skeleton, Spinner, StatusPill } from "../ui";
import { WorkspaceShellHeader } from "../ui/WorkspaceShellHeader";

export interface ComputerStatusViewProps {
  auth: AuthSession;
  onStartChatWithPrompt?: (prompt: string) => void;
  onOpenAutomation?: () => void;
  onOpenSites?: () => void;
  onOpenLibrary?: () => void;
  onStatusChange?: (status: AgentStatus) => void;
  /** 可选网站托管主域名（由上层或配置注入，缺省展示通用「独立子域名」表述） */
  baseDomain?: string;
  onBackToChat?: () => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
}

export type ComputerVisualState = "running" | "sleeping" | "starting" | "stopped" | "error";

export interface ResolvedComputerState {
  state: ComputerVisualState;
  label: string;
  detail: string;
  tone: SemanticTone;
  badgeClass: string;
}

export function resolveComputerVisualState(status: AgentStatus | null): ResolvedComputerState {
  if (!status || !status.runtimeReady) {
    return {
      state: "stopped",
      label: "未启动",
      detail: "个人云端沙箱待命中，发起任意任务时将按需秒级唤醒。",
      tone: "idle",
      badgeClass: "bg-hover text-muted",
    };
  }
  const containerStatus = (status.container?.status ?? "").toLowerCase();
  if (containerStatus === "running") {
    return {
      state: "running",
      label: "运行中",
      detail: "专属 Linux 云端沙箱已在线就绪，可即时执行代码、浏览网页与部署服务。",
      tone: "done",
      badgeClass: "bg-success-soft text-success",
    };
  }
  if (containerStatus === "provisioning") {
    return {
      state: "starting",
      label: "启动中",
      detail: "正在拉起容器并挂载个人持久化目录，请稍候刷新查看。",
      tone: "attention",
      badgeClass: "bg-warning-soft text-warning",
    };
  }
  if (containerStatus === "stopped") {
    return {
      state: "sleeping",
      label: "休眠中",
      detail: "沙箱已自动休眠以节省资源，文件与环境完整保留，下次任务自动唤醒。",
      tone: "attention",
      badgeClass: "bg-warning-soft text-warning",
    };
  }
  if (containerStatus === "error") {
    return {
      state: "error",
      label: "状态异常",
      detail: status.container?.lastError || "容器上次启动遇到错误，发起新任务或刷新状态将自动重试恢复。",
      tone: "failed",
      badgeClass: "border border-border-strong bg-surface text-danger",
    };
  }
  return {
    state: "stopped",
    label: "未启动",
    detail: "专属云端电脑尚未初始化，发送第一条任务指令即可自动创建沙箱环境。",
    tone: "idle",
    badgeClass: "bg-hover text-muted",
  };
}

const RUNTIME_TAGS = ["Node", "Python", "Playwright", "GNU Octave", "Pandoc"] as const;

type ScenarioVisualKind = "sites" | "automation" | "science" | "browser" | "office" | "engineering";

interface ComputerScenarioCard {
  id: ScenarioVisualKind;
  title: string;
  description: string;
  badges: readonly string[];
  prompt: string;
  actionType: "sites" | "automation" | "prompt";
}

const GENERIC_SUBDOMAIN_BADGE = "独立子域名";

function normalizeBaseDomain(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^\*\./, "")
    .replace(/\/.*$/, "")
    .trim();
  return cleaned || null;
}

function resolveConfiguredBaseDomain(propDomain?: string): string | null {
  const fromProp = normalizeBaseDomain(propDomain);
  if (fromProp) return fromProp;
  const envDomain =
    typeof import.meta !== "undefined"
      ? (import.meta.env as Record<string, string | undefined> | undefined)?.VITE_SITES_BASE_DOMAIN
      : undefined;
  return normalizeBaseDomain(envDomain);
}

function resolveWorkspaceLabel(status: AgentStatus | null): string {
  const container = status?.container as Record<string, unknown> | null | undefined;
  const customLabel =
    (typeof container?.workspaceLabel === "string" && container.workspaceLabel.trim()) ||
    (typeof container?.workspaceName === "string" && container.workspaceName.trim()) ||
    "";
  return customLabel || "个人持久化工作区";
}

export const COMPUTER_SCENARIOS: ReadonlyArray<ComputerScenarioCard> = [
  {
    id: "sites",
    title: "全栈网站构建与托管",
    description: "编写前后端代码与内置 SQLite 数据库，一键发布上线至独立持久子域名。",
    badges: ["Node", "SQLite", GENERIC_SUBDOMAIN_BADGE],
    prompt:
      "请帮我在云端电脑里创建一个全栈 Web 应用，包含前端页面、Node 接口与 SQLite 持久化存储，完成后直接发布上线至独立持久子域名。",
    actionType: "sites",
  },
  {
    id: "automation",
    title: "自动化定时工作流",
    description: "编排周期巡检、行业监控与日报汇总任务，云端电脑全天候按计划静默执行。",
    badges: ["Cron", "巡检", "提醒"],
    prompt:
      "请帮我创建一个自动化定时任务：每天早上 9 点抓取我关注的行业动态并整理成简洁摘要推送给我。",
    actionType: "automation",
  },
  {
    id: "science",
    title: "Python 科学计算与仿真",
    description: "执行数据分析、统计建模与数值仿真，自动输出高清图表与结论报告。",
    badges: ["Python", "Octave", "绘图"],
    prompt:
      "请在云端电脑使用 Python 进行数据分析与可视化建模：先帮我设计分析方案并生成高质量可视化图表。",
    actionType: "prompt",
  },
  {
    id: "browser",
    title: "真实浏览器交互与采集",
    description: "驱动云端 Chrome 完成多页检索、表单交互验证与结构化信息采集。",
    badges: ["Chrome", "Playwright"],
    prompt:
      "请使用云端真实浏览器帮我调研并采集目标网站的公开信息，整理成结构化对比清单。",
    actionType: "prompt",
  },
  {
    id: "office",
    title: "专业办公文档与表格",
    description: "直接排版输出商业报告、财务测算表格与演示文稿，开箱即用一键下载。",
    badges: ["DOCX", "XLSX", "PPTX"],
    prompt:
      "请帮我制作一份排版精良的专业文档（Word / Excel / PPT），先确认主题与目录后直接生成可下载成品。",
    actionType: "prompt",
  },
  {
    id: "engineering",
    title: "代码工程与 Git 仓库",
    description: "在完整 Linux 终端内克隆仓库、重构模块并运行 Vitest 与自动化测试套件。",
    badges: ["Linux", "Bash", "Vitest"],
    prompt:
      "请在云端电脑终端中协助我推进代码工程任务：先检查工作区环境与仓库结构，再制定实现与测试计划。",
    actionType: "prompt",
  },
];

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "尚未启动";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${d.getFullYear()}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")} ${hh}:${mm}`;
}

/** 精致纯 CSS/SVG 桌面显示器微缩画（对标 Manus 2.0 Computers 卡片风格，全语义 Token 浅暗双模式适配） */
function ScenarioMonitorMock({
  kind,
  previewDomain,
}: {
  kind: ScenarioVisualKind;
  previewDomain: string;
}) {
  return (
    <div
      aria-hidden="true"
      className="flex flex-col items-center justify-center rounded-xl bg-bg/75 px-4 pb-3 pt-4 transition-colors group-hover:bg-hover/65"
    >
      {/* 显示器机身 */}
      <div className="w-full max-w-[208px] overflow-hidden rounded-lg border-2 border-fg/80 bg-surface shadow-soft">
        <div className="relative flex aspect-[16/10] w-full flex-col overflow-hidden">
          {kind === "sites" && (
            <div className="flex h-full flex-col bg-surface p-2 text-fg">
              <div className="mb-1.5 flex items-center justify-between border-b border-border/80 pb-1">
                <span className="flex gap-0.5">
                  <span className="size-1 rounded-full bg-border-strong" />
                  <span className="size-1 rounded-full bg-border-strong" />
                  <span className="size-1 rounded-full bg-border-strong" />
                </span>
                <span className="max-w-[120px] truncate rounded-xs bg-bg px-1.5 py-0.5 font-mono text-micro text-muted">
                  {previewDomain}
                </span>
                <StatusPill tone="done" variant="dot" decorative />
              </div>
              <div className="flex flex-1 flex-col items-center justify-center gap-1 text-center">
                <div className="h-1.5 w-20 rounded-full bg-fg/75" />
                <div className="h-1 w-28 rounded-full bg-border-strong" />
                <div className="mt-1 grid w-full grid-cols-3 gap-1 px-1">
                  <span className="h-6 rounded-xs border border-border bg-bg" />
                  <span className="h-6 rounded-xs bg-accent-soft" />
                  <span className="h-6 rounded-xs border border-border bg-bg" />
                </div>
              </div>
            </div>
          )}

          {kind === "automation" && (
            <div className="flex h-full items-center justify-center bg-code p-2.5">
              <div className="flex items-center gap-1.5">
                <div className="rounded-md border border-border bg-surface px-2 py-1.5 shadow-2xs">
                  <div className="mb-1 h-1 w-8 rounded-xs bg-warning/75" />
                  <div className="h-1 w-11 rounded-xs bg-border-strong" />
                </div>
                <span className="text-micro font-medium text-warning">→</span>
                <div className="rounded-md border border-border bg-success-soft px-2 py-1.5 shadow-2xs">
                  <div className="mb-1 h-1 w-9 rounded-xs bg-success" />
                  <div className="h-1 w-10 rounded-xs bg-border-strong" />
                </div>
              </div>
            </div>
          )}

          {kind === "science" && (
            <div className="flex h-full flex-col justify-between bg-code p-2.5">
              <div className="flex items-center justify-between">
                <span className="h-1 w-10 rounded-xs bg-info/60" />
                <span className="font-mono text-micro text-accent">f(x)</span>
              </div>
              <svg viewBox="0 0 120 44" className="h-11 w-full">
                <path
                  d="M4 34 Q 20 8, 36 22 T 68 18 T 100 10 L 116 14"
                  fill="none"
                  stroke="currentColor"
                  className="text-accent"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
                <path
                  d="M4 38 Q 26 24, 48 30 T 92 24 T 116 20"
                  fill="none"
                  stroke="currentColor"
                  className="text-success"
                  strokeWidth="1.5"
                  strokeDasharray="3 2"
                  strokeLinecap="round"
                />
              </svg>
              <div className="flex gap-1">
                <span className="h-1.5 flex-1 rounded-xs bg-accent-soft" />
                <span className="h-1.5 flex-1 rounded-xs bg-info-soft" />
                <span className="h-1.5 flex-1 rounded-xs bg-success-soft" />
              </div>
            </div>
          )}

          {kind === "browser" && (
            <div className="flex h-full flex-col bg-surface p-2">
              <div className="mb-1.5 flex items-center gap-1.5 rounded-xs border border-border bg-bg px-1.5 py-0.5">
                <StatusPill tone="running" variant="dot" decorative />
                <span className="h-1 flex-1 rounded-xs bg-border-strong" />
              </div>
              <div className="grid flex-1 grid-cols-[1fr_1.4fr] gap-1.5">
                <div className="space-y-1 rounded-xs border border-border/70 bg-bg p-1.5">
                  <div className="h-1 w-full rounded-xs bg-accent/55" />
                  <div className="h-1 w-3/4 rounded-xs bg-border-strong/60" />
                  <div className="h-1 w-4/5 rounded-xs bg-border-strong/50" />
                </div>
                <div className="flex flex-col justify-between rounded-xs border border-border/70 bg-accent-soft p-1.5">
                  <div className="h-1.5 w-10 rounded-xs bg-accent/70" />
                  <div className="space-y-1">
                    <div className="h-1 w-full rounded-xs bg-fg/35" />
                    <div className="h-1 w-2/3 rounded-xs bg-fg/25" />
                  </div>
                </div>
              </div>
            </div>
          )}

          {kind === "office" && (
            <div className="flex h-full items-center justify-center gap-2 bg-bg p-2.5">
              <div className="flex h-14 w-11 flex-col gap-1 rounded-xs border border-border bg-surface p-1.5 shadow-2xs">
                <span className="h-1.5 w-5 rounded-xs bg-info/80" />
                <span className="h-1 w-full rounded-xs bg-border-strong/75" />
                <span className="h-1 w-4/5 rounded-xs bg-border-strong/55" />
                <span className="h-1 w-full rounded-xs bg-border-strong/55" />
              </div>
              <div className="flex h-14 w-14 flex-col gap-1 rounded-xs border border-border bg-surface p-1.5 shadow-2xs">
                <span className="h-1.5 w-6 rounded-xs bg-success/80" />
                <div className="grid flex-1 grid-cols-2 gap-0.5 pt-0.5">
                  <span className="rounded-xs bg-success-soft" />
                  <span className="rounded-xs bg-bg" />
                  <span className="rounded-xs bg-bg" />
                  <span className="rounded-xs bg-success-soft" />
                </div>
              </div>
            </div>
          )}

          {kind === "engineering" && (
            <div className="flex h-full flex-col justify-between bg-code p-2.5 font-mono text-micro">
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <span className="text-success">$</span>
                  <span className="h-1 w-16 rounded-xs bg-fg/65" />
                </div>
                <div className="flex items-center gap-1 pl-2">
                  <span className="h-1 w-10 rounded-xs bg-success/75" />
                  <span className="h-1 w-12 rounded-xs bg-border-strong" />
                </div>
                <div className="flex items-center gap-1 pl-2">
                  <span className="h-1 w-14 rounded-xs bg-info/70" />
                </div>
              </div>
              <div className="flex items-center justify-between border-t border-border pt-1">
                <span className="text-micro font-medium text-success">PASS</span>
                <span className="h-1 w-8 rounded-xs bg-border-strong" />
              </div>
            </div>
          )}
        </div>
      </div>
      {/* 显示器底座 */}
      <div className="h-2 w-7 bg-fg/55" />
      <div className="h-1 w-14 rounded-full bg-fg/70" />
    </div>
  );
}

export function ComputerStatusView({
  auth,
  onStartChatWithPrompt,
  onOpenAutomation,
  onOpenSites,
  onOpenLibrary,
  onStatusChange,
  baseDomain,
  onBackToChat,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
}: ComputerStatusViewProps): ReactElement {
  const [accessGen, setAccessGen] = useState(() => auth.getAccessGeneration());
  useEffect(
    () => auth.subscribeAccessGeneration(() => setAccessGen(auth.getAccessGeneration())),
    [auth],
  );
  const authIdentityKey = `${accessGen}:${auth.snapshot().epoch}`;
  const authIdentityRef = useRef(authIdentityKey);
  authIdentityRef.current = authIdentityKey;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [waking, setWaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wakeNotice, setWakeNotice] = useState<{
    tone: "info" | "warning" | "danger";
    message: string;
    canWakeViaChat?: boolean;
  } | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPollTimer();
    };
  }, [clearPollTimer]);

  const loadStatus = useCallback(
    async (manual = false): Promise<AgentStatus | null> => {
      const reqIdentity = authIdentityRef.current;
      if (manual) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await api.getAgentStatus(auth);
        if (!mountedRef.current || authIdentityRef.current !== reqIdentity) return null;
        setStatus(res);
        onStatusChangeRef.current?.(res);
        if ((res.container?.status ?? "").toLowerCase() === "running") {
          clearPollTimer();
        }
        return res;
      } catch (err) {
        if (!mountedRef.current || authIdentityRef.current !== reqIdentity) return null;
        setError(apiErrorMessage(err, "获取云端电脑状态失败"));
        return null;
      } finally {
        if (mountedRef.current && authIdentityRef.current === reqIdentity) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [auth, clearPollTimer],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional refresh on auth identity change
  useEffect(() => {
    clearPollTimer();
    setStatus(null);
    setWakeNotice(null);
    void loadStatus(false);
  }, [loadStatus, authIdentityKey, clearPollTimer]);

  const scheduleStatusPoll = useCallback(
    (remainingAttempts: number) => {
      clearPollTimer();
      if (remainingAttempts <= 0) return;
      const reqIdentity = authIdentityRef.current;
      pollTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || authIdentityRef.current !== reqIdentity) return;
        void loadStatus(true).then((res) => {
          if (!mountedRef.current || authIdentityRef.current !== reqIdentity) return;
          const nextState = resolveComputerVisualState(res).state;
          if (nextState === "running") {
            setWakeNotice({ tone: "info", message: "云端沙箱已在线就绪。" });
          } else if (nextState === "starting" || nextState === "sleeping" || nextState === "stopped") {
            scheduleStatusPoll(remainingAttempts - 1);
          }
        });
      }, 2500);
    },
    [clearPollTimer, loadStatus],
  );

  const handleWakeSandbox = useCallback(async () => {
    if (waking) return;
    const reqIdentity = authIdentityRef.current;
    clearPollTimer();
    setWaking(true);
    setWakeNotice(null);
    setError(null);
    try {
      await api.openAgent(auth);
      if (!mountedRef.current || authIdentityRef.current !== reqIdentity) return;
      setWakeNotice({
        tone: "info",
        message: "沙箱唤醒指令已发出，正在同步容器运行状态…",
      });
      const latest = await loadStatus(true);
      if (!mountedRef.current || authIdentityRef.current !== reqIdentity) return;
      if (resolveComputerVisualState(latest).state !== "running") {
        scheduleStatusPoll(4);
      } else {
        setWakeNotice({ tone: "info", message: "云端沙箱已唤醒并在线就绪。" });
      }
    } catch (err) {
      if (!mountedRef.current || authIdentityRef.current !== reqIdentity) return;
      const statusCode =
        err instanceof ApiError
          ? err.status
          : typeof (err as { status?: unknown })?.status === "number"
            ? ((err as { status: number }).status)
            : undefined;
      if (statusCode === 402) {
        setWakeNotice({
          tone: "danger",
          message: "账户余额或积分不足，无法唤醒云端沙箱，请先充值或升级套餐。",
        });
      } else if (statusCode === 409) {
        setWakeNotice({
          tone: "info",
          message: "沙箱已在开通或运行队列中，正在刷新最新状态…",
        });
        void loadStatus(true);
      } else if (statusCode === 503) {
        setWakeNotice({
          tone: "danger",
          message: "云端沙箱节点暂时繁忙或未就绪，请稍后重试。",
        });
      } else if (
        status?.ondemand &&
        (statusCode === 400 || statusCode === 404 || statusCode === 405 || statusCode === 501)
      ) {
        setWakeNotice({
          tone: "warning",
          message: "当前为按需弹性沙箱，发起任意对话任务即可秒级自动唤醒容器。",
          canWakeViaChat: Boolean(onStartChatWithPrompt),
        });
      } else {
        setWakeNotice({
          tone: "danger",
          message: apiErrorMessage(err, "唤醒云端沙箱失败，请稍后重试"),
        });
      }
    } finally {
      if (mountedRef.current && authIdentityRef.current === reqIdentity) {
        setWaking(false);
      }
    }
  }, [auth, clearPollTimer, loadStatus, onStartChatWithPrompt, scheduleStatusPoll, status?.ondemand, waking]);

  const visual = resolveComputerVisualState(status);
  const canWake =
    visual.state === "stopped" || visual.state === "sleeping" || visual.state === "error";
  const containerImage = status?.container?.image || "openclaude-sandbox:latest";
  const lastStartedLabel = formatDateTime(status?.container?.lastStartedAt);
  const workspaceLabel = resolveWorkspaceLabel(status);
  const resolvedBaseDomain = useMemo(() => resolveConfiguredBaseDomain(baseDomain), [baseDomain]);
  const previewDomainLabel = resolvedBaseDomain ? `app.${resolvedBaseDomain}` : "my-app.site";
  const sitesDomainBadge = resolvedBaseDomain ? `*.${resolvedBaseDomain}` : GENERIC_SUBDOMAIN_BADGE;

  const scenarios = useMemo(
    () =>
      COMPUTER_SCENARIOS.map((scenario) => {
        if (scenario.id !== "sites") return scenario;
        return {
          ...scenario,
          badges: ["Node", "SQLite", sitesDomainBadge] as readonly string[],
          prompt: resolvedBaseDomain
            ? `请帮我在云端电脑里创建一个全栈 Web 应用，包含前端页面、Node 接口与 SQLite 持久化存储，完成后直接发布到 *.${resolvedBaseDomain}。`
            : scenario.prompt,
        };
      }),
    [resolvedBaseDomain, sitesDomainBadge],
  );

  const handleScenarioClick = (scenario: ComputerScenarioCard) => {
    if (scenario.actionType === "sites") {
      if (onOpenSites) {
        onOpenSites();
      } else {
        onStartChatWithPrompt?.(scenario.prompt);
      }
      return;
    }
    if (scenario.actionType === "automation") {
      if (onOpenAutomation) {
        onOpenAutomation();
      } else {
        onStartChatWithPrompt?.(scenario.prompt);
      }
      return;
    }
    onStartChatWithPrompt?.(scenario.prompt);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-bg">
      {(onOpenMobileNav || (sidebarCollapsed && onExpandSidebar)) && (
        <WorkspaceShellHeader
          onOpenMobileNav={onOpenMobileNav}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={onExpandSidebar}
          sessionUnreadCount={sessionUnreadCount}
          className={cn(!(sidebarCollapsed && onExpandSidebar) && "md:hidden")}
        >
          <span className="text-section font-semibold text-fg md:hidden">云端电脑</span>
        </WorkspaceShellHeader>
      )}

      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-6 sm:px-8 sm:py-7">
        {/* 统一页头骨架：徽标 + 标题 + 操作按钮 */}
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {onBackToChat && (
              <IconButton
                aria-label="返回对话"
                title="返回对话"
                variant="ghost"
                size="sm"
                shape="square"
                onClick={onBackToChat}
              >
                <ArrowLeft size={16} />
              </IconButton>
            )}
            <span
              className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl sm:size-10"
              aria-hidden="true"
            >
              <Monitor size={19} strokeWidth={1.75} />
            </span>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-fg sm:text-2xl">云端电脑</h1>
              <p className="text-caption text-muted">专属持久化 Linux 云端沙箱与弹性算力环境</p>
            </div>
          </div>

          <Button
            variant="secondary"
            size="sm"
            disabled={loading || refreshing}
            onClick={() => void loadStatus(true)}
            className="h-9 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <RefreshCw
              size={13}
              className={cn("mr-1.5", refreshing && "animate-spin")}
              aria-hidden="true"
            />
            {refreshing ? "刷新中…" : "刷新状态"}
          </Button>
        </header>

        {error && (
          <Alert tone="danger">
            <div className="flex items-center justify-between gap-3">
              <span>{error}</span>
              <Button size="sm" variant="secondary" onClick={() => void loadStatus(true)}>
                重试
              </Button>
            </div>
          </Alert>
        )}

        {wakeNotice && (
          <Alert tone={wakeNotice.tone} data-testid="computer-wake-notice">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>{wakeNotice.message}</span>
              {wakeNotice.canWakeViaChat && onStartChatWithPrompt && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    onStartChatWithPrompt(
                      "请帮我唤醒云端电脑并检查当前工作区环境与文件目录。",
                    )
                  }
                >
                  发起对话唤醒
                </Button>
              )}
            </div>
          </Alert>
        )}

        {/* 个人云端沙箱实时状态卡（外 rounded-2xl，内 rounded-xl） */}
        <section
          aria-label="个人云端沙箱状态"
          data-testid="computer-sandbox-status-card"
          className="oc-surface-card rounded-2xl p-5"
        >
          {loading && !status ? (
            <div className="space-y-3">
              <Skeleton className="h-6 w-48 rounded-md" />
              <Skeleton className="h-4 w-full max-w-lg rounded-md" />
              <Skeleton className="h-16 w-full rounded-xl" />
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <span className="oc-icon-badge size-10 shrink-0 rounded-xl text-fg" aria-hidden="true">
                    <Monitor size={19} strokeWidth={1.75} />
                  </span>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-title font-semibold text-fg">个人云端 Linux 沙箱</h2>
                      <span
                        data-testid="computer-status-pill"
                        data-status={visual.state}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-caption font-medium",
                          visual.badgeClass,
                        )}
                      >
                        <StatusPill tone={visual.tone} variant="dot" decorative />
                        {visual.label}
                      </span>
                      {status?.ondemand && (
                        <span className="rounded-full bg-hover px-2 py-0.5 text-caption text-muted">
                          按需弹性算力
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-body text-muted">{visual.detail}</p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {canWake && (
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid="computer-wake-btn"
                      disabled={waking || loading}
                      onClick={() => void handleWakeSandbox()}
                      className="h-9 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                    >
                      {waking ? (
                        <Spinner size={14} className="mr-1.5" />
                      ) : (
                        <Power size={14} className="mr-1.5" aria-hidden="true" />
                      )}
                      {waking ? "唤醒中…" : "立即唤醒沙箱"}
                    </Button>
                  )}

                  {onOpenLibrary && (
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="computer-open-library-btn"
                      onClick={onOpenLibrary}
                      className="h-9 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                    >
                      <FolderOpen size={14} className="mr-1.5" aria-hidden="true" />
                      浏览工作区资料
                    </Button>
                  )}

                  {onStartChatWithPrompt && (
                    <Button
                      variant={canWake ? "secondary" : "primary"}
                      size="sm"
                      onClick={() =>
                        onStartChatWithPrompt(
                          "请检查我的云端电脑当前运行环境与工作目录文件列表，准备开始新任务。",
                        )
                      }
                      className="h-9 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                    >
                      <Terminal size={14} className="mr-1.5" aria-hidden="true" />
                      在终端中开始任务
                    </Button>
                  )}
                </div>
              </div>

              {/* 关键元信息结构化信息格 */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <div className="oc-surface-recessed flex items-center gap-2.5 rounded-xl px-3.5 py-2.5">
                  <Cpu size={15} className="shrink-0 text-muted" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-caption text-faint">容器镜像</p>
                    <p
                      className="truncate font-mono text-meta font-medium text-fg"
                      title={containerImage}
                    >
                      {containerImage}
                    </p>
                  </div>
                </div>

                <div className="oc-surface-recessed flex items-center gap-2.5 rounded-xl px-3.5 py-2.5">
                  <Clock size={15} className="shrink-0 text-muted" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-caption text-faint">运行态与上次启动</p>
                    <p className="truncate text-meta font-medium tabular-nums text-fg">
                      {visual.label} · {lastStartedLabel}
                    </p>
                  </div>
                </div>

                <div className="oc-surface-recessed flex items-center gap-2.5 rounded-xl px-3.5 py-2.5">
                  <HardDrive size={15} className="shrink-0 text-muted" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-caption text-faint">持久化空间</p>
                    <p className="truncate text-meta font-medium text-fg" title={workspaceLabel}>
                      {workspaceLabel}
                    </p>
                  </div>
                </div>
              </div>

              {/* 运行时预装标签 + 目录安全说明 */}
              <div className="flex flex-col gap-2.5 border-t border-border/60 pt-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-1.5" aria-label="预装运行时">
                  <span className="mr-1 text-caption text-faint">预装运行时</span>
                  {RUNTIME_TAGS.map((tag) => (
                    <span
                      key={tag}
                      className="rounded-md border border-border bg-bg px-2 py-0.5 font-mono text-caption text-muted"
                    >
                      {tag}
                    </span>
                  ))}
                </div>

                <p className="flex items-center gap-1.5 text-caption text-faint">
                  <ShieldCheck size={13} className="shrink-0 text-success" aria-hidden="true" />
                  <span>{workspaceLabel}独立卷安全隔离，跨会话持久化保存文件与环境</span>
                </p>
              </div>
            </div>
          )}
        </section>

        {/* 6 张场景化云电脑能力卡网格 */}
        <section aria-label="云端电脑应用场景">
          <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-title font-semibold text-fg">选择最适合当前任务的云端场景</h2>
              <p className="text-caption text-muted">
                点击任一能力卡片，直接进入对应工作台或带预设指令唤醒云端电脑执行
              </p>
            </div>
            <span className="inline-flex items-center gap-1 text-caption text-faint">
              <FolderLock size={13} aria-hidden="true" />
              单租户容器隔离
            </span>
          </div>

          <div
            data-testid="computer-scenarios-grid"
            className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
          >
            {scenarios.map((scenario) => (
              <button
                key={scenario.id}
                type="button"
                data-testid={`computer-scenario-${scenario.id}`}
                onClick={() => handleScenarioClick(scenario)}
                className="oc-surface-card oc-surface-card-hover group flex flex-col overflow-hidden rounded-2xl p-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ScenarioMonitorMock kind={scenario.id} previewDomain={previewDomainLabel} />

                <div className="mt-3.5 flex flex-1 flex-col justify-between gap-3">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-section font-semibold text-fg">{scenario.title}</h3>
                      <ArrowUpRight
                        size={14}
                        className="shrink-0 text-faint transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-fg"
                        aria-hidden="true"
                      />
                    </div>
                    <p className="mt-1 line-clamp-2 text-meta leading-relaxed text-muted">
                      {scenario.description}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {scenario.badges.map((badge) => (
                      <span
                        key={badge}
                        className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-bg/80 px-2 py-0.5 font-mono text-caption text-muted"
                      >
                        {badge === sitesDomainBadge && (
                          <Globe size={10} className="text-accent" aria-hidden="true" />
                        )}
                        {badge}
                      </span>
                    ))}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

export default ComputerStatusView;
