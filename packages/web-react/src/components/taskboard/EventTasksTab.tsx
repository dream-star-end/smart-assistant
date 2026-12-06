import {
  AlertTriangle,
  ArrowRight,
  BellRing,
  Bot,
  Check,
  Code2,
  Copy,
  ExternalLink,
  GitBranch,
  History,
  Link2,
  MessageSquarePlus,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  Trash2,
  Webhook,
  X,
  Zap,
} from "lucide-react";
import { type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type { RuntimePluginAccount } from "../../lib/connectors";
import type { Ticket } from "../../lib/taskboard";
import type { AuthSession, MarketplaceMyAgent, WebhookItem } from "../../lib/types";
import { cn } from "../../lib/utils";
import { type WebhookLogEntry, webhooksLogsApi } from "../../lib/webhooksLogsApi";
import { KnowledgePlanetAutomationPanel } from "../settings/KnowledgePlanetAutomationPanel";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  StatusDot,
  Switch,
  Textarea,
  TimeAgo,
  useConfirm,
  useToast,
} from "../ui";
import {
  type WebhookAgentOption,
  WebhookFormModal,
  type WebhookFormSeed,
  webhookDeliverLabel,
  webhookNeedsSignature,
} from "./WebhookFormModal";
import { humanizeTicketStatus } from "./fourColumnModel";

export const fullWebhookUrl = (wh: WebhookItem): string =>
  (typeof window !== "undefined" ? window.location.origin : "") + (wh.ingressPath || wh.endpoint);

const DEFAULT_AGENT_OPTIONS: ReadonlyArray<WebhookAgentOption> = [{ id: "main", name: "全能助手" }];

const EVENT_CHAT_PROMPT = `我想创建一个事件/Webhook 触发器，请你帮我用自然语言编排并确认：

1. 问清楚触发来源（When）：例如 GitHub 推送、监控告警、iOS 快捷指令、n8n 或其他外部系统的 JSON 推送。
2. 问清楚执行动作（Then）：收到事件后需要你提取哪些字段、分析整理什么内容、推送到哪里。
3. 确认后告诉我推荐的触发器配置和指令模板。

我想接入的事件场景：【例如：当线上服务触发告警 Webhook 时，自动归类原因并推送排查建议给我】`;

interface WebhookTemplateItem {
  id: string;
  title: string;
  sourceTag: string;
  description: string;
  icon: typeof GitBranch;
  kind: "seed" | "chat";
  seed?: WebhookFormSeed;
}

const WEBHOOK_TEMPLATES: ReadonlyArray<WebhookTemplateItem> = [
  {
    id: "github-push",
    title: "GitHub 代码推送 / PR 通知",
    sourceTag: "GitHub Webhook",
    description: "代码推送或 Pull Request 触发时，自动汇总改动仓库、分支与提交摘要。",
    icon: GitBranch,
    kind: "seed",
    seed: {
      label: "GitHub 代码推送总结",
      description: "接收 GitHub push / PR 事件并输出简明变更摘要",
      prompt: `收到 GitHub 代码推送事件：
- 仓库：{{repository.full_name}}
- 分支：{{ref}}
- 推送人：{{pusher.name}}
- 提交数：{{commits.length}}

请用简洁要点总结本次推送的主要变更，并指出值得关注的风险或待办。`,
      deliver: "webchat",
      requireSignature: true,
    },
  },
  {
    id: "monitor-alert",
    title: "监控告警 / 服务异常响应",
    sourceTag: "告警回调",
    description: "监控系统发出异常 Webhook 时，自动分析告警级别与根因并给排查建议。",
    icon: BellRing,
    kind: "seed",
    seed: {
      label: "监控告警自动响应",
      description: "接收监控告警 JSON 并快速输出排查建议",
      prompt: `收到服务监控告警：
- 服务：{{service}}
- 级别：{{level}}
- 详情：{{message}}

请快速判断告警严重程度、列举最可能的 2-3 个根因，并给出优先排查步骤。`,
      deliver: "webchat",
      requireSignature: false,
    },
  },
  {
    id: "generic-json",
    title: "通用 JSON 推送 / 快捷指令",
    sourceTag: "iOS 快捷指令 / n8n",
    description: "任意脚本、iOS 快捷指令或自动化流程 POST 一段 JSON 即可驱动智能体。",
    icon: Send,
    kind: "seed",
    seed: {
      label: "通用事件推送处理",
      description: "兼容 iOS 快捷指令、n8n 与自定义脚本的通用 JSON Webhook",
      prompt: `收到外部推送事件：
- 标题：{{title}}
- 内容：{{content}}

请根据以上内容提炼核心信息，给出清晰结论或下一步行动建议。`,
      deliver: "webchat",
      requireSignature: false,
    },
  },
  {
    id: "natural-event",
    title: "对话编排触发器",
    sourceTag: "自然语言配置",
    description: "用日常白话说明接入来源与处理要求，在对话中一步梳理出触发方案。",
    icon: MessageSquarePlus,
    kind: "chat",
  },
];

function shortWebhookName(wh: WebhookItem): string {
  const raw = (wh.label || wh.id).trim();
  return raw.length > 28 ? `${raw.slice(0, 28)}…` : raw;
}

