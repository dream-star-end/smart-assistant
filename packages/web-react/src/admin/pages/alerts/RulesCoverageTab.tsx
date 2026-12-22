import { Activity, AlertTriangle, Code2, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge, Button, IconButton, Sheet, useToast } from "../../../components/ui";
import { cn } from "../../../lib/utils";
import {
  type Column,
  CopyChip,
  DataTable,
  FilterBar,
  KeyValue,
  LevelBadge,
  SearchInput,
  SectionCard,
  TimeAgo,
} from "../../components";
import { ApiError, adminGet, adminSend } from "../../lib/adminApi";
import { SEVERITY_LABEL, TRIGGER_HINT, TRIGGER_LABEL, groupLabel, orderedGroups } from "./constants";
import { type Reloadable, useReloadable } from "./useReloadable";
import type { CoverageRow, RuleStateRow } from "./types";
import { errText } from "./util";

export function RulesCoverageTab({ ruleStatesQ }: { ruleStatesQ: Reloadable<{ rows: RuleStateRow[] }> }) {
  return (
    <div className="flex flex-col gap-5">
      <RuleStatesSection query={ruleStatesQ} />
      <CoverageSection />
    </div>
  );
}

/** 规则状态 → 中文徽标与语义色。 */
function ruleStatusMeta(r: RuleStateRow): { label: string; tone: "warning" | "neutral" | "success" | "danger" } {
  if (r.classification === "stale") return { label: "陈旧", tone: "warning" };
  if (r.classification === "healthy") return { label: "正常", tone: "neutral" };
  if (!r.firing) return { label: "已恢复", tone: "success" };
  if (r.acked) return { label: "已确认", tone: "warning" };
  return { label: "触发中", tone: "danger" };
}

const SUMMARY_KEYS = ["summary", "message", "title", "reason", "error", "detail"] as const;

/** 将原始 payload 对象提炼为简明人类摘要，避免表格单元格堆砌原始 JSON 截断串。 */
function summarizePayload(payload: Record<string, unknown> | null | undefined): {
  summary: string;
  hasData: boolean;
} {
  if (!payload || typeof payload !== "object") return { summary: "无附加详情", hasData: false };
  const keys = Object.keys(payload);
  if (keys.length === 0) return { summary: "无附加详情", hasData: false };

  const parts: string[] = [];
  for (const key of SUMMARY_KEYS) {
    const v = payload[key];
    if (typeof v === "string" && v.trim()) {
      parts.push(v.trim());
      break;
    }
  }
  if (payload.incident_id != null) {
    parts.push(`关联事故 #${String(payload.incident_id)}`);
  }
  if (parts.length === 0) {
    for (const [k, v] of Object.entries(payload)) {
      if (k === "runbook_url" || k === "runbook") continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        parts.push(`${k}: ${String(v)}`);
        if (parts.length >= 2) break;
      }
    }
  }
  if (parts.length === 0) {
    parts.push(`含 ${keys.length} 个字段`);
  }
  return { summary: parts.join(" · "), hasData: true };
}

// ─── 规则状态 ─────────────────────────────────────────────────────────

