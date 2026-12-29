import { AlertTriangle, Bell, BellRing, BookOpen, Bot, Check, Clock3, ExternalLink } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge, Button, Tabs, useToast } from "../../../components/ui";
import { PageHeader, SectionCard, TimeAgo } from "../../components";
import { adminGet, adminSend } from "../../lib/adminApi";
import { ADMIN_COPILOT_PLAYBOOKS, launchAdminOpsExpert } from "../../lib/adminCopilotLaunch";
import { getAdminPage } from "../../routesMeta";
import { ChannelsTab } from "./ChannelsTab";
import { OutboxTab } from "./OutboxTab";
import { RulesCoverageTab } from "./RulesCoverageTab";
import { CreateSilenceModal, SilencesTab } from "./SilencesTab";
import { useReloadable } from "./useReloadable";
import type { EventMeta, RuleClassification, RuleStateRow } from "./types";
import { errText } from "./util";

const TAB_ITEMS = [
  { value: "outbox", label: "事件流" },
  { value: "rules", label: "规则与覆盖" },
  { value: "channels", label: "通道" },
  { value: "silences", label: "静默" },
];

/**
 * 告警中心 —— 四区(事件流 / 规则与覆盖 / 通道 / 静默)。
 *
 * 默认落地「事件流」告警视图，便于值班管理员首屏直接排查正在发生与近期投递的告警；
 * 事件目录(EVENT_META)在页面级只拉一次,通道订阅多选、outbox/静默过滤下拉复用它;
 * 目录加载失败不致命(退化成空目录,订阅 UI 空,其它区照常)。各子区首载 + 手动刷新
 * (对齐旧 vanilla,无 30s 自动轮询)。
 */
export default function AlertsPage() {
  const meta = getAdminPage("alerts");
  const [tab, setTab] = useState("outbox");
  const [silenceRule, setSilenceRule] = useState<string | null>(null);
  const [silencesRefreshKey, setSilencesRefreshKey] = useState(0);

  // 事件目录:非致命,失败回退空数组。
  const eventsQ = useReloadable<{ rows: EventMeta[] }>(() =>
    adminGet<{ rows: EventMeta[] }>("/alerts/events").catch(() => ({ rows: [] as EventMeta[] })),
  );
  const events = eventsQ.data?.rows ?? [];
  const ruleStatesQ = useReloadable<{ rows: RuleStateRow[] }>(
    () => adminGet("/alerts/rule-states"),
    [],
    { intervalMs: 15_000 },
  );

  const firingCount = useMemo(
    () => (ruleStatesQ.data?.rows ?? []).filter((r) => r.classification === "firing").length,
    [ruleStatesQ.data],
  );

  // 在当前页直接弹出静默表单，避免强制切换 Tab 丢失当前排查上下文。
  const openSilence = (ruleId: string) => {
    setSilenceRule(ruleId);
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        icon={Bell}
        title={meta.title}
        desc={meta.desc}
        badge={
          firingCount > 0 ? (
            <Badge tone="danger" className="tabular-nums">
              {firingCount} 条触发中
            </Badge>
          ) : ruleStatesQ.data ? (
            <Badge tone="success">运行平稳 · 无触发告警</Badge>
          ) : undefined
        }
        actions={
          <Button
            variant="primary"
            size="sm"
            className="oc-btn-tactile gap-1.5"
            onClick={() =>
              launchAdminOpsExpert(
                ADMIN_COPILOT_PLAYBOOKS[3]?.prompt ??
                  "请加载管理员运维技能（oc-system skill admin-ops），检查当前触发中的告警并用通俗白话解读原因与处理动作。",
              )
            }
          >
            <Bot size={14} />
            请运维专家解读告警
          </Button>
        }
      />
      <AlertActionQueue
        query={ruleStatesQ}
        events={events}
        onOpenRules={() => setTab("rules")}
        onSilence={openSilence}
      />
      <div className="flex items-center justify-between gap-3">
        <Tabs value={tab} onValueChange={setTab} items={TAB_ITEMS} aria-label="告警中心分区" />
      </div>

      {tab === "channels" && <ChannelsTab events={events} />}
      {tab === "outbox" && <OutboxTab events={events} />}
      {tab === "rules" && <RulesCoverageTab ruleStatesQ={ruleStatesQ} />}
      {tab === "silences" && <SilencesTab events={events} refreshKey={silencesRefreshKey} />}

      <CreateSilenceModal
        open={silenceRule !== null}
        onOpenChange={(open) => {
          if (!open) setSilenceRule(null);
        }}
        events={events}
        initialRuleId={silenceRule ?? ""}
        onCreated={() => {
          ruleStatesQ.reload();
          setSilencesRefreshKey((k) => k + 1);
        }}
      />
    </div>
  );
}

