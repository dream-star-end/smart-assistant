import {
  Activity,
  Archive,
  Database,
  HardDrive,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { Badge, Button, Spinner, useConfirm, useToast } from '../../../components/ui'
import { PageHeader, SectionCard, StatCard, StatCardRow } from '../../components'
import { adminGet, adminSend, apiErrorMessage } from '../../lib/adminApi'
import { useAdminPoll } from '../../lib/useAdminPoll'
import { getAdminPage } from '../../routesMeta'
import { AddSiteDbHostModal, HostDatabasesModal } from './SiteDbHostModals'
import { type SiteDbHostRow, formatBytesCompact, hostStatusLabel, hostStatusTone } from './types'

const POLL_MS = 30_000

export default function SiteDbHostsPage() {
  const meta = getAdminPage('siteDbHosts')
  const toast = useToast()
  const [confirm, confirmEl] = useConfirm()

  const [addOpen, setAddOpen] = useState(false)
  const [dbsHost, setDbsHost] = useState<SiteDbHostRow | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const list = useAdminPoll(() => adminGet<{ hosts: SiteDbHostRow[] }>('/v3/site-db-hosts'), {
    intervalMs: POLL_MS,
  })
  const rows = list.data?.hosts ?? []

  const kpis = useMemo(() => {
    let ready = 0
    let activeDbs = 0
    let capacity = 0
    let diskAvail = 0
    for (const h of rows) {
      if (h.status === 'ready') ready += 1
      activeDbs += h.activeDatabases
      capacity += h.maxDatabases
      diskAvail += h.diskAvailBytes ?? 0
    }
    return { ready, activeDbs, capacity, diskAvail }
  }, [rows])

  const runAction = async (
    host: SiteDbHostRow,
    action: 'probe' | 'drain' | 'ready' | 'backup' | 'remove',
    okMsg: string,
  ) => {
    setBusyId(`${host.id}:${action}`)
    try {
      await adminSend('POST', `/v3/site-db-hosts/${encodeURIComponent(host.id)}/${action}`, {})
      toast(okMsg, 'success')
      list.refresh()
    } catch (err) {
      toast(apiErrorMessage(err, '操作失败'), 'error')
    } finally {
      setBusyId(null)
    }
  }

  const handleRemove = async (host: SiteDbHostRow) => {
    const ok = await confirm({
      title: `移除数据库节点 ${host.name}？`,
      body: '仅移除节点池登记记录，不会删除目标机本地文件。要求节点已处于「排水中」且托管站点库数为 0。',
      danger: true,
      confirmText: '确认移除',
    })
    if (!ok) return
    await runAction(host, 'remove', `节点 ${host.name} 已从池中移除`)
  }

  return (
    <div className="space-y-6">
      {confirmEl}
      <PageHeader
        title={meta.title}
        desc={meta.desc}
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => list.refresh()}
              disabled={list.loading}
            >
              <RefreshCw
                size={14}
                className={list.loading ? 'animate-spin' : ''}
                aria-hidden="true"
              />
              刷新
            </Button>
            <Button type="button" size="sm" onClick={() => setAddOpen(true)}>
              <Plus size={14} aria-hidden="true" />
              新增数据库节点
            </Button>
          </div>
        }
      />

      <StatCardRow>
        <StatCard
          label="节点总数"
          value={rows.length}
          hint={`${kpis.ready} 台在线接流`}
          icon={Database}
        />
        <StatCard
          label="托管站点库"
          value={kpis.activeDbs}
          hint={`池容量上限 ${kpis.capacity} 个`}
          icon={Activity}
        />
        <StatCard
          label="池可用磁盘"
          value={formatBytesCompact(kpis.diskAvail)}
          hint="所有纳管节点剩余可用 SSD 汇总"
          icon={HardDrive}
        />
      </StatCardRow>

      {list.error && (
        <div className="rounded-xl border border-err/30 bg-err/10 px-4 py-3 text-body text-err">
          {apiErrorMessage(list.error, '加载节点池失败')}
        </div>
      )}

      <SectionCard
        title="PostgreSQL 多租户节点池"
        hint="站点代码统一通过 ctx.pg 访问动态路由表，随时可增删机器或单站跨机热迁移，对业务代码零改动"
      >
        {list.loading && rows.length === 0 ? (
          <div className="flex items-center justify-center py-12">
            <Spinner />
          </div>
        ) : rows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border py-12 text-center">
            <p className="text-body font-medium text-fg">尚未登记任何站点数据库节点</p>
            <p className="mt-1 text-caption text-muted">
              在新机器执行 scripts/site-db-host-bootstrap.sh
              后，点击右上角「新增数据库节点」即可入池
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {rows.map((h) => {
              const diskPct =
                h.diskTotalBytes && h.diskUsedBytes
                  ? Math.min(100, Math.round((h.diskUsedBytes / h.diskTotalBytes) * 100))
                  : null
              const isBusy = busyId?.startsWith(`${h.id}:`) ?? false
              return (
                <div
                  key={h.id}
                  className="flex flex-col justify-between gap-4 rounded-2xl border border-border bg-surface p-4"
                >
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-section font-semibold text-fg">{h.name}</span>
                          <Badge tone={hostStatusTone(h.status)}>{hostStatusLabel(h.status)}</Badge>
                          <Badge tone="neutral">{h.region}</Badge>
                        </div>
                        <p className="mt-0.5 font-mono text-caption text-muted">{h.agentUrl}</p>
                      </div>
                      <div className="flex items-center gap-1.5 text-caption">
                        <Badge tone={h.pgOk ? 'success' : 'danger'}>
                          PG {h.pgOk ? 'OK' : 'DOWN'}
                        </Badge>
                        <Badge tone={h.pgbouncerOk ? 'success' : 'danger'}>
                          PgBouncer {h.pgbouncerOk ? 'OK' : 'DOWN'}
                        </Badge>
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-2 rounded-xl bg-bg/60 p-3 text-caption">
                      <div>
                        <div className="text-faint">托管库数</div>
                        <div className="mt-0.5 font-mono font-semibold text-fg">
                          {h.activeDatabases} / {h.maxDatabases}
                        </div>
                      </div>
                      <div>
                        <div className="text-faint">可用磁盘</div>
                        <div className="mt-0.5 font-mono font-semibold text-fg">
                          {formatBytesCompact(h.diskAvailBytes)}
                          {diskPct !== null ? ` (${100 - diskPct}%)` : ''}
                        </div>
                      </div>
                      <div>
                        <div className="text-faint">异地备份</div>
                        <div className="mt-0.5 font-medium text-fg">
                          {h.lastBackupAt
                            ? h.lastBackupOk
                              ? h.backupRemoteConfigured
                                ? '远端已同步'
                                : '仅本地快照'
                              : '最近失败'
                            : '待首次运行'}
                        </div>
                      </div>
                    </div>

                    {diskPct !== null && (
                      <div className="space-y-1">
                        <div className="flex justify-between text-caption text-muted">
                          <span>磁盘使用率</span>
                          <span className="font-mono">
                            {formatBytesCompact(h.diskUsedBytes)} /{' '}
                            {formatBytesCompact(h.diskTotalBytes)} ({diskPct}%)
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
                          <div
                            className={`h-full rounded-full ${
                              diskPct >= 85 ? 'bg-err' : diskPct >= 70 ? 'bg-warn' : 'bg-accent'
                            }`}
                            style={{ width: `${diskPct}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {h.lastHealthError && (
                      <p className="rounded-lg bg-err/10 px-2.5 py-1.5 text-caption text-err">
                        探活异常：{h.lastHealthError}
                      </p>
                    )}
                    {h.note && <p className="text-caption text-muted">备注：{h.note}</p>}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={isBusy}
                        onClick={() => void runAction(h, 'probe', `节点 ${h.name} 实时探活已更新`)}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                        探活
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={isBusy}
                        onClick={() => setDbsHost(h)}
                      >
                        <Database size={13} aria-hidden="true" />
                        站点库 / 迁移
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={isBusy}
                        onClick={() => void runAction(h, 'backup', `节点 ${h.name} 已完成一次备份`)}
                      >
                        <Archive size={13} aria-hidden="true" />
                        立即备份
                      </Button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {h.status === 'ready' ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(
                              h,
                              'drain',
                              `节点 ${h.name} 已切入排水模式（停止接新站）`,
                            )
                          }
                        >
                          <PauseCircle size={13} aria-hidden="true" />
                          排水
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(h, 'ready', `节点 ${h.name} 已恢复在线接流`)
                          }
                        >
                          <PlayCircle size={13} aria-hidden="true" />
                          恢复接流
                        </Button>
                      )}
                      {h.status !== 'ready' && h.activeDatabases === 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() => void handleRemove(h)}
                        >
                          <Trash2 size={13} className="text-err" aria-hidden="true" />
                          移除
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </SectionCard>

      <AddSiteDbHostModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onAdded={() => list.refresh()}
      />
      <HostDatabasesModal
        host={dbsHost}
        allHosts={rows}
        onClose={() => setDbsHost(null)}
        onMigrated={() => list.refresh()}
      />
    </div>
  )
}
