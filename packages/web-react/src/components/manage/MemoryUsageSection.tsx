import { Brain } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import type { AuthSession, MemoryUsageDashboard } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  ListGroup,
  ListRow,
  ListSkeleton,
  MetaLine,
  SegmentedControl,
  TimeAgo,
} from "../ui";
import {
  Disclosure,
  MemoryContextDisclosure,
  SectionHeading,
  loadWithColdStartRetry,
} from "./MemoryShared";

const OPERATION_LABELS: Record<string, string> = {
  index_injected: "索引注入",
  core_search: "核心检索",
  core_read: "正文读取",
  core_write: "新增长期记忆",
  core_update: "更新长期记忆",
  core_delete: "删除长期记忆",
  profile_write: "更新关于我",
  session_search: "历史会话召回",
  archival_add: "归档新增",
  archival_search: "归档检索",
  archival_delete: "归档删除",
  auto_add: "自动记忆新增",
  auto_skip: "自动记忆跳过",
  auto_refuse: "自动记忆拒绝",
};

function useMemoryUsageDashboard(
  auth: AuthSession,
  agentId: string,
  days: number,
  effectiveDiagnostics: boolean,
) {
  const [value, setValue] = useState<MemoryUsageDashboard | null>(null);
  const [indexText, setIndexText] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    void reloadKey;
    let alive = true;
    setLoading(true);
    setErr(null);
    loadWithColdStartRetry(() => api.getMemoryUsage(auth, agentId, days), () => alive)
      .then((d) => {
        if (alive) setValue(d);
      })
      .catch((e) => {
        if (alive) setErr(apiErrorMessage(e, "加载记忆命中统计失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, agentId, days, reloadKey]);

  useEffect(() => {
    if (!effectiveDiagnostics) return;
    let alive = true;
    api
      .getMemoryIndex(auth, agentId)
      .then((d) => {
        if (alive) setIndexText((d.text ?? "").trim());
      })
      .catch(() => {
        if (alive) setIndexText("");
      });
    return () => {
      alive = false;
    };
  }, [auth, agentId, effectiveDiagnostics, reloadKey]);

  return { value, indexText, loading, err, reload };
}

function MemoryUsageTotals({ totals }: { totals: MemoryUsageDashboard["totals"] }) {
  const searchAttempts = (totals?.hits ?? 0) + (totals?.noMatch ?? 0);
  const hitRate =
    searchAttempts > 0 ? `${Math.round(((totals?.hits ?? 0) / searchAttempts) * 100)}%` : "—";

  return (
    <div className="oc-surface-card overflow-hidden rounded-xl">
      <dl className="grid grid-cols-2 gap-px bg-border/80 sm:grid-cols-4">
        {[
          { label: "涉及会话", value: String(totals?.sessions ?? 0) },
          { label: "记忆事件", value: String(totals?.events ?? 0) },
          { label: "检索命中率", value: hitRate },
          { label: "时效性提醒", value: String(totals?.freshnessGaps ?? 0) },
        ].map((s) => (
          <div key={s.label} className="flex flex-col gap-1 bg-surface px-3.5 py-3">
            <dt className="text-caption text-faint">{s.label}</dt>
            <dd className="text-title font-semibold tabular-nums tracking-tight text-fg">
              {s.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function MemoryOperationList({
  operations,
  developerMode,
}: {
  operations: MemoryUsageDashboard["byOperation"];
  developerMode: boolean;
}) {
  if (!operations.length) return null;
  return (
    <div className="flex flex-col gap-2">
      <SectionHeading title="按操作类型" count={operations.length} />
      <ListGroup>
        {operations.map((op) => (
          <ListRow
            key={`${op.operation}:${op.memoryType}`}
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
          >
            <div className="min-w-0">
              <div className="text-body font-medium text-fg">
                {OPERATION_LABELS[op.operation] ?? op.operation}
              </div>
              <MetaLine className="mt-0.5">
                <span className="tabular-nums">{op.sessions} 个会话</span>
                {op.hits + op.noMatch > 0 && (
                  <span className="tabular-nums">
                    命中 {op.hits} / 未命中 {op.noMatch}
                  </span>
                )}
              </MetaLine>
            </div>
            <div className="flex items-center gap-2 text-caption tabular-nums text-muted">
              <Badge tone="neutral" size="sm" className="oc-badge-craft">
                {op.events} 次
              </Badge>
              {developerMode && (
                <>
                  <span>p50 {op.p50Ms}ms</span>
                  <span className="text-faint">p95 {op.p95Ms}ms</span>
                </>
              )}
            </div>
          </ListRow>
        ))}
      </ListGroup>
    </div>
  );
}

function MemorySessionList({ sessions }: { sessions: MemoryUsageDashboard["recentSessions"] }) {
  if (!sessions.length) return null;
  return (
    <div className="flex flex-col gap-2">
      <SectionHeading title="最近涉及记忆的会话" count={sessions.length} />
      <ListGroup>
        {sessions.map((s) => (
          <ListRow
            key={s.sessionKey}
            className="flex items-center justify-between gap-3 px-4 py-2.5"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate text-body font-medium text-fg">
                {s.title || "未命名会话"}
              </div>
              <MetaLine className="mt-0.5">
                <span className="tabular-nums">检索 {s.searches}</span>
                <span className="tabular-nums">写入 {s.writes}</span>
                {s.freshnessGaps > 0 && (
                  <span className="text-warning tabular-nums">
                    时效性提醒 {s.freshnessGaps}
                  </span>
                )}
                <TimeAgo value={s.lastAt} className="text-meta text-faint" />
              </MetaLine>
            </div>
            <Badge tone="neutral" size="sm" className="oc-badge-craft shrink-0 tabular-nums">
              {s.events} 次
            </Badge>
          </ListRow>
        ))}
      </ListGroup>
    </div>
  );
}

/** 独立诊断视图；索引和上下文只在显式请求且已启用开发者模式时加载。 */
export function MemoryUsageSection({
  auth,
  agentId,
  className,
  showDiagnostics = false,
}: {
  auth: AuthSession;
  agentId: string;
  className?: string;
  showDiagnostics?: boolean;
}) {
  const [developerMode] = useDeveloperMode();
  const effectiveDiagnostics = showDiagnostics && developerMode;
  const [days, setDays] = useState(30);
  const { value, indexText, loading, err, reload } = useMemoryUsageDashboard(
    auth, agentId, days, effectiveDiagnostics,
  );

  return (
    <div className={cn("flex flex-col gap-5 px-4 pb-6 pt-5", className)}>
      <SectionHeading
        title="记忆命中统计"
        hint="按记忆被检索、写入和注入的真实记录统计。"
        action={
          <SegmentedControl
            aria-label="统计时间窗"
            size="sm"
            value={String(days)}
            onValueChange={(v) => setDays(Number(v) || 30)}
            options={[
              { value: "7", label: "7 天" },
              { value: "30", label: "30 天" },
              { value: "90", label: "90 天" },
            ]}
          />
        }
      />

      {err && (
        <Alert
          tone="danger"
          density="compact"
          className="oc-callout oc-callout-danger rounded-xl"
          action={
            <Button
              size="sm"
              variant="secondary"
              className="oc-btn-tactile oc-btn-secondary-craft"
              onClick={reload}
            >
              重试
            </Button>
          }
        >
          {err}
        </Alert>
      )}

      {loading ? (
        <ListSkeleton rows={3} />
      ) : !value || value.totals?.events === 0 ? (
        <div className="oc-surface-card rounded-2xl">
          <EmptyState
            icon={Brain}
            title={`最近 ${days} 天还没有记忆使用记录`}
            hint="对话里触发检索、写入或自动提炼后，这里会汇总命中率与会话明细。"
          />
        </div>
      ) : (
        <>
          <MemoryUsageTotals totals={value.totals} />
          <MemoryOperationList operations={value.byOperation} developerMode={developerMode} />
          <MemorySessionList sessions={value.recentSessions} />
        </>
      )}

      {effectiveDiagnostics && (
        <div className="flex flex-col gap-2 border-t border-border/80 pt-4">
          <SectionHeading
            title="高级诊断"
            hint="查看专家当前读取的记忆索引与上下文策略。"
          />
          {indexText && (
            <Disclosure
              label="专家看到的记忆索引（只读）"
              srLabel="记忆索引原文"
              text={indexText}
            />
          )}
          <MemoryContextDisclosure auth={auth} agentId={agentId} />
        </div>
      )}
    </div>
  );
}