/** 根据指令里的 `{{a.b}}` 变量生成一份易读的默认测试 JSON。 */
function buildSamplePayload(wh: WebhookItem): Record<string, unknown> {
  const matches = Array.from(wh.prompt.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g));
  if (matches.length === 0) {
    return {
      event: "test",
      title: "测试事件通知",
      content: "来自 OpenClaude 控制台的一次测试触发",
    };
  }
  const root: Record<string, unknown> = {};
  for (const m of matches) {
    const rawPath = m[1];
    if (!rawPath) continue;
    const parts = rawPath.split(".").filter(Boolean);
    if (parts.length === 0) continue;
    // 特判常见数组长度字段如 commits.length
    if (parts.length === 2 && parts[0] === "commits" && parts[1] === "length") {
      root.commits = [{ message: "feat: 示例提交" }];
      continue;
    }
    let cursor = root;
    for (let i = 0; i < parts.length; i += 1) {
      const key = parts[i];
      if (!key) continue;
      if (i === parts.length - 1) {
        if (cursor[key] === undefined) {
          cursor[key] = sampleValueForKey(key);
        }
      } else {
        if (typeof cursor[key] !== "object" || cursor[key] === null || Array.isArray(cursor[key])) {
          cursor[key] = {};
        }
        cursor = cursor[key] as Record<string, unknown>;
      }
    }
  }
  return root;
}

function sampleValueForKey(key: string): string {
  switch (key) {
    case "full_name":
      return "acme/openclaude-demo";
    case "ref":
      return "refs/heads/main";
    case "name":
      return "alice";
    case "service":
      return "api-gateway";
    case "level":
      return "critical";
    case "message":
      return "HTTP 5xx 错误率超过 5%";
    case "title":
      return "示例推送标题";
    case "content":
      return "这是一条来自外部系统的测试内容";
    default:
      return `示例_${key}`;
  }
}

function buildWebhookCurl(wh: WebhookItem, url: string): string {
  const sampleJson = JSON.stringify(buildSamplePayload(wh));
  const needsSig = webhookNeedsSignature(wh);
  const lines = [`curl -X POST "${url}" \\`, `  -H "Content-Type: application/json" \\`];
  if (needsSig) {
    lines.push(`  -H "X-Webhook-Secret: <your-webhook-secret>" \\`);
  }
  lines.push(`  -d '${sampleJson.replace(/'/g, "'\\''")}'`);
  return lines.join("\n");
}

function formatWebhookDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
}

type WebhookLogsState = {
  loading: boolean;
  error: string | null;
  items: WebhookLogEntry[] | null;
};

export interface EventTasksTabProps {
  auth: AuthSession;
  webhookTickets?: readonly Ticket[];
  createNonce?: number;
  onOpenTicket?: (ticket: Ticket) => void;
  onOpenSession?: (sessionId: string) => void;
  onAskInChat?: (text: string) => void;
  onOpenPlugins?: () => void;
  onActiveCountChange?: (count: number) => void;
}

