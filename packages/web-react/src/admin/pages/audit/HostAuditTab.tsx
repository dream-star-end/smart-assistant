import { AlertTriangle, RotateCw, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge, Button, Input, useToast } from "../../../components/ui";
import {
  type Column,
  CopyChip,
  DataTable,
  FilterBar,
  KeyValue,
  SectionCard,
  TimeAgo,
} from "../../components";
import { adminGet, apiErrorMessage } from "../../lib/adminApi";
import { AuditDetailSheet, summarizeDetail } from "./detailHelpers";
import { PayloadShell } from "./diff";
import type { HostAuditResp, HostAuditRow } from "./types";

const PAGE_SIZE = 100;

// 与后端 host-audit handler 一致：host_id 必须是 UUID 才传。
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** hostId 短显（前 8 位 + …），点击复制完整 UUID。 */
function shortHost(hostId: string): string {
  return `${hostId.slice(0, 8)}…`;
}

/** 主机审计详情：全中文元信息 + IDE 级 detail 载荷。 */
function HostAuditDetail({ row }: { row: HostAuditRow }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="oc-surface-recessed divide-y divide-border/60 rounded-xl px-4 py-1">
        <KeyValue label="操作" value={<Badge tone="accent">{row.operation}</Badge>} />
        <KeyValue
          label="主机"
          value={
            row.hostId ? <CopyChip value={row.hostId} /> : <span className="text-faint">—</span>
          }
        />
        <KeyValue
          label="操作人"
          value={<span className="break-all font-mono text-meta">{row.actor}</span>}
        />
        <KeyValue
          label="原因码"
          value={
            row.reasonCode ? (
              <Badge tone="neutral">{row.reasonCode}</Badge>
            ) : (
              <span className="text-faint">—</span>
            )
          }
        />
        <KeyValue
          label="操作 ID"
          value={
            row.operationId ? (
              <CopyChip value={row.operationId} />
            ) : (
              <span className="text-faint">—</span>
            )
          }
        />
        <KeyValue
          label="时间"
          value={
            <span className="tabular-nums">
              <TimeAgo value={row.ts} />
            </span>
          }
        />
      </div>

      <PayloadShell title="原始详情载荷" value={row.detail} />
    </div>
  );
}

/**
 * 主机审计：支持按主机 UUID 过滤与游标加载更多；列表展示语义摘要，
 * 点击行在右侧抽屉连续翻阅完整详情载荷。
 */