function RuleStatesSection({ query }: { query: Reloadable<{ rows: RuleStateRow[] }> }) {
  const toast = useToast();
  const { data, loading, error, reload } = query;
  const rows = data?.rows ?? [];
  const [search, setSearch] = useState("");
  const [abnormalOnly, setAbnormalOnly] = useState(false);
  const [payloadTarget, setPayloadTarget] = useState<RuleStateRow | null>(null);

  const abnormalCount = useMemo(
    () => rows.filter((r) => r.classification === "firing" || r.classification === "stale").length,
    [rows],
  );

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (abnormalOnly && r.classification !== "firing" && r.classification !== "stale") {
        return false;
      }
      if (!q) return true;
      const { summary } = summarizePayload(r.last_payload);
      return (
        r.rule_id.toLowerCase().includes(q) ||
        (r.dedupe_key ?? "").toLowerCase().includes(q) ||
        ruleStatusMeta(r).label.includes(q) ||
        summary.toLowerCase().includes(q)
      );
    });
  }, [rows, search, abnormalOnly]);

  const activeFilterCount = (search.trim() ? 1 : 0) + (abnormalOnly ? 1 : 0);

  const onAck = async (r: RuleStateRow) => {
    try {
      await adminSend("POST", `/alerts/rules/${encodeURIComponent(r.rule_id)}/ack`);
      toast("已确认", "success");
      reload();
    } catch (e) {
      if (e instanceof ApiError && e.code === "NOT_FIRING") {
        toast("规则当前未在触发中，无需确认", "error");
        reload();
      } else {
        toast(errText(e), "error");
      }
    }
  };

  const columns: Column<RuleStateRow>[] = [
    {
      key: "rule_id",
      title: "规则编号",
      render: (r) => (
        <span className="flex items-center gap-2">
          {r.classification === "firing" && !r.acked && <span className="size-1.5 shrink-0 rounded-full bg-danger" />}
          <span className="font-mono text-meta font-medium text-fg">{r.rule_id}</span>
        </span>
      ),
    },
    {
      key: "status",
      title: "状态",
      width: 96,
      render: (r) => {
        const meta = ruleStatusMeta(r);
        return <Badge tone={meta.tone}>{meta.label}</Badge>;
      },
    },
    {
      key: "ack",
      title: "确认",
      width: 130,
      render: (r) => {
        if (r.classification !== "firing") return <span className="text-faint">—</span>;
        if (r.acked) {
          return (
            <span className="text-meta tabular-nums">
              #{r.acked_by ?? "?"}{" "}
              {r.acked_at && <span className="text-faint">(<TimeAgo value={r.acked_at} />)</span>}
            </span>
          );
        }
        return <span className="text-faint">未确认</span>;
      },
    },
    {
      key: "dedupe_key",
      title: "去重键",
      render: (r) => <span className="font-mono text-meta text-faint">{r.dedupe_key ?? "—"}</span>,
    },
    {
      key: "last_transition_at",
      title: "最近翻转",
      width: 96,
      render: (r) => (r.last_transition_at ? <TimeAgo value={r.last_transition_at} className="tabular-nums" /> : "—"),
    },
    {
      key: "last_evaluated_at",
      title: "最近评估",
      width: 96,
      render: (r) => (r.last_evaluated_at ? <TimeAgo value={r.last_evaluated_at} className="tabular-nums" /> : "—"),
    },
    {
      key: "last_payload",
      title: "最新详情",
      render: (r) => {
        const { summary, hasData } = summarizePayload(r.last_payload);
        return (
          <div className="flex max-w-[260px] items-center gap-2">
            <span className="truncate text-meta text-muted" title={summary}>
              {summary}
            </span>
            {hasData && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setPayloadTarget(r)}
                className="h-7 shrink-0 gap-1 px-2 text-caption text-accent"
              >
                <Code2 size={12} />
                JSON
              </Button>
            )}
          </div>
        );
      },
    },
    {
      key: "actions",
      title: "操作",
      width: 72,
      align: "right",
      render: (r) =>
        r.classification === "firing" && !r.acked ? (
          <Button variant="secondary" size="sm" onClick={() => onAck(r)} className="oc-btn-tactile">
            确认
          </Button>
        ) : null,
    },
  ];

  const payloadStatus = payloadTarget ? ruleStatusMeta(payloadTarget) : null;

  return (
    <SectionCard
      title="规则状态"
      hint="触发中：当前异常 · 已确认：已跟进 · 已恢复：近期恢复 · 陈旧：长时间未评估 · 正常：运行健康"
      icon={Activity}
      iconTone="accent"
      action={
        <Button variant="secondary" size="sm" onClick={reload} disabled={loading} className="oc-btn-tactile">
          <RefreshCw size={14} className={loading ? "animate-spin" : undefined} /> 刷新
        </Button>
      }
      bodyClassName="flex flex-col gap-3 p-0"
    >
      <div className="px-4 pt-3.5">
        <FilterBar
          activeCount={activeFilterCount}
          onReset={() => {
            setSearch("");
            setAbnormalOnly(false);
          }}
        >
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="搜索规则编号、去重键或详情…"
          />
          <button
            type="button"
            aria-pressed={abnormalOnly}
            onClick={() => setAbnormalOnly((v) => !v)}
            className={cn(
              "oc-btn-tactile rounded-full px-3.5 py-1.5 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-4",
              abnormalOnly
                ? "oc-surface-card font-semibold text-accent"
                : "bg-surface/60 font-medium text-muted hover:bg-hover hover:text-fg",
            )}
          >
            仅看异常/触发中{abnormalCount > 0 ? `（${abnormalCount}）` : ""}
          </button>
          <span className="px-1 text-meta tabular-nums text-faint">
            显示 {filteredRows.length} / {rows.length} 条
          </span>
        </FilterBar>
      </div>

      {error ? (
        <div className="px-4 pb-4">
          <div className="oc-callout oc-callout-danger flex items-center gap-2 rounded-xl px-4 py-3 text-body text-danger">
            <AlertTriangle size={15} className="shrink-0" />
            加载规则状态失败: {errText(error)}
          </div>
        </div>
      ) : (
        <DataTable
          variant="embedded"
          columns={columns}
          rows={filteredRows}
          rowKey={(r) => r.rule_id}
          loading={loading}
          emptyTitle={activeFilterCount > 0 ? "没有匹配的规则" : "尚无规则状态"}
          emptyHint={
            activeFilterCount > 0
              ? "尝试清空搜索词或关闭「仅看异常/触发中」筛选。"
              : "定时巡检尚未完成首轮评估，或暂无轮询规则。"
          }
        />
      )}

      <Sheet
        open={payloadTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPayloadTarget(null);
        }}
        side="right"
        srTitle={payloadTarget ? `规则详情 ${payloadTarget.rule_id}` : "规则载荷详情"}
        className="oc-surface-popover w-[36rem] max-w-[94vw] bg-surface"
      >
        {payloadTarget && payloadStatus && (
          <>
            <div className="flex items-center justify-between gap-3 border-b border-border/80 bg-sidebar/45 px-5 py-4 dark:bg-elevated/45">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="truncate font-mono text-title font-semibold text-fg">
                    {payloadTarget.rule_id}
                  </h2>
                  <Badge tone={payloadStatus.tone}>{payloadStatus.label}</Badge>
                </div>
                <p className="mt-0.5 text-caption text-muted">规则最近一次评估上报的完整 JSON 载荷</p>
              </div>
              <IconButton
                size="sm"
                aria-label="关闭"
                onClick={() => setPayloadTarget(null)}
                className="oc-icon-btn-tactile max-sm:size-11"
              >
                <X size={16} />
              </IconButton>
            </div>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <div className="oc-surface-recessed rounded-xl px-4 py-2">
                <KeyValue label="规则编号" value={<CopyChip value={payloadTarget.rule_id} />} />
                <KeyValue
                  label="去重键"
                  value={<span className="font-mono text-meta text-muted">{payloadTarget.dedupe_key ?? "—"}</span>}
                />
                <KeyValue
                  label="最近翻转"
                  value={payloadTarget.last_transition_at ? <TimeAgo value={payloadTarget.last_transition_at} /> : "—"}
                />
                <KeyValue
                  label="最近评估"
                  value={payloadTarget.last_evaluated_at ? <TimeAgo value={payloadTarget.last_evaluated_at} /> : "—"}
                />
              </div>

              <div className="oc-code-shell">
                <div className="oc-code-shell-header flex items-center justify-between px-3.5 py-1.5 text-caption font-medium text-faint">
                  <span>last_payload.json</span>
                  <span>{Object.keys(payloadTarget.last_payload ?? {}).length} 个字段</span>
                </div>
                <pre className="max-h-[60vh] overflow-auto p-3.5 font-mono text-caption leading-relaxed text-fg">
                  {JSON.stringify(payloadTarget.last_payload ?? {}, null, 2)}
                </pre>
              </div>
            </div>
          </>
        )}
      </Sheet>
    </SectionCard>
  );
}

