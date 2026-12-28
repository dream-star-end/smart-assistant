import { isActiveEventSource } from "./eventPluginAccounts";
import { type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type { RuntimePluginAccount } from "../../lib/connectors";
import type { Ticket } from "../../lib/taskboard";
import type { AuthSession, MarketplaceMyAgent, WebhookItem } from "../../lib/types";
import { type WebhookLogEntry, webhooksLogsApi } from "../../lib/webhooksLogsApi";
import { useConfirm, useToast } from "../ui";
import { type WebhookAgentOption, type WebhookFormSeed, webhookNeedsSignature } from "./WebhookFormModal";

import type { WebhookTemplateItem } from "./WebhookTemplates";

export const fullWebhookUrl = (wh: WebhookItem): string =>
  (typeof window !== "undefined" ? window.location.origin : "") + (wh.ingressPath || wh.endpoint);

const DEFAULT_AGENT_OPTIONS: ReadonlyArray<WebhookAgentOption> = [{ id: "main", name: "全能助手" }];

const EVENT_CHAT_PROMPT = `我想创建一个事件/Webhook 触发器，请你帮我用自然语言编排并确认：

1. 问清楚触发来源（When）：例如 GitHub 推送、监控告警、iOS 快捷指令、n8n 或其他外部系统的 JSON 推送。
2. 问清楚执行动作（Then）：收到事件后需要你提取哪些字段、分析整理什么内容、推送到哪里。
3. 确认后告诉我推荐的触发器配置和指令模板。

我想接入的事件场景：【例如：当线上服务触发告警 Webhook 时，自动归类原因并推送排查建议给我】`;

export function shortWebhookName(wh: WebhookItem): string {
  const raw = (wh.label || wh.id).trim();
  return raw.length > 28 ? `${raw.slice(0, 28)}…` : raw;
}

/** 根据指令里的 `{{a.b}}` 变量生成一份易读的默认测试 JSON。 */
export function buildSamplePayload(wh: WebhookItem): Record<string, unknown> {
  const matches = Array.from(wh.prompt.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g));
  if (matches.length === 0) {
    return {
      event: "test",
      title: "测试事件通知",
      content: "来自从简控制台的一次测试触发",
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
      return "acme/congjian-demo";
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

export function buildWebhookCurl(wh: WebhookItem, url: string): string {
  const sampleJson = JSON.stringify(buildSamplePayload(wh));
  const needsSig = webhookNeedsSignature(wh);
  const lines = [`curl -X POST "${url}" \\`, `  -H "Content-Type: application/json" \\`];
  if (needsSig) {
    lines.push(`  -H "X-Webhook-Secret: <your-webhook-secret>" \\`);
  }
  lines.push(`  -d '${sampleJson.replace(/'/g, "'\\''")}'`);
  return lines.join("\n");
}

export function formatWebhookDuration(ms?: number | null): string {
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

export function useEventTasks({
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
      pluginAccounts.filter(isActiveEventSource),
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
        toast(apiErrorMessage(e, "更新触发器状态失败", "toast"), "error");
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
        toast(apiErrorMessage(e, "发送测试事件失败", "toast"), "error");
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
        body: "删除后对应的回调链接将立即失效，外部系统推送的事件不再触发专家。",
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
        toast(apiErrorMessage(e, "删除触发器失败", "toast"), "error");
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

  return {
    webhooks, agents, loading, err, setReloadTick, pendingIds, testingIds, copiedId, copiedCurlId,
    copiedCreatedSecret, setCopiedCreatedSecret, highlightedId, setHighlightedId, createdSecret,
    setCreatedSecret, expandedExampleId, expandedLogsId, logsById, customJsonMap, setCustomJsonMap,
    customJsonErrMap, setCustomJsonErrMap, modalState, setModalState, confirmDialogEl,
    eventPluginAccounts, agentNameById, openCreateModal, openEditModal, loadWebhookLogs,
    toggleLogsPanel, handleCopyUrl, handleCopyCurl, handleCopyCreatedSecret, handleToggle, handleTest,
    handleCustomTest, handleDelete, handleSaved, handleSecretRotated, handleTemplateSelect,
    toggleExamplePanel, webhookList, highlightedWebhook,
  };
}
