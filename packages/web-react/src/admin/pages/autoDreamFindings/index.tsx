import { Archive, CheckCircle2, RefreshCw, Sparkles, Users, UserX, WandSparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Badge, Button, Input, Modal, useConfirm, useToast } from "../../../components/ui";
import { Select } from "../../../components/ui/Select";
import { cn } from "../../../lib/utils";
import {
  AdvancedDetailsSection,
  type Column,
  DataTable,
  LevelBadge,
  PageHeader,
  StatCard,
  StatCardRow,
  TimeAgo,
} from "../../components";
import { adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";
import { getAdminPage } from "../../routesMeta";

type Finding = {
  id: string
  fingerprint: string
  taxonomy: string
  capability_id: string
  severity: 'low' | 'medium' | 'high'
  title: string
  problem: string
  impact: string
  recommendation: string
  status: 'new' | 'triaged' | 'planned' | 'resolved' | 'dismissed'
  occurrence_count: string
  affected_user_count: string
  run_count: string
  evidence_confidence: 'single_source' | 'corroborated'
  first_seen_at: string
  last_seen_at: string
  last_model: string
  owner: string | null
}

type FindingStatus = Finding['status']
type SeenWithin = '1h' | '24h' | '7d' | '30d' | 'all'

const STATUS_LABEL: Record<Finding["status"], string> = {
  new: "新发现",
  triaged: "已分诊",
  planned: "已计划",
  resolved: "已解决",
  dismissed: "已忽略",
};

const TAXONOMY_LABEL: Record<string, string> = {
  reliability: "稳定性",
  performance: "性能与响应",
  usability: "交互体验",
  quality: "回答质量",
  safety: "安全合规",
  billing: "计费与额度",
  workflow: "任务流转",
};

export default function AutoDreamFindingsPage() {
  const meta = getAdminPage("autoDreamFindings");
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const [rows, setRows] = useState<Finding[]>([])
  const [total, setTotal] = useState(0)
  const [status, setStatus] = useState('all')
  const [traffic, setTraffic] = useState('production_user')
  const [model, setModel] = useState('current')
  const [seenWithin, setSeenWithin] = useState<SeenWithin>('30d')
  const [minAffectedUsers, setMinAffectedUsers] = useState('1')
  const [ownerFilter, setOwnerFilter] = useState('')
  const [resolvedModel, setResolvedModel] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [loading, setLoading] = useState(true)
  const [updating, setUpdating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Finding | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [editOwner, setEditOwner] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const result = await adminGet<{ rows: Finding[]; total: number; model: string | null }>(
        '/auto-dream-findings',
        {
          status,
          traffic_class: traffic,
          model,
          seen_within: seenWithin,
          min_affected_users: minAffectedUsers,
          owner: ownerFilter || undefined,
          limit: 100,
          offset: page * 100,
        },
      )
      setRows(result.rows)
      setSelectedIds(new Set())
      setTotal(result.total)
      setResolvedModel(result.model)
    } catch (err) {
      setError(apiErrorMessage(err, '无法加载平台优化发现'))
    } finally {
      setLoading(false)
    }
  }, [minAffectedUsers, model, ownerFilter, page, seenWithin, status, traffic])

  useEffect(() => {
    void load()
  }, [load])

  const visibleRows = useMemo(
    () => [...rows].sort((a, b) => {
      const recency = new Date(b.last_seen_at).getTime() - new Date(a.last_seen_at).getTime()
      if (recency !== 0) return recency
      return Number(b.affected_user_count) - Number(a.affected_user_count)
    }),
    [rows],
  )
  const summary = useMemo(() => ({
    affected: visibleRows.reduce((sum, row) => sum + Number(row.affected_user_count), 0),
    corroborated: visibleRows.filter((row) => row.evidence_confidence === 'corroborated').length,
    unowned: visibleRows.filter((row) => !row.owner).length,
  }), [visibleRows])

  const columns: Column<Finding>[] = [
    {
      key: 'selected',
      title: (
        <input
          type="checkbox"
          aria-label="选择当前页全部发现"
          checked={visibleRows.length > 0 && visibleRows.every((row) => selectedIds.has(row.id))}
          onChange={(event) => setSelectedIds(
            event.target.checked ? new Set(visibleRows.map((row) => row.id)) : new Set(),
          )}
          className="h-4 w-4 accent-accent"
        />
      ),
      width: 44,
      render: (row) => (
        <input
          type="checkbox"
          aria-label={`选择发现 ${row.title}`}
          checked={selectedIds.has(row.id)}
          onClick={(event) => event.stopPropagation()}
          onChange={(event) => setSelectedIds((current) => {
            const next = new Set(current)
            if (event.target.checked) next.add(row.id)
            else next.delete(row.id)
            return next
          })}
          className="h-4 w-4 accent-accent"
        />
      ),
    },
    {
      key: "severity",
      title: "级别",
      width: 72,
      render: (row) => <LevelBadge level={row.severity} />,
    },
    {
      key: "title",
      title: "平台优化发现",
      render: (row) => (
        <div className="min-w-[18rem]">
          <div className="font-medium">{row.title}</div>
          <div className="mt-0.5 text-caption text-faint">
            分类：{TAXONOMY_LABEL[row.taxonomy] ?? row.taxonomy}
          </div>
          <div className="mt-1 font-mono text-micro text-faint" title={row.fingerprint}>
            问题聚类 #{row.fingerprint.slice(0, 12)}
          </div>
        </div>
      ),
    },
    {
      key: 'evidence_confidence',
      title: '证据',
      width: 96,
      render: (row) => (
        <Badge tone={row.evidence_confidence === 'corroborated' ? 'success' : 'neutral'}>
          {row.evidence_confidence === 'corroborated' ? '多源印证' : '单一来源'}
        </Badge>
      ),
    },
    {
      key: 'affected_user_count',
      title: '影响用户',
      align: 'right',
      render: (row) => <span className="tabular-nums">{row.affected_user_count}</span>,
    },
    {
      key: 'occurrence_count',
      title: '信号',
      align: 'right',
      render: (row) => <span className="tabular-nums">{row.occurrence_count}</span>,
    },
    {
      key: 'owner',
      title: '负责人',
      width: 104,
      render: (row) => row.owner ? <Badge tone="info">{row.owner}</Badge> : <span className="text-faint">未指派</span>,
    },
    {
      key: 'status',
      title: '状态',
      render: (row) => (
        <Badge tone={row.status === 'resolved' ? 'success' : 'neutral'}>
          {STATUS_LABEL[row.status]}
        </Badge>
      ),
    },
    {
      key: 'last_seen_at',
      title: '最近发现',
      render: (row) => <TimeAgo value={row.last_seen_at} />,
    },
  ]

  async function updateFinding(patch: { status?: FindingStatus; owner?: string | null }) {
    if (!selected) return;
    setUpdating(true);
    setError(null);
    try {
      await adminSend("PATCH", `/auto-dream-findings/${selected.id}`, patch);
      if (patch.status) {
        toast(`已将「${selected.title}」更新为「${STATUS_LABEL[patch.status]}」`, "success");
      } else if ("owner" in patch) {
        toast(patch.owner ? `已指派负责人为 ${patch.owner}` : "已取消负责人指派", "success");
      }
      setSelected(null);
      await load();
    } catch (err) {
      const msg = apiErrorMessage(err, "更新发现状态失败");
      setError(msg);
      toast(msg, "error");
    } finally {
      setUpdating(false);
    }
  }

  async function updateBatch(ids: string[], patch: { status?: FindingStatus; owner?: string | null }) {
    if (ids.length === 0 || updating) return;
    const statusText = patch.status ? STATUS_LABEL[patch.status] : "更新";
    const ok = await confirm({
      title: `批量${patch.status === "dismissed" ? "忽略" : "更新"} ${ids.length} 条优化发现？`,
      body: `将把选中的 ${ids.length} 条发现统一标记为「${statusText}」，操作会立即写入队列（后续仍可在筛选中找回并重新变更状态）。`,
      danger: patch.status === "dismissed",
      confirmText: `确认${patch.status === "dismissed" ? "批量忽略" : "更新"}`,
    });
    if (!ok) return;
    setUpdating(true);
    setError(null);
    try {
      await adminSend("PATCH", "/auto-dream-findings/batch", { ids, ...patch });
      toast(`已批量更新 ${ids.length} 条发现为「${statusText}」`, "success");
      await load();
    } catch (err) {
      const msg = apiErrorMessage(err, "批量更新发现失败");
      setError(msg);
      toast(msg, "error");
    } finally {
      setUpdating(false);
    }
  }

  const staleSingleSourceIds = visibleRows
    .filter((row) => row.evidence_confidence === 'single_source')
    .filter((row) => Date.now() - new Date(row.last_seen_at).getTime() > 30 * 24 * 60 * 60 * 1000)
    .map((row) => row.id)

  return (
    <div className="flex flex-col gap-5">
      {confirmEl}
      <PageHeader
        icon={WandSparkles}
        title={meta.title}
        desc={`${meta.desc} · 共 ${total} 项`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label="流量来源筛选"
              variant="subtle"
              inputSize="sm"
              className="w-auto min-w-[7.25rem]"
              value={traffic}
              onValueChange={(next) => {
                setTraffic(next)
                setPage(0)
              }}
              options={[
                { value: 'production_user', label: '真实用户' },
                { value: 'all', label: '全部流量' },
                { value: 'internal_admin', label: '内部管理员' },
                { value: 'synthetic_canary', label: '合成灰度' },
                { value: 'e2e', label: 'E2E' },
              ]}
            />
            <Select
              aria-label="发现时间范围"
              variant="subtle"
              inputSize="sm"
              className="w-auto min-w-[7.5rem]"
              value={seenWithin}
              onValueChange={(next) => {
                setSeenWithin(next as SeenWithin)
                setPage(0)
              }}
              options={[
                { value: '1h', label: '最近 1 小时' },
                { value: '24h', label: '最近 24 小时' },
                { value: '7d', label: '最近 7 天' },
                { value: '30d', label: '最近 30 天' },
                { value: 'all', label: '展开全部历史' },
              ]}
            />
            <Select
              aria-label="最低影响用户数"
              variant="subtle"
              inputSize="sm"
              className="w-auto min-w-[7.5rem]"
              value={minAffectedUsers}
              onValueChange={(next) => {
                setMinAffectedUsers(next)
                setPage(0)
              }}
              options={[
                { value: '1', label: '至少 1 位用户' },
                { value: '2', label: '至少 2 位用户' },
                { value: '5', label: '至少 5 位用户' },
              ]}
            />
            <Input
              aria-label="按负责人筛选"
              value={ownerFilter}
              onChange={(event) => { setOwnerFilter(event.target.value); setPage(0) }}
              placeholder="负责人筛选"
              className="oc-field-control h-9 w-36"
            />
            <Select
              aria-label="模型范围筛选"
              variant="subtle"
              inputSize="sm"
              className="w-auto min-w-[8.5rem]"
              value={model}
              onValueChange={(next) => {
                setModel(next)
                setPage(0)
              }}
              options={[
                {
                  value: 'current',
                  label: `当前模型${resolvedModel ? ` · ${resolvedModel}` : ''}`,
                },
                { value: 'all', label: '全部模型（含历史）' },
              ]}
            />
            <Select
              aria-label="处理状态筛选"
              variant="subtle"
              inputSize="sm"
              className="w-auto min-w-[6.75rem]"
              value={status}
              onValueChange={(next) => {
                setStatus(next)
                setPage(0)
              }}
              options={[
                { value: 'all', label: '全部状态' },
                ...Object.entries(STATUS_LABEL).map(([value, label]) => ({
                  value,
                  label,
                })),
              ]}
            />
            <span className="text-xs tabular-nums text-faint">
              {total === 0 ? '0' : `${page * 100 + 1}–${Math.min(total, (page + 1) * 100)}`} /{' '}
              {total}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={page === 0}
              onClick={() => setPage((value) => value - 1)}
            >
              上一页
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={(page + 1) * 100 >= total}
              onClick={() => setPage((value) => value + 1)}
            >
              下一页
            </Button>
            <Button variant="secondary" size="sm" onClick={() => void load()}>
              <RefreshCw size={14} /> 刷新
            </Button>
          </div>
        }
      />
      {error && <Alert tone="danger">{error}</Alert>}
      {seenWithin === 'all' && (
        <Alert tone="warning">
          已展开全部历史积压。默认视图只看当前模型最近 30 天，避免陈旧单一来源淹没近期多用户信号。
        </Alert>
      )}
      <StatCardRow>
        <StatCard label="当前筛选总数" value={total} icon={Sparkles} tone="accent" loading={loading} />
        <StatCard label="当前页影响用户" value={summary.affected} icon={Users} tone="info" hint="聚合计数，可能跨发现重复" loading={loading} />
        <StatCard label="多源印证" value={summary.corroborated} icon={CheckCircle2} tone="success" loading={loading} />
        <StatCard label="当前页未指派" value={summary.unowned} icon={UserX} tone={summary.unowned > 0 ? 'warning' : 'success'} loading={loading} />
      </StatCardRow>
      <div className="oc-surface-recessed flex flex-wrap items-center gap-2.5 rounded-xl px-3.5 py-2.5">
        <span className="text-meta font-medium tabular-nums text-muted">已选择 {selectedIds.size} 项</span>
        <Button size="sm" variant="secondary" disabled={selectedIds.size === 0 || updating} onClick={() => void updateBatch([...selectedIds], { status: 'triaged' })}>
          批量分诊
        </Button>
        <Button size="sm" variant="secondary" disabled={selectedIds.size === 0 || updating} onClick={() => void updateBatch([...selectedIds], { status: 'dismissed' })}>
          批量忽略
        </Button>
        {seenWithin === 'all' && (
          <Button size="sm" variant="secondary" disabled={staleSingleSourceIds.length === 0 || updating} onClick={() => void updateBatch(staleSingleSourceIds, { status: 'dismissed' })}>
            <Archive size={14} />
            <span className="tabular-nums">归档当前页陈旧单源（{staleSingleSourceIds.length}）</span>
          </Button>
        )}
        <span className="text-caption text-faint">“归档”复用既有「已忽略」状态，不创建第二套生命周期。</span>
      </div>
      <DataTable
        rows={visibleRows}
        columns={columns}
        rowKey={(row) => row.id}
        loading={loading}
        emptyTitle="暂无平台优化发现"
        emptyHint="用户同意 Auto‑Dream V2 后，匿名发现会自动聚合到这里。"
        onRowClick={(row) => { setSelected(row); setEditOwner(row.owner ?? '') }}
      />
      {selected && (
        <Modal
          open
          onOpenChange={(open) => !open && setSelected(null)}
          title={selected.title}
          description={`${TAXONOMY_LABEL[selected.taxonomy] ?? selected.taxonomy} · ${selected.affected_user_count} 位用户 · ${selected.run_count} 次运行`}
          className="max-w-2xl"
          footer={
            <>
              <Button
                variant="ghost"
                disabled={updating}
                onClick={() => void updateFinding({ status: 'dismissed' })}
              >
                忽略
              </Button>
              <Button
                variant="ghost"
                disabled={updating}
                onClick={() => void updateFinding({ status: 'triaged' })}
              >
                已分诊
              </Button>
              <Button
                variant="ghost"
                disabled={updating}
                onClick={() => void updateFinding({ status: 'planned' })}
              >
                纳入计划
              </Button>
              <Button
                variant="primary"
                disabled={updating}
                onClick={() => void updateFinding({ status: 'resolved' })}
              >
                标记解决
              </Button>
            </>
          }
        >
          <FindingDetailBody
            selected={selected}
            editOwner={editOwner}
            updating={updating}
            onEditOwnerChange={setEditOwner}
            onSaveOwner={() => void updateFinding({ owner: editOwner.trim() || null })}
          />
        </Modal>
      )}
    </div>
  )
}

