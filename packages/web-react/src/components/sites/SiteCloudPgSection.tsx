import { Cloud, Database, Sparkles, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { apiErrorMessage } from '../../lib/api'
import { type SitePgOverview, sitesApi } from '../../lib/sitesApi'
import type { AuthSession } from '../../lib/types'
import { Alert, Button, StatusPill, useConfirm, useToast } from '../ui'

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function SiteCloudPgSection({
  auth,
  slug,
  isOwner,
}: {
  auth: AuthSession
  slug: string
  isOwner: boolean
}) {
  const toast = useToast()
  const [confirm, confirmEl] = useConfirm()
  const [overview, setOverview] = useState<SitePgOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setErr(null)
    try {
      const res = await sitesApi.getSitePgOverview(auth, slug)
      setOverview(res)
    } catch {
      // Pool not enabled on this instance — keep section hidden cleanly
      setOverview(null)
    } finally {
      setLoading(false)
    }
  }, [auth, slug])

  useEffect(() => {
    void load()
  }, [load])

  if (loading || !overview || (!overview.poolAvailable && !overview.provisioned)) {
    return null
  }

  const handleProvision = async () => {
    setBusy(true)
    setErr(null)
    try {
      const res = await sitesApi.provisionSitePg(auth, slug)
      setOverview({ poolAvailable: true, provisioned: true, database: res.database })
      toast(`云端 PostgreSQL 已开通（节点 ${res.database.hostName}）`, 'success')
    } catch (error) {
      setErr(apiErrorMessage(error, '开通云端 PostgreSQL 失败'))
    } finally {
      setBusy(false)
    }
  }

  const handleDestroy = async () => {
    const ok = await confirm({
      title: '删除此站点的云端 PostgreSQL 数据库？',
      body: '将永久清空该站点在云端 PostgreSQL 中的所有表与数据，且无法撤销（内置 SQLite 不受影响）。',
      danger: true,
      confirmText: '确认删除',
    })
    if (!ok) return
    setBusy(true)
    setErr(null)
    try {
      await sitesApi.destroySitePg(auth, slug)
      setOverview((prev) => (prev ? { ...prev, provisioned: false, database: null } : null))
      toast('已删除该站点的云端 PostgreSQL 数据库', 'success')
    } catch (error) {
      setErr(apiErrorMessage(error, '删除云端数据库失败'))
    } finally {
      setBusy(false)
    }
  }

  const db = overview.database

  return (
    <div className="oc-surface-card overflow-hidden rounded-2xl">
      {confirmEl}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 bg-bg/50 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-info size-6 rounded-md" aria-hidden="true">
            <Cloud size={13} strokeWidth={1.75} />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-body font-semibold text-fg">
                云端 PostgreSQL（托管数据库池）
              </span>
              <StatusPill
                variant="pill"
                tone={overview.provisioned ? 'done' : 'idle'}
                label={overview.provisioned ? '已开通' : '未开通'}
              />
            </div>
            <p className="text-caption text-muted">
              突破内置 200 MiB SQLite 上限，提供独立隔离 PostgreSQL 16 数据库（默认 1 GiB
              起）与跨节点热迁移能力
            </p>
          </div>
        </div>
        {isOwner &&
          (overview.provisioned ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void handleDestroy()}
            >
              <Trash2 size={13} className="text-err" aria-hidden="true" />
              销毁云端库
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              className="rounded-full"
              disabled={busy}
              onClick={() => void handleProvision()}
            >
              <Sparkles size={13} aria-hidden="true" />
              {busy ? '正在分配节点…' : '一键开通云端 PG'}
            </Button>
          ))}
      </div>

      {err && (
        <div className="px-4 pt-3">
          <Alert tone="danger">{err}</Alert>
        </div>
      )}

      {db ? (
        <div className="space-y-3 p-4">
          <div className="grid grid-cols-2 gap-3 rounded-xl bg-bg/60 p-3 text-caption sm:grid-cols-4">
            <div>
              <div className="text-faint">所在节点</div>
              <div className="mt-0.5 font-mono font-medium text-fg">
                {db.hostName} ({db.hostRegion})
              </div>
            </div>
            <div>
              <div className="text-faint">隔离库名</div>
              <div className="mt-0.5 truncate font-mono font-medium text-fg">{db.dbName}</div>
            </div>
            <div>
              <div className="text-faint">已用 / 配额</div>
              <div className="mt-0.5 font-mono font-medium text-fg">
                {formatBytes(db.sizeBytes)} / {formatBytes(db.maxBytes)}
              </div>
            </div>
            <div>
              <div className="text-faint">状态</div>
              <div className="mt-0.5 font-medium text-fg">{db.status}</div>
            </div>
          </div>
          <div className="rounded-xl border border-border/70 bg-bg/40 p-3 text-caption text-muted">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-fg">
              <Database size={12} aria-hidden="true" />
              后端调用方式（无需配置连接串，自动路由）
            </div>
            <pre className="overflow-x-auto font-mono text-micro text-fg">
              {
                "const { rows } = await ctx.pg.query('SELECT id, title FROM posts WHERE status = $1', ['open'])"
              }
            </pre>
          </div>
        </div>
      ) : (
        <div className="px-4 py-3 text-caption text-muted">
          当前站点默认使用内置 SQLite（最大 200 MiB）。需要更大容量或 PostgreSQL
          事务/全文检索能力时，点击右上角即可一键从平台数据库池自动分配独立库。
        </div>
      )}
    </div>
  )
}