export function HostAuditTab() {
  const toast = useToast();
  const [dHost, setDHost] = useState("");
  const [hostId, setHostId] = useState("");
  const [invalid, setInvalid] = useState(false);

  const [rows, setRows] = useState<HostAuditRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);

  // hostId / 刷新 变化 → 废弃在飞、重拉第一页。
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setRows([]);
    setCursor(null);
    setSelectedIndex(null);
    (async () => {
      try {
        const data = await adminGet<HostAuditResp>("/host-audit", {
          limit: PAGE_SIZE,
          host_id: hostId || undefined,
        });
        if (!alive) return;
        setRows(data.rows ?? []);
        setCursor(data.next_before ?? null);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e : new Error(String(e)));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [hostId, reloadTick]);

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const data = await adminGet<HostAuditResp>("/host-audit", {
        limit: PAGE_SIZE,
        host_id: hostId || undefined,
        before: cursor,
      });
      setRows((prev) => [...prev, ...(data.rows ?? [])]);
      setCursor(data.next_before ?? null);
    } catch (e) {
      toast(`加载失败：${apiErrorMessage(e, "请求失败")}`, "error");
    } finally {
      setLoadingMore(false);
    }
  };

  // 空 → 清过滤看全量；非空须 UUID，否则拦下提示（不发无效请求）。
  const apply = () => {
    const v = dHost.trim();
    if (v && !UUID_RE.test(v)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setHostId(v);
  };
  const clear = () => {
    setDHost("");
    setInvalid(false);
    setHostId("");
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") apply();
  };

  const selected =
    selectedIndex !== null && selectedIndex >= 0 && selectedIndex < rows.length
      ? rows[selectedIndex]!
      : null;

  const columns: Column<HostAuditRow>[] = [
    {
      key: "ts",
      title: "时间",
      cellClassName: "tabular-nums",
      render: (r) => <TimeAgo value={r.ts} />,
    },
    {
      key: "hostId",
      title: "主机",
      render: (r) =>
        r.hostId ? (
          <CopyChip value={r.hostId} label={shortHost(r.hostId)} />
        ) : (
          <span className="text-faint">—</span>
        ),
    },
    {
      key: "operation",
      title: "操作",
      render: (r) => <Badge tone="accent">{r.operation}</Badge>,
    },
    {
      key: "actor",
      title: "操作人",
      cellClassName: "font-mono text-meta text-muted",
      render: (r) => <span className="break-all">{r.actor}</span>,
    },
    {
      key: "reasonCode",
      title: "原因码",
      render: (r) =>
        r.reasonCode ? (
          <Badge tone="neutral">{r.reasonCode}</Badge>
        ) : (
          <span className="text-faint">—</span>
        ),
    },
    {
      key: "detail",
      title: "详情摘要",
      render: (r) => {
        const s = summarizeDetail(r.detail);
        return (
          <span className="block max-w-xs truncate text-meta text-muted" title={s}>
            {s}
          </span>
        );
      },
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <FilterBar>
        <Input
          value={dHost}
          onChange={(e) => setDHost(e.target.value)}
          onKeyDown={onKey}
          placeholder="主机 ID（UUID）"
          className="h-9 w-full font-mono sm:w-80"
          aria-label="host_id 过滤"
          aria-invalid={invalid || undefined}
        />
        <Button variant="primary" size="sm" onClick={apply} className="max-sm:min-h-11">
          查询
        </Button>
        <Button variant="ghost" size="sm" onClick={clear} className="max-sm:min-h-11">
          重置
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setReloadTick((t) => t + 1)}
          title="刷新"
          aria-label="刷新"
          className="oc-icon-btn-tactile max-sm:min-h-11"
        >
          <RotateCw size={15} className={loading ? "animate-spin" : undefined} />
        </Button>
      </FilterBar>

      {invalid && (
        <div
          role="alert"
          className="oc-callout oc-callout-warning flex items-start gap-3 rounded-xl px-4 py-3 text-body"
        >
          <span className="oc-icon-badge oc-icon-badge-warning mt-0.5 size-7 rounded-lg">
            <AlertTriangle size={14} />
          </span>
          <p className="min-w-0 flex-1 text-warning">主机 ID 需为标准 UUID 格式。</p>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="oc-callout oc-callout-danger flex items-start gap-3 rounded-xl px-4 py-3 text-body"
        >
          <span className="oc-icon-badge oc-icon-badge-danger mt-0.5 size-7 rounded-lg">
            <AlertTriangle size={14} />
          </span>
          <p className="min-w-0 flex-1 text-danger">
            加载失败：{apiErrorMessage(error, "加载失败")}
          </p>
        </div>
      )}

      <SectionCard
        title="主机操作审计"
        hint="主机运维全量操作流，点击任意行在右侧抽屉查看并连续翻阅详情"
        icon={Server}
        iconTone="info"
        action={
          !loading && (
            <span className="oc-badge-craft rounded-full bg-hover px-2.5 py-0.5 font-mono text-caption tabular-nums text-muted">
              已加载 {rows.length.toLocaleString("zh-CN")} 条
            </span>
          )
        }
        bodyClassName="p-0"
      >
        <DataTable
          variant="embedded"
          columns={columns}
          rows={rows}
          rowKey={(r) => String(r.id)}
          loading={loading}
          onRowClick={(_r, idx) => setSelectedIndex(idx)}
          emptyTitle="暂无主机审计记录"
          emptyHint="调整过滤条件或稍后再试。"
          footer={
            cursor ? (
              <div className="flex justify-center">
                <Button variant="secondary" size="sm" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? "加载中…" : "加载更多"}
                </Button>
              </div>
            ) : undefined
          }
        />
      </SectionCard>

      <AuditDetailSheet
        open={selected !== null}
        onClose={() => setSelectedIndex(null)}
        title="主机审计详情"
        description="支持键盘 ← / → 或底部按钮快捷切换上一条、下一条"
        icon={Server}
        iconTone="info"
        index={selectedIndex ?? -1}
        total={rows.length}
        onPrev={() => setSelectedIndex((i) => (i !== null && i > 0 ? i - 1 : i))}
        onNext={() =>
          setSelectedIndex((i) => (i !== null && i < rows.length - 1 ? i + 1 : i))
        }
      >
        {selected && <HostAuditDetail row={selected} />}
      </AuditDetailSheet>
    </div>
  );
}