function FindingDetailBody({
  selected,
  editOwner,
  updating,
  onEditOwnerChange,
  onSaveOwner,
}: {
  selected: Finding;
  editOwner: string;
  updating: boolean;
  onEditOwnerChange: (value: string) => void;
  onSaveOwner: () => void;
}) {
  return (
    <div className="space-y-3.5 text-sm leading-relaxed">
      <Field title="问题" value={selected.problem} />
      <Field title="用户影响" value={selected.impact} />
      <div className="oc-callout oc-callout-info rounded-xl px-3.5 py-3">
        <div className="mb-1 text-xs font-semibold text-faint">建议</div>
        <p className="text-fg">{selected.recommendation}</p>
      </div>
      <div
        className={cn(
          'oc-callout rounded-xl px-3.5 py-3',
          selected.evidence_confidence === 'corroborated'
            ? 'oc-callout-success'
            : 'oc-callout-warning',
        )}
      >
        <div className="mb-1 text-xs font-semibold text-faint">证据置信</div>
        <p className="text-fg">
          {selected.evidence_confidence === 'corroborated'
            ? '来自至少 2 位匿名用户、2 次独立运行；与严重级别分开判断。'
            : '当前仅有单一来源；保留信号但不据此放大结论。'}
        </p>
      </div>
      <div className="oc-surface-recessed rounded-xl p-3.5">
        <div className="mb-1.5 text-xs font-semibold text-faint">负责人</div>
        <div className="flex gap-2">
          <Input
            aria-label="发现负责人"
            value={editOwner}
            onChange={(event) => onEditOwnerChange(event.target.value)}
            placeholder="留空取消指派"
            disabled={updating}
            className="oc-field-control"
          />
          <Button variant="secondary" disabled={updating || editOwner.trim() === (selected.owner ?? '')} onClick={onSaveOwner}>
            保存负责人
          </Button>
        </div>
      </div>
      <AdvancedDetailsSection
        title="技术附加信息"
        hint="能力标识、分类代码与问题聚类指纹"
      >
        <div className="space-y-2.5 text-caption">
          <div className="flex flex-wrap gap-3 text-muted">
            <span>能力标识：<span className="font-mono text-fg">{selected.capability_id}</span></span>
            <span>分类代码：<span className="font-mono text-fg">{selected.taxonomy}</span></span>
          </div>
          <div className="oc-code-shell">
            <div className="oc-code-shell-header px-3.5 py-1.5 text-xs font-semibold text-faint">
              问题聚类指纹
            </div>
            <p className="select-all break-all px-3.5 py-2.5 font-mono text-meta text-fg">
              {selected.fingerprint}
            </p>
          </div>
        </div>
      </AdvancedDetailsSection>
      <p className="text-xs text-faint">
        仅展示匿名闭集摘要，不含用户 ID、原始会话、日志正文、工具参数或凭证。
      </p>
    </div>
  );
}

function Field({ title, value }: { title: string; value: string }) {
  return (
    <div className="oc-surface-recessed rounded-xl px-3.5 py-3">
      <div className="mb-1 text-xs font-semibold text-faint">{title}</div>
      <p className="text-fg">{value}</p>
    </div>
  )
}