// ─── 事件覆盖矩阵 ─────────────────────────────────────────────────────

function CoverageSection() {
  const { data, loading, error, reload } = useReloadable<{ rows: CoverageRow[] }>(() =>
    adminGet("/alerts/events/coverage"),
  );
  const rows = data?.rows ?? [];

  const { grouped, groupKeys, orphanCount } = useMemo(() => {
    const byGroup: Record<string, CoverageRow[]> = {};
    let orphan = 0;
    for (const r of rows) {
      (byGroup[r.group] ??= []).push(r);
      if (r.subscriber_count === 0) orphan++;
    }
    return { grouped: byGroup, groupKeys: orderedGroups(Object.keys(byGroup)), orphanCount: orphan };
  }, [rows]);

  return (
    <SectionCard
      title="事件覆盖矩阵"
      hint="事件目录 × 通道订阅 —— 谁能收、可否投递、最近一次入队"
      icon={ShieldCheck}
      iconTone={orphanCount > 0 ? "warning" : "success"}
      action={
        <Button variant="secondary" size="sm" onClick={reload} disabled={loading} className="oc-btn-tactile">
          <RefreshCw size={14} className={loading ? "animate-spin" : undefined} /> 刷新
        </Button>
      }
    >
      {error ? (
        <div className="oc-callout oc-callout-danger flex items-center gap-2 rounded-xl px-4 py-3 text-body text-danger">
          <AlertTriangle size={15} className="shrink-0" />
          加载覆盖矩阵失败: {errText(error)}
        </div>
      ) : loading && rows.length === 0 ? (
        <div className="text-body text-faint">加载中…</div>
      ) : rows.length === 0 ? (
        <div className="text-body text-faint">暂无事件目录数据</div>
      ) : (
        <div className="flex flex-col gap-5">
          {orphanCount > 0 && (
            <div className="oc-callout oc-callout-warning flex items-start gap-2.5 rounded-xl px-4 py-3 text-meta leading-relaxed text-warning">
              <AlertTriangle size={15} className="mt-0.5 shrink-0" />
              <span>
                有 <strong className="tabular-nums">{orphanCount}</strong> 个事件<strong>没有主动通道订阅</strong>
                ，仅会写入管理员站内信兜底；如需及时主动送达，请新增或编辑通道订阅。
              </span>
            </div>
          )}
          {groupKeys.map((g) => (
            <CoverageGroup key={g} group={g} rows={grouped[g]} />
          ))}
        </div>
      )}
    </SectionCard>
  );
}