function classificationOf(row: RuleStateRow): RuleClassification {
  return row.classification;
}

function payloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function safeRunbookHref(payload: Record<string, unknown>): string | null {
  const raw = payloadString(payload, "runbook_url") ?? payloadString(payload, "runbook");
  if (!raw) return null;
  return raw.startsWith("https://") || raw.startsWith("/") ? raw : null;
}

function incidentIdOf(payload: Record<string, unknown>): string | null {
  const value = payload.incident_id;
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

function payloadId(payload: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function resourceLinksForRule(row: RuleStateRow): Array<{ label: string; href: string }> {
  const payload = row.last_payload ?? {};
  const links: Array<{ label: string; href: string }> = [];
  const hostUuid = payloadId(payload, "host_uuid", "host_id");
  const containerId = payloadId(payload, "container_id", "container_name");
  if (containerId) {
    links.push({ label: "查看容器", href: `#tab=containers&q=${encodeURIComponent(containerId)}` });
  } else if (hostUuid) {
    links.push({ label: "查看容器", href: `#tab=containers&host_uuid=${encodeURIComponent(hostUuid)}` });
  }
  const accountId = payloadId(payload, "account_id");
  if (accountId || row.rule_id.startsWith("account_pool.") || row.rule_id.includes("pool")) {
    links.push({
      label: accountId ? `账号 #${accountId}` : "查看服务池",
      href: accountId ? `#tab=pools&q=${encodeURIComponent(accountId)}` : "#tab=pools",
    });
  }
  const userId = payloadId(payload, "user_id", "uid");
  if (userId) {
    links.push({ label: `用户 #${userId}`, href: `#tab=users&q=${encodeURIComponent(userId)}` });
  }
  return links;
}

function AlertActionRow({
  row,
  eventByType,
  onAck,
  onSilence,
  onOpenRules,
}: {
  row: RuleStateRow;
  eventByType: Map<string, EventMeta>;
  onAck: (row: RuleStateRow) => void;
  onSilence: (ruleId: string) => void;
  onOpenRules: () => void;
}) {
  const stale = classificationOf(row) === "stale";
  const payload = row.last_payload ?? {};
  const runbook = safeRunbookHref(payload);
  const incidentId = incidentIdOf(payload);
  const eventType = payloadString(payload, "event_type") ?? row.rule_id;
  const eventMeta = eventByType.get(eventType) ?? eventByType.get(row.rule_id);
  const resourceLinks = resourceLinksForRule(row);

  return (
    <li
      className={`oc-callout ${stale || row.acked ? "oc-callout-warning" : "oc-callout-danger"} flex flex-col gap-3 rounded-xl px-4 py-3 sm:flex-row sm:items-center sm:justify-between`}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={stale || row.acked ? "warning" : "danger"}>
            {stale ? "陈旧" : row.acked ? "已确认" : "触发中"}
          </Badge>
          {eventMeta?.description && (
            <span className="text-body font-semibold text-fg">
              {eventMeta.description}
            </span>
          )}
          <span className="break-all font-mono text-meta font-semibold text-fg">
            {row.rule_id}
          </span>
        </div>
        <p className="mt-1.5 flex items-center gap-1.5 text-meta tabular-nums text-muted">
          <Clock3 size={12} className="shrink-0 text-faint" />
          持续时间 {row.last_transition_at ? <TimeAgo value={row.last_transition_at} /> : "未知"}
        </p>
        {stale && row.firing && (
          <p className="mt-1 text-meta text-warning">
            最近一次记录为触发中，但已超过 {row.classification_basis.stale_after_minutes} 分钟未评估
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!stale && !row.acked && (
          <Button variant="secondary" size="sm" onClick={() => onAck(row)} className="oc-btn-tactile">
            确认
          </Button>
        )}
        <Button variant="secondary" size="sm" onClick={() => onSilence(row.rule_id)} className="oc-btn-tactile">
          静默
        </Button>
        <Button variant="ghost" size="sm" onClick={onOpenRules} className="oc-btn-tactile">
          查看规则
        </Button>
        {resourceLinks.map((link) => (
          <a
            key={link.href}
            href={link.href}
            className="oc-btn-tactile oc-btn-secondary-craft inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-meta font-medium text-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ExternalLink size={12} aria-hidden="true" />
            {link.label}
          </a>
        ))}
        {runbook && (
          <a
            href={runbook}
            target="_blank"
            rel="noreferrer"
            className="oc-btn-tactile oc-btn-secondary-craft inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-meta font-medium text-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <BookOpen size={13} />
            排障手册
          </a>
        )}
        {incidentId && (
          <a
            href={`#tab=selfheal&incident_id=${encodeURIComponent(incidentId)}`}
            className="oc-btn-tactile oc-btn-secondary-craft inline-flex h-8 items-center rounded-lg px-2.5 text-meta font-medium text-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            事故 #{incidentId}
          </a>
        )}
      </div>
    </li>
  );
}

function AlertActionQueue({
  query,
  events,
  onOpenRules,
  onSilence,
}: {
  query: ReturnType<typeof useReloadable<{ rows: RuleStateRow[] }>>;
  events: EventMeta[];
  onOpenRules: () => void;
  onSilence: (ruleId: string) => void;
}) {
  const toast = useToast();
  const rows = query.data?.rows ?? [];
  const eventByType = useMemo(() => new Map(events.map((e) => [e.event_type, e])), [events]);
  const counts = useMemo(() => {
    const initial: Record<RuleClassification, number> = { firing: 0, recovered: 0, stale: 0, healthy: 0 };
    for (const row of rows) initial[classificationOf(row)]++;
    return initial;
  }, [rows]);
  const actionable = rows
    .filter((row) => ["firing", "stale"].includes(classificationOf(row)))
    .sort((a, b) => {
      const classificationOrder = Number(classificationOf(a) === "stale")
        - Number(classificationOf(b) === "stale");
      return classificationOrder || Number(a.acked) - Number(b.acked);
    });

  const ack = async (row: RuleStateRow) => {
    try {
      await adminSend("POST", `/alerts/rules/${encodeURIComponent(row.rule_id)}/ack`);
      toast("已确认", "success");
      query.reload();
    } catch (error) {
      toast(errText(error), "error");
      query.reload();
    }
  };

  const sectionTone = counts.firing > 0 ? "danger" : counts.stale > 0 ? "warning" : "success";

  return (
    <SectionCard
      title="当前行动队列"
      hint={`触发中 ${counts.firing} 条 · 已恢复 ${counts.recovered} 条 · 陈旧待清理 ${counts.stale} 条`}
      icon={BellRing}
      iconTone={sectionTone}
      action={
        <Button variant="secondary" size="sm" onClick={onOpenRules} className="oc-btn-tactile">
          查看全部规则
        </Button>
      }
    >
      {query.error ? (
        <div className="oc-callout oc-callout-danger flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-body text-danger">
          <AlertTriangle size={15} className="shrink-0" />
          加载行动队列失败：{errText(query.error)}
        </div>
      ) : query.loading && !query.data ? (
        <div className="h-20 animate-pulse rounded-xl bg-hover" />
      ) : actionable.length === 0 ? (
        <div className="oc-callout oc-callout-success flex items-start gap-3 rounded-xl px-4 py-3.5 text-body text-fg">
          <span className="oc-icon-badge oc-icon-badge-success mt-0.5 size-8 shrink-0 rounded-lg">
            <Check size={15} />
          </span>
          <div className="min-w-0">
            <div className="font-semibold text-fg">
              当前一切正常，没有任何触发中或待处理的告警
            </div>
            <p className="mt-0.5 text-meta text-muted">
              各项监控规则持续自动巡检中；一旦出现服务波动，会第一时间在此汇总并推送至您的通知通道。
            </p>
          </div>
        </div>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {actionable.map((row) => (
            <AlertActionRow
              key={row.rule_id}
              row={row}
              eventByType={eventByType}
              onAck={(r) => void ack(r)}
              onSilence={onSilence}
              onOpenRules={onOpenRules}
            />
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