export function EventTasksTab({
  auth,
  webhookTickets = [],
  createNonce = 0,
  onOpenTicket,
  onOpenSession,
  onAskInChat,
  onOpenPlugins,
  onActiveCountChange,
}: EventTasksTabProps) {
  const [webhooks, setWebhooks] = useState<WebhookItem[] | null>(null);
  const [pluginAccounts, setPluginAccounts] = useState<RuntimePluginAccount[]>([]);
  const [agents, setAgents] = useState<WebhookAgentOption[]>([...DEFAULT_AGENT_OPTIONS]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [pendingIds, setPendingIds] = useState<string[]>([]);
  const [testingIds, setTestingIds] = useState<string[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedCurlId, setCopiedCurlId] = useState<string | null>(null);
  const [copiedCreatedSecret, setCopiedCreatedSecret] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [createdSecret, setCreatedSecret] = useState<{ id: string; secret: string } | null>(null);
  const [expandedExampleId, setExpandedExampleId] = useState<string | null>(null);
  const [expandedLogsId, setExpandedLogsId] = useState<string | null>(null);
  const [logsById, setLogsById] = useState<Record<string, WebhookLogsState>>({});
  const [customJsonMap, setCustomJsonMap] = useState<Record<string, string>>({});
  const [customJsonErrMap, setCustomJsonErrMap] = useState<Record<string, string | null>>({});
  const [expandedAccountId, setExpandedAccountId] = useState<string | null>(null);
  const [modalState, setModalState] = useState<{
    open: boolean;
    webhook?: WebhookItem;
    seed?: WebhookFormSeed | null;
    nonce: number;
  }>({ open: false, nonce: 0 });

  const [confirmDialog, confirmDialogEl] = useConfirm();
  const toast = useToast();
  const mounted = useRef(true);
  const epoch = useRef(0);
  const lastCreateNonce = useRef(createNonce);
  const copyTimers = useRef<{
    url: ReturnType<typeof setTimeout> | null;
    curl: ReturnType<typeof setTimeout> | null;
  }>({
    url: null,
    curl: null,
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (copyTimers.current.url) clearTimeout(copyTimers.current.url);
      if (copyTimers.current.curl) clearTimeout(copyTimers.current.curl);
    };
  }, []);

  const commitWebhooks = useCallback((next: SetStateAction<WebhookItem[] | null>) => {
    epoch.current += 1;
    setWebhooks(next);
  }, []);

  useEffect(() => {
    void reloadTick;
    let alive = true;
    setLoading(true);
    setErr(null);

    Promise.all([
      api.listWebhooks(auth).catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载 Webhook 触发器失败"));
        return null;
      }),
      api
        .getPluginManagement(auth)
        .then((res) => res.accounts ?? [])
        .catch(() => [] as RuntimePluginAccount[]),
      api
        .listMyAgents(auth)
        .then((rows: MarketplaceMyAgent[]) =>
          rows.map((row) => ({
            id: row.id,
            name: row.name || row.id,
          })),
        )
        .catch(() => [] as WebhookAgentOption[]),
    ])
      .then(([webhookList, accounts, agentList]) => {
        if (!alive) return;
        if (webhookList !== null) commitWebhooks(webhookList);
        setPluginAccounts(accounts);
        if (agentList.length > 0) {
          setAgents(agentList);
        } else {
          setAgents([...DEFAULT_AGENT_OPTIONS]);
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [auth, commitWebhooks, reloadTick]);

  const eventPluginAccounts = useMemo(
    () =>
      pluginAccounts.filter(
        (acc) => acc.provider === "knowledge_planet" && acc.status === "active",
      ),
    [pluginAccounts],
  );

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of agents) {
      map.set(item.id, item.name);
    }
    if (!map.has("main")) map.set("main", "全能助手");
    return map;
  }, [agents]);

  const activeEventRuleCount = useMemo(() => {
    const enabledWebhooks = (webhooks ?? []).filter((w) => w.enabled !== false).length;
    return enabledWebhooks + eventPluginAccounts.length;
  }, [eventPluginAccounts.length, webhooks]);

  useEffect(() => {
    if (!loading) {
      onActiveCountChange?.(activeEventRuleCount);
    }
  }, [activeEventRuleCount, loading, onActiveCountChange]);

  const openCreateModal = useCallback((seed?: WebhookFormSeed | null) => {
    setModalState((cur) => ({
      open: true,
      webhook: undefined,
      seed: seed ?? null,
      nonce: cur.nonce + 1,
    }));
  }, []);

  const openEditModal = useCallback((webhook: WebhookItem) => {
    setModalState((cur) => ({
      open: true,
      webhook,
      seed: null,
      nonce: cur.nonce + 1,
    }));
  }, []);

  useEffect(() => {
    if (createNonce > lastCreateNonce.current) {
      lastCreateNonce.current = createNonce;
      openCreateModal(null);
    }
  }, [createNonce, openCreateModal]);

  const reconcile = useCallback(async () => {
    const ticket = (epoch.current += 1);
    try {
      const fresh = await api.listWebhooks(auth);
      if (mounted.current && epoch.current === ticket) setWebhooks(fresh);
    } catch {
      // 后台静默对账
    }
  }, [auth]);

  const markPending = useCallback((id: string, on: boolean) => {
    setPendingIds((cur) =>
      on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id),
    );
  }, []);

  const markTesting = useCallback((id: string, on: boolean) => {
    setTestingIds((cur) =>
      on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id),
    );
  }, []);

  const upsertWebhook = useCallback(
    (item: WebhookItem) => {
      commitWebhooks((cur) => {
        if (!cur) return [item];
        const exists = cur.some((w) => w.id === item.id);
        return exists
          ? cur.map((w) =>
              w.id === item.id
                ? {
                    ...item,
                    ...(item.ingressPath === undefined && w.ingressPath !== undefined
                      ? { ingressPath: w.ingressPath }
                      : {}),
                  }
                : w,
            )
          : [item, ...cur];
      });
    },
    [commitWebhooks],
  );

  const loadWebhookLogs = useCallback(
    async (id: string) => {
      setLogsById((cur) => ({
        ...cur,
        [id]: { loading: true, error: null, items: cur[id]?.items ?? null },
      }));
      try {
        const items = await webhooksLogsApi.listWebhookLogs(auth, id);
        if (!mounted.current) return;
        setLogsById((cur) => ({
          ...cur,
          [id]: { loading: false, error: null, items },
        }));
      } catch (e) {
        if (!mounted.current) return;
        setLogsById((cur) => ({
          ...cur,
          [id]: {
            loading: false,
            error: apiErrorMessage(e, "加载触发日志失败"),
            items: cur[id]?.items ?? null,
          },
        }));
      }
    },
    [auth],
  );

  const toggleLogsPanel = useCallback(
    (whId: string) => {
      setExpandedLogsId((cur) => {
        const next = cur === whId ? null : whId;
        if (next) void loadWebhookLogs(whId);
        return next;
      });
    },
    [loadWebhookLogs],
  );

  const patchWebhook = useCallback(
    (id: string, patch: Partial<WebhookItem>) => {
      commitWebhooks((cur) => cur?.map((w) => (w.id === id ? { ...w, ...patch } : w)) ?? cur);
    },
    [commitWebhooks],
  );

  const handleCopyUrl = useCallback(
    async (wh: WebhookItem) => {
      const url = fullWebhookUrl(wh);
      try {
        await navigator.clipboard.writeText(url);
        setCopiedId(wh.id);
        toast("已复制回调链接", "success");
        if (copyTimers.current.url) clearTimeout(copyTimers.current.url);
        copyTimers.current.url = setTimeout(() => {
          if (mounted.current) setCopiedId((cur) => (cur === wh.id ? null : cur));
        }, 1600);
      } catch {
        toast("复制失败，请手动选中链接复制", "error");
      }
    },
    [toast],
  );

  const handleCopyCurl = useCallback(
    async (wh: WebhookItem) => {
      const snippet = buildWebhookCurl(wh, fullWebhookUrl(wh));
      try {
        await navigator.clipboard.writeText(snippet);
        setCopiedCurlId(wh.id);
        toast(
          webhookNeedsSignature(wh)
            ? "已复制 curl 示例（请自行替换 <your-webhook-secret> 占位符）"
            : "已复制 curl 示例",
          "success",
        );
        if (copyTimers.current.curl) clearTimeout(copyTimers.current.curl);
        copyTimers.current.curl = setTimeout(() => {
          if (mounted.current) setCopiedCurlId((cur) => (cur === wh.id ? null : cur));
        }, 1600);
      } catch {
        toast("复制失败，请手动选中复制", "error");
      }
    },
    [toast],
  );

  const handleCopyCreatedSecret = useCallback(async () => {
    if (!createdSecret?.secret) return;
    try {
      await navigator.clipboard.writeText(createdSecret.secret);
      setCopiedCreatedSecret(true);
      toast("已复制签名密钥，请妥善保存", "success");
    } catch {
      toast("复制失败，请在编辑弹窗中重置密钥后复制", "error");
    }
  }, [createdSecret, toast]);

  const handleToggle = useCallback(
    async (wh: WebhookItem) => {
      const next = wh.enabled === false;
      const name = shortWebhookName(wh);
      markPending(wh.id, true);
      patchWebhook(wh.id, { enabled: next });
      try {
        const updated = await api.updateWebhook(auth, wh.id, { enabled: next });
        if (updated) upsertWebhook(updated);
        toast(next ? `已启用「${name}」` : `已暂停「${name}」`, "success");
      } catch (e) {
        patchWebhook(wh.id, { enabled: wh.enabled });
        toast(apiErrorMessage(e, "更新触发器状态失败"), "error");
      } finally {
        if (mounted.current) markPending(wh.id, false);
      }
    },
    [auth, markPending, patchWebhook, toast, upsertWebhook],
  );

  const handleTest = useCallback(
    async (wh: WebhookItem, customPayload?: unknown) => {
      if (testingIds.includes(wh.id)) return;
      const name = shortWebhookName(wh);
      markTesting(wh.id, true);
      try {
        const res = await api.testWebhook(auth, wh.id, customPayload);
        if (res.webhook) {
          upsertWebhook(res.webhook);
        } else {
          patchWebhook(wh.id, {
            lastFiredAt: Date.now(),
            lastStatus: "ok",
            lastError: undefined,
            fireCount: (wh.fireCount ?? 0) + 1,
          });
        }
        toast(`已向「${name}」发送测试事件`, "success");
        if (expandedLogsId === wh.id) {
          void loadWebhookLogs(wh.id);
        }
      } catch (e) {
        toast(apiErrorMessage(e, "发送测试事件失败"), "error");
      } finally {
        if (mounted.current) markTesting(wh.id, false);
      }
    },
    [auth, expandedLogsId, loadWebhookLogs, markTesting, patchWebhook, testingIds, toast, upsertWebhook],
  );

  const handleCustomTest = useCallback(
    async (wh: WebhookItem) => {
      const raw = (customJsonMap[wh.id] ?? JSON.stringify(buildSamplePayload(wh), null, 2)).trim();
      let parsed: unknown;
      try {
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        setCustomJsonErrMap((cur) => ({ ...cur, [wh.id]: "JSON 格式有误，请检查括号与引号" }));
        return;
      }
      setCustomJsonErrMap((cur) => ({ ...cur, [wh.id]: null }));
      await handleTest(wh, parsed);
    },
    [customJsonMap, handleTest],
  );

  const handleDelete = useCallback(
    async (wh: WebhookItem) => {
      const name = shortWebhookName(wh);
      const ok = await confirmDialog({
        title: `删除触发器「${name}」？`,
        body: "删除后对应的回调链接将立即失效，外部系统推送的事件不再触发智能体。",
        confirmText: "删除",
        danger: true,
      });
      if (!ok) return;
      markPending(wh.id, true);
      try {
        await api.deleteWebhook(auth, wh.id);
        commitWebhooks((cur) => cur?.filter((w) => w.id !== wh.id) ?? cur);
        setModalState((cur) =>
          cur.webhook?.id === wh.id ? { open: false, nonce: cur.nonce } : cur,
        );
        setHighlightedId((cur) => (cur === wh.id ? null : cur));
        setExpandedExampleId((cur) => (cur === wh.id ? null : cur));
        toast(`已删除「${name}」`, "success");
      } catch (e) {
        toast(apiErrorMessage(e, "删除触发器失败"), "error");
      } finally {
        if (mounted.current) markPending(wh.id, false);
      }
    },
    [auth, commitWebhooks, confirmDialog, markPending, toast],
  );

  const handleSaved = useCallback(
    (saved: WebhookItem, isEdit: boolean) => {
      setModalState((cur) => ({ open: false, nonce: cur.nonce }));
      upsertWebhook(saved);
      if (isEdit) {
        toast("已保存触发器修改", "success");
      } else {
        setHighlightedId(saved.id);
        setCopiedCreatedSecret(false);
        setCreatedSecret(saved.secret ? { id: saved.id, secret: saved.secret } : null);
        toast("已创建 Webhook 触发器，可直接复制回调链接使用", "success");
      }
      void reconcile();
    },
    [reconcile, toast, upsertWebhook],
  );

  const handleSecretRotated = useCallback(
    (updated: WebhookItem) => {
      upsertWebhook(updated);
      setModalState((cur) => (cur.webhook?.id === updated.id ? { ...cur, webhook: updated } : cur));
    },
    [upsertWebhook],
  );

  const handleTemplateSelect = (tpl: WebhookTemplateItem) => {
    if (tpl.kind === "chat") {
      if (onAskInChat) {
        onAskInChat(EVENT_CHAT_PROMPT);
      } else {
        openCreateModal(null);
      }
      return;
    }
    openCreateModal(tpl.seed ?? null);
  };

  const toggleExamplePanel = (wh: WebhookItem) => {
    setExpandedExampleId((cur) => {
      const next = cur === wh.id ? null : wh.id;
      if (next && customJsonMap[wh.id] === undefined) {
        setCustomJsonMap((prev) => ({
          ...prev,
          [wh.id]: JSON.stringify(buildSamplePayload(wh), null, 2),
        }));
      }
      return next;
    });
  };

  const webhookList = webhooks ?? [];
  const highlightedWebhook = highlightedId
    ? (webhookList.find((w) => w.id === highlightedId) ?? null)
    : null;

  return (
    <div
      data-testid="event-tasks-tab"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-6 pt-3 sm:px-6"
    >
      {confirmDialogEl}
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        {err && webhooks === null && (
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

        {/* 1. Webhook 触发器（核心板块，首屏可见） */}
        <section aria-label="Webhook 触发器" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-section font-semibold tracking-tight text-fg">Webhook 触发器</h2>
              <p className="mt-0.5 text-caption text-muted">
                为外部系统生成专属回调地址，收到 JSON 推送后自动唤醒智能体执行指令。
              </p>
            </div>
            {webhookList.length > 0 && (
              <span className="text-caption tabular-nums text-faint">
                共 {webhookList.length} 个 · {webhookList.filter((w) => w.enabled !== false).length}{" "}
                个监听中
              </span>
            )}
          </div>

          {/* 新建成功后的快速复制引导条 */}
          {highlightedWebhook && (
            <div
              data-testid="webhook-created-banner"
              className="flex flex-col gap-2.5 rounded-xl border border-accent/35 bg-accent-soft/60 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 flex-1">
                <div className="text-body font-semibold text-fg">
                  触发器「{highlightedWebhook.label || highlightedWebhook.id}」已就绪
                </div>
                <p className="mt-0.5 truncate font-mono text-caption text-muted">
                  {fullWebhookUrl(highlightedWebhook)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="accent"
                  data-testid="webhook-created-copy-url"
                  onClick={() => void handleCopyUrl(highlightedWebhook)}
                  className="gap-1.5 [@media(hover:none)]:min-h-11"
                >
                  {copiedId === highlightedWebhook.id ? (
                    <>
                      <Check size={13} aria-hidden="true" />
                      已复制链接
                    </>
                  ) : (
                    <>
                      <Copy size={13} aria-hidden="true" />
                      复制回调链接
                    </>
                  )}
                </Button>
                {createdSecret?.id === highlightedWebhook.id &&
                  webhookNeedsSignature(highlightedWebhook) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      data-testid="webhook-created-copy-secret"
                      onClick={() => void handleCopyCreatedSecret()}
                      className="gap-1.5 [@media(hover:none)]:min-h-11"
                    >
                      {copiedCreatedSecret ? (
                        <>
                          <Check size={13} aria-hidden="true" />
                          已复制密钥
                        </>
                      ) : (
                        <>
                          <Copy size={13} aria-hidden="true" />
                          复制签名密钥
                        </>
                      )}
                    </Button>
                  )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="关闭提示"
                  onClick={() => {
                    setHighlightedId(null);
                    setCreatedSecret(null);
                    setCopiedCreatedSecret(false);
                  }}
                  className="size-8 p-0 text-muted hover:text-fg max-sm:min-h-11 max-sm:min-w-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              </div>
            </div>
          )}

          {loading && webhooks === null ? (
            <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
              {[0, 1].map((i) => (
                <div
                  key={i}
                  className="h-44 animate-pulse rounded-xl border border-border bg-surface/80"
                />
              ))}
            </div>
          ) : webhookList.length === 0 ? (
            <div className="flex flex-col gap-4">
              <div
                data-testid="webhook-empty"
                className="oc-surface-card rounded-2xl p-6 text-center"
              >
                <EmptyState
                  icon={Webhook}
                  title="还没有 Webhook 触发器"
                  hint="创建一个专属回调链接，将 GitHub、监控告警、iOS 快捷指令或 n8n 的事件实时交给智能体处理。"
                  action={
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      data-testid="webhook-empty-create"
                      onClick={() => openCreateModal(null)}
                    >
                      <Plus size={14} aria-hidden="true" />
                      新建 Webhook 触发器
                    </Button>
                  }
                />
              </div>

              <WebhookTemplateStrip onSelect={handleTemplateSelect} />
            </div>
          ) : (
            <>
              <ul
                data-testid="webhook-list-grid"
                className="grid grid-cols-1 gap-3.5 lg:grid-cols-2"
              >
                {webhookList.map((wh) => {
                  const enabled = wh.enabled !== false;
                  const title = wh.label || wh.id;
                  const name = shortWebhookName(wh);
                  const url = fullWebhookUrl(wh);
                  const needsSig = webhookNeedsSignature(wh);
                  const busy = pendingIds.includes(wh.id);
                  const testing = testingIds.includes(wh.id);
                  const isHighlighted = highlightedId === wh.id;
                  const exampleOpen = expandedExampleId === wh.id;
                  const logsOpen = expandedLogsId === wh.id;
                  const logsState = logsById[wh.id];
                  const agentLabel = agentNameById.get(wh.agent) ?? wh.agent;
                  const fireCount = wh.fireCount ?? 0;

                  return (
                    <li
                      key={wh.id}
                      data-webhook-card={wh.id}
                      className={cn(
                        "oc-surface-card oc-surface-card-hover flex flex-col gap-3 rounded-xl p-4 transition-shadow",
                        isHighlighted && "border-accent/45 ring-2 ring-accent/30",
                      )}
                    >
                      {/* 顶部：图标 + 标题 + 启停开关 */}
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 flex-1 items-start gap-3">
                          <span
                            aria-hidden="true"
                            className={cn(
                              "oc-icon-badge mt-0.5 size-9 shrink-0 rounded-lg",
                              enabled ? "oc-icon-badge-accent" : "",
                            )}
                          >
                            <Webhook size={16} strokeWidth={1.75} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <span
                                className={cn(
                                  "truncate text-section font-semibold tracking-tight",
                                  enabled ? "text-fg" : "text-muted",
                                )}
                              >
                                {title}
                              </span>
                            </div>

                            {/* 状态行：监听中/已暂停 + 安全模式 + 智能体 + 通知方式 */}
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-caption">
                              <span
                                data-webhook-status={enabled ? "active" : "paused"}
                                className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-0.5 font-medium text-muted"
                              >
                                <StatusDot tone={enabled ? "success" : "neutral"} />
                                <span>{enabled ? "监听中" : "已暂停"}</span>
                              </span>

                              <Badge tone={needsSig ? "accent" : "neutral"} size="sm">
                                {needsSig ? (
                                  <span className="inline-flex items-center gap-1">
                                    <ShieldCheck size={11} aria-hidden="true" />
                                    签名校验
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1">
                                    <Link2 size={11} aria-hidden="true" />
                                    专属链接
                                  </span>
                                )}
                              </Badge>

                              <span className="inline-flex items-center gap-1 rounded-md bg-hover px-2 py-0.5 font-medium text-muted">
                                <Bot size={11} aria-hidden="true" className="text-faint" />
                                {agentLabel}
                              </span>

                              <span className="inline-flex items-center rounded-md bg-hover px-2 py-0.5 font-medium text-muted">
                                {webhookDeliverLabel(wh.deliver)}
                              </span>
                            </div>
                          </div>
                        </div>

                        <Switch
                          checked={enabled}
                          disabled={busy}
                          onCheckedChange={() => void handleToggle(wh)}
                          aria-label={`启用「${name}」`}
                        />
                      </div>

                      {/* 回调 URL 展示行 */}
                      <div className="oc-surface-recessed flex items-center gap-2 rounded-lg px-2.5 py-1.5">
                        <span
                          title={url}
                          data-testid={`webhook-url-${wh.id}`}
                          className="min-w-0 flex-1 truncate font-mono text-caption text-muted select-all"
                        >
                          {url}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`webhook-copy-url-${wh.id}`}
                          onClick={() => void handleCopyUrl(wh)}
                          className="h-7 shrink-0 gap-1 rounded-md px-2 text-caption text-fg hover:bg-surface max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                        >
                          {copiedId === wh.id ? (
                            <>
                              <Check size={12} className="text-success" aria-hidden="true" />
                              已复制
                            </>
                          ) : (
                            <>
                              <Copy size={12} aria-hidden="true" />
                              复制链接
                            </>
                          )}
                        </Button>
                      </div>

                      {/* 指令摘要 */}
                      <p className="line-clamp-2 text-meta leading-relaxed text-muted">
                        {wh.prompt}
                      </p>

                      {/* 运行元数据 */}
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-faint tabular-nums">
                        <span>触发 {fireCount} 次</span>
                        <span>
                          {wh.lastFiredAt ? (
                            <>
                              上次触发 <TimeAgo value={wh.lastFiredAt} />
                            </>
                          ) : (
                            "尚未触发"
                          )}
                        </span>
                        {wh.lastStatus === "error" && (
                          <span
                            title={wh.lastError || "上次执行异常"}
                            className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-danger-soft px-2 py-0.5 font-medium text-danger"
                          >
                            <AlertTriangle size={11} className="shrink-0" aria-hidden="true" />
                            <span className="truncate">
                              {wh.lastError ? `失败：${wh.lastError}` : "上次执行失败"}
                            </span>
                          </span>
                        )}
                      </div>

                      {/* 展开的接入示例 & 自定义 JSON 测试面板 */}
                      {exampleOpen && (
                        <div
                          data-testid={`webhook-example-panel-${wh.id}`}
                          className="oc-surface-recessed flex flex-col gap-3 rounded-xl p-3"
                        >
                          <div className="flex flex-col gap-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-caption font-semibold text-fg">
                                cURL 接入示例
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                data-testid={`webhook-copy-curl-${wh.id}`}
                                onClick={() => void handleCopyCurl(wh)}
                                className="h-7 gap-1 px-2 text-caption text-muted hover:text-fg max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                              >
                                {copiedCurlId === wh.id ? (
                                  <>
                                    <Check size={12} className="text-success" aria-hidden="true" />
                                    已复制
                                  </>
                                ) : (
                                  <>
                                    <Copy size={12} aria-hidden="true" />
                                    复制命令
                                  </>
                                )}
                              </Button>
                            </div>
                            <pre className="overflow-x-auto rounded-lg border border-border/70 bg-surface p-2.5 font-mono text-caption leading-relaxed text-fg">
                              <code>{buildWebhookCurl(wh, url)}</code>
                            </pre>
                            {needsSig && (
                              <p className="text-caption text-muted">
                                示例默认使用{" "}
                                <code className="font-mono">&lt;your-webhook-secret&gt;</code>{" "}
                                占位符，请替换为创建或重置时保存的密钥；支持{" "}
                                <code className="font-mono">X-Webhook-Secret</code> 或 GitHub
                                风格的{" "}
                                <code className="font-mono">
                                  X-Hub-Signature-256: sha256=&lt;hmac&gt;
                                </code>
                                。
                              </p>
                            )}
                          </div>

                          <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-caption font-semibold text-fg">
                                自定义测试 JSON
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                data-testid={`webhook-custom-test-send-${wh.id}`}
                                loading={testing}
                                disabled={testing || busy}
                                onClick={() => void handleCustomTest(wh)}
                                className="h-7 gap-1 px-2.5 text-caption max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                              >
                                <Play size={11} aria-hidden="true" />
                                发送此 JSON
                              </Button>
                            </div>
                            <Textarea
                              aria-label={`「${name}」测试 JSON`}
                              data-testid={`webhook-custom-json-${wh.id}`}
                              rows={3}
                              value={
                                customJsonMap[wh.id] ??
                                JSON.stringify(buildSamplePayload(wh), null, 2)
                              }
                              onChange={(e) => {
                                setCustomJsonMap((cur) => ({ ...cur, [wh.id]: e.target.value }));
                                setCustomJsonErrMap((cur) => ({ ...cur, [wh.id]: null }));
                              }}
                              className="font-mono text-caption md:text-caption"
                            />
                            {customJsonErrMap[wh.id] && (
                              <p className="text-caption text-danger">{customJsonErrMap[wh.id]}</p>
                            )}
                          </div>
                        </div>
                      )}

                      {/* 展开的触发日志面板（最近 20 条调用明细） */}
                      {logsOpen && (
                        <div
                          data-testid={`webhook-logs-panel-${wh.id}`}
                          className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-caption font-semibold text-fg">
                              最近触发日志（最多保留 20 条）
                            </span>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={logsState?.loading}
                              data-testid={`webhook-logs-refresh-${wh.id}`}
                              onClick={() => void loadWebhookLogs(wh.id)}
                              className="h-7 gap-1 px-2 text-caption text-muted hover:text-fg max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                            >
                              <RefreshCw
                                size={11}
                                className={logsState?.loading ? "animate-spin" : undefined}
                                aria-hidden="true"
                              />
                              刷新
                            </Button>
                          </div>

                          {logsState?.loading && !logsState.items ? (
                            <p className="py-2 text-caption text-muted">正在加载触发日志…</p>
                          ) : logsState?.error ? (
                            <div className="flex items-center justify-between gap-2 rounded-lg bg-danger-soft/70 px-2.5 py-2 text-caption text-danger">
                              <span>{logsState.error}</span>
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                onClick={() => void loadWebhookLogs(wh.id)}
                              >
                                重试
                              </Button>
                            </div>
                          ) : !logsState?.items || logsState.items.length === 0 ? (
                            <p className="py-1 text-caption text-muted">
                              暂无触发记录，可点击「测试触发」验证回调与执行效果。
                            </p>
                          ) : (
                            <ul className="flex max-h-64 flex-col gap-2 overflow-y-auto pr-0.5">
                              {logsState.items.map((entry) => (
                                <li
                                  key={entry.id}
                                  data-testid={`webhook-log-item-${entry.id}`}
                                  className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-surface px-2.5 py-2"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-caption">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <Badge
                                        tone={entry.status === "ok" ? "success" : "danger"}
                                        size="sm"
                                      >
                                        {entry.status === "ok" ? "成功" : "失败"}
                                      </Badge>
                                      {entry.isTest && (
                                        <Badge tone="neutral" size="sm">
                                          测试
                                        </Badge>
                                      )}
                                      <span className="tabular-nums text-faint">
                                        <TimeAgo value={entry.timestamp} />
                                      </span>
                                      <span className="tabular-nums text-faint">
                                        · {formatWebhookDuration(entry.durationMs)}
                                      </span>
                                    </div>
                                    {entry.sessionId && onOpenSession && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        data-testid={`webhook-log-session-${entry.id}`}
                                        onClick={() => onOpenSession(entry.sessionId!)}
                                        className="h-6 gap-1 px-1.5 text-caption text-accent hover:text-accent max-sm:min-h-11 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                                      >
                                        <ExternalLink size={11} aria-hidden="true" />
                                        查看会话
                                      </Button>
                                    )}
                                  </div>
                                  {entry.payloadSummary && (
                                    <p className="line-clamp-2 break-all rounded bg-hover/65 px-2 py-1 font-mono text-caption text-muted">
                                      {entry.payloadSummary}
                                    </p>
                                  )}
                                  {entry.error && (
                                    <p className="text-caption text-danger">
                                      错误：{entry.error}
                                    </p>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}

                      {/* 底部操作条 */}
                      <div className="mt-auto flex flex-wrap items-center justify-between gap-1.5 border-t border-border/60 pt-3">
                        <div className="flex flex-wrap items-center gap-1">
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            loading={testing}
                            disabled={testing || busy}
                            data-testid={`webhook-test-${wh.id}`}
                            aria-label={`测试触发「${name}」`}
                            onClick={() => void handleTest(wh)}
                            className="h-7 gap-1 rounded-lg px-2.5 text-caption [@media(hover:none)]:min-h-11"
                          >
                            <Play size={11} strokeWidth={1.85} aria-hidden="true" />
                            测试触发
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-expanded={logsOpen}
                            data-testid={`webhook-logs-toggle-${wh.id}`}
                            onClick={() => toggleLogsPanel(wh.id)}
                            className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                          >
                            <History size={12} strokeWidth={1.75} aria-hidden="true" />
                            {logsOpen ? "收起日志" : "触发日志"}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-expanded={exampleOpen}
                            data-testid={`webhook-example-${wh.id}`}
                            onClick={() => toggleExamplePanel(wh)}
                            className="h-7 gap-1 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                          >
                            <Code2 size={12} strokeWidth={1.75} aria-hidden="true" />
                            {exampleOpen ? "收起示例" : "接入示例"}
                          </Button>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            data-testid={`webhook-edit-${wh.id}`}
                            aria-label={`编辑「${name}」`}
                            onClick={() => openEditModal(wh)}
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
                            data-testid={`webhook-delete-${wh.id}`}
                            aria-label={`删除「${name}」`}
                            onClick={() => void handleDelete(wh)}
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

              <WebhookTemplateStrip compact onSelect={handleTemplateSelect} />
            </>
          )}
        </section>

        {/* 2. 外部事件源自动触发（真实插件账号，如知识星球新主题/新提问） */}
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
                          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-caption">
                            <span className="inline-flex items-center rounded-md border border-border/80 bg-bg px-2 py-0.5 font-medium text-fg">
                              当：收到新主题 / 新提问
                            </span>
                            <ArrowRight
                              size={12}
                              className="shrink-0 text-faint"
                              aria-hidden="true"
                            />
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
                <span
                  aria-hidden="true"
                  className="oc-icon-badge mt-0.5 size-9 shrink-0 rounded-lg"
                >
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

        {/* 3. 来自外部事件自动生成的看板任务（无数据时不渲染假占位） */}
        {webhookTickets.length > 0 && (
          <section
            aria-label="外部事件生成的看板任务"
            data-testid="event-webhook-records"
            className="flex flex-col gap-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-section font-semibold tracking-tight text-fg">
                  外部事件生成的看板任务
                </h2>
                <p className="mt-0.5 text-caption text-muted">
                  以下仅展示由外部事件自动创建的看板任务；普通 Webhook 的每次调用明细请直接在上方卡片点击「触发日志」查看。
                </p>
              </div>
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

      {/* 新建 / 编辑 Webhook 触发器弹窗 */}
      {modalState.open && (
        <WebhookFormModal
          key={`${modalState.webhook?.id ?? "new-webhook"}-${modalState.nonce}`}
          open={modalState.open}
          onOpenChange={(next) => {
            if (!next) setModalState((cur) => ({ open: false, nonce: cur.nonce }));
          }}
          auth={auth}
          webhook={modalState.webhook}
          seed={modalState.seed}
          agents={agents}
          onSaved={handleSaved}
          onSecretRotated={handleSecretRotated}
          onDelete={modalState.webhook ? (wh) => void handleDelete(wh) : undefined}
          deleteDisabled={modalState.webhook ? pendingIds.includes(modalState.webhook.id) : false}
        />
      )}
    </div>
  );
}

function WebhookTemplateStrip({
  compact = false,
  onSelect,
}: {
  compact?: boolean;
  onSelect: (tpl: WebhookTemplateItem) => void;
}) {
  return (
    <div data-testid="event-quick-templates" className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-meta font-semibold text-muted">
          {compact ? "从常用场景快速新建" : "选择常见事件场景，一键预填配置"}
        </h3>
        <span className="text-caption text-faint">点击直接预填</span>
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {WEBHOOK_TEMPLATES.map((tpl) => {
          const Icon = tpl.icon;
          return (
            <button
              key={tpl.id}
              type="button"
              data-testid={`event-template-${tpl.id}`}
              onClick={() => onSelect(tpl)}
              className="oc-surface-card oc-surface-card-hover flex flex-col gap-1.5 rounded-xl p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="oc-icon-badge size-7 shrink-0 rounded-lg" aria-hidden="true">
                  <Icon size={14} strokeWidth={1.75} />
                </span>
                <span className="truncate rounded-md bg-hover px-1.5 py-0.5 text-caption font-medium text-muted">
                  {tpl.sourceTag}
                </span>
              </div>
              <div className="mt-0.5 text-body font-semibold text-fg">{tpl.title}</div>
              {!compact && (
                <p className="line-clamp-2 text-caption leading-relaxed text-muted">
                  {tpl.description}
                </p>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