function CoverageGroup({ group, rows }: { group: string; rows: CoverageRow[] }) {
  const columns: Column<CoverageRow>[] = [
    {
      key: "event_type",
      title: "事件",
      render: (r) => (
        <div>
          <div className="font-mono text-meta font-medium text-fg">{r.event_type}</div>
          {r.description && <div className="text-caption text-faint">{r.description}</div>}
        </div>
      ),
    },
    { key: "severity", title: "严重度", width: 84, render: (r) => <LevelBadge level={r.severity} /> },
    {
      key: "trigger",
      title: "触发方式",
      width: 84,
      render: (r) => (
        <Badge tone="neutral" title={TRIGGER_HINT[r.trigger]}>
          {TRIGGER_LABEL[r.trigger] ?? r.trigger}
        </Badge>
      ),
    },
    {
      key: "subscriber_count",
      title: "订阅通道",
      width: 80,
      align: "right",
      render: (r) =>
        r.subscriber_count === 0 ? (
          <Badge tone="danger" title="没有任何通道订阅这个事件">
            0
          </Badge>
        ) : (
          <span className="tabular-nums font-medium">{r.subscriber_count}</span>
        ),
    },
    {
      key: "deliverable_count",
      title: "可投递",
      width: 72,
      align: "right",
      render: (r) => {
        if (r.subscriber_count > 0 && r.deliverable_count === 0) {
          return (
            <Badge tone="warning" title="有通道订阅但最低严重度未命中或通道未激活，当前无法投递">
              0
            </Badge>
          );
        }
        return <span className="tabular-nums font-medium">{r.deliverable_count}</span>;
      },
    },
    {
      key: "last_fired_at",
      title: "最近入队",
      width: 96,
      render: (r) =>
        r.last_fired_at ? (
          <span
            title={r.last_severity ? `最近严重度：${SEVERITY_LABEL[r.last_severity] ?? r.last_severity}` : undefined}
            className="tabular-nums"
          >
            <TimeAgo value={r.last_fired_at} />
          </span>
        ) : (
          <span className="text-faint">从未</span>
        ),
    },
  ];

  return (
    <div>
      <div className="mb-2.5 flex items-center gap-2">
        <h4 className="text-body font-semibold text-fg">{groupLabel(group)}</h4>
        <Badge tone="neutral" className="tabular-nums">
          {rows.length}
        </Badge>
      </div>
      <DataTable columns={columns} rows={rows} rowKey={(r) => r.event_type} />
    </div>
  );
}
