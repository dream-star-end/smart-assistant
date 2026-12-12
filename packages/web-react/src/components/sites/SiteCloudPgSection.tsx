import { ArrowUpCircle, Bot, Cloud, Crown, Database, Sparkles, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { apiErrorMessage } from '../../lib/api'
import { type SitePgOverview, type SitePgTierSpec, sitesApi } from '../../lib/sitesApi'
import { requestSubscribeIntent } from '../../lib/subscribeIntent'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { Alert, Button, StatusPill, useConfirm, useToast } from '../ui'

const DEFAULT_PG_TIERS: SitePgTierSpec[] = [
  { planCode: 'lite', label: 'Lite', maxBytes: 500 * 1024 * 1024, quotaLabel: '500 MiB' },
  { planCode: 'pro', label: 'Pro', maxBytes: 1024 * 1024 * 1024, quotaLabel: '1 GiB' },
  { planCode: 'max', label: 'Max', maxBytes: 2 * 1024 * 1024 * 1024, quotaLabel: '2 GiB' },
  { planCode: 'ultra', label: 'Ultra', maxBytes: 5 * 1024 * 1024 * 1024, quotaLabel: '5 GiB' },
]

function formatStorageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) {
    const kib = bytes / 1024
    return `${Number.isInteger(kib) ? kib : Number(kib.toFixed(1))} KiB`
  }
  if (bytes < 1024 * 1024 * 1024) {
    const mib = bytes / (1024 * 1024)
    return `${Number.isInteger(mib) ? mib : Number(mib.toFixed(1))} MiB`
  }
  const gib = bytes / (1024 * 1024 * 1024)
  return `${Number.isInteger(gib) ? gib : Number(gib.toFixed(2))} GiB`
}

export function SiteCloudPgSection({
  auth,
  slug,
  isOwner,
  onAskAgent,
}: {
  auth: AuthSession
  slug: string
  isOwner: boolean
  onAskAgent?: (prompt: string) => void
}) {
  const toast = useToast()
  const [confirm, confirmEl] = useConfirm()
  const [overview, setOverview] = useState<SitePgOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [showUpgradeHint, setShowUpgradeHint] = useState(false)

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

  const entitlement = overview.entitlement
  const usage = isOwner ? entitlement?.sharedUsage : undefined
  const tiers = entitlement?.tiers?.length ? entitlement.tiers : DEFAULT_PG_TIERS
  const isEligible = !entitlement || entitlement.eligible

  const handleProvision = async () => {
    setBusy(true)
    setErr(null)
    try {
      const res = await sitesApi.provisionSitePg(auth, slug)
      setOverview((prev) => {
        const nextEntitlement = res.entitlement ?? prev?.entitlement
        return {
          poolAvailable: true,
          provisioned: true,
          database: res.database,
          entitlement: nextEntitlement,
          canSyncQuota: nextEntitlement
            ? nextEntitlement.eligible && nextEntitlement.maxBytes > res.database.maxBytes
            : false,
        }
      })
      toast(`云端 PostgreSQL 已开通（节点 ${res.database.hostName}）`, 'success')
    } catch (error) {
      setErr(apiErrorMessage(error, '开通云端 PostgreSQL 失败'))
    } finally {
      setBusy(false)
    }
  }

  const handleSyncQuota = async () => {
    setBusy(true)
    setErr(null)
    try {
      const res = await sitesApi.provisionSitePg(auth, slug)
      const nextEntitlement = res.entitlement ?? entitlement
      setOverview((prev) => ({
        poolAvailable: prev?.poolAvailable ?? true,
        provisioned: true,
        database: res.database,
        entitlement: nextEntitlement,
        canSyncQuota: nextEntitlement
          ? nextEntitlement.eligible && nextEntitlement.maxBytes > res.database.maxBytes
          : false,
      }))
      toast(
        `本站已同步账户共享上限至 ${formatStorageSize(res.database.maxBytes)}`,
        'success',
      )
    } catch (error) {
      setErr(apiErrorMessage(error, '扩容云端 PostgreSQL 失败'))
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
      await load()
      toast('已删除该站点的云端 PostgreSQL 数据库', 'success')
    } catch (error) {
      setErr(apiErrorMessage(error, '删除云端数据库失败'))
    } finally {
      setBusy(false)
    }
  }

  const handleUpgradeClick = () => {
    requestSubscribeIntent('lite')
    setShowUpgradeHint(true)
    toast('请前往「设置 → 账户与订阅」升级 Lite 即可解锁 500 MiB 云端 PG', 'info')
  }

  const handleAskAgentProvision = () => {
    onAskAgent?.(
      `请帮我给站点 ${slug} 开通云端 PostgreSQL 数据库，并说明如何在后端使用 ctx.pg 读写数据。`,
    )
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
              每个站点使用独立的 PostgreSQL 16 数据库。所有站点共享站点所有者的套餐容量，按实际占用计量，不影响内置 SQLite。
            </p>
          </div>
        </div>
        {isOwner &&
          (overview.provisioned ? (
            <div className="flex flex-wrap items-center gap-2">
              {overview.canSyncQuota && entitlement && (
                <Button
                  type="button"
                  size="sm"
                  className="rounded-full"
                  disabled={busy}
                  onClick={() => void handleSyncQuota()}
                >
                  <ArrowUpCircle size={13} aria-hidden="true" />
                  {busy ? '正在扩容…' : `扩容至 ${entitlement.quotaLabel}`}
                </Button>
              )}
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
            </div>
          ) : isEligible ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                className="rounded-full"
                disabled={busy || usage?.remainingBytes === 0}
                onClick={() => void handleProvision()}
              >
                <Sparkles size={13} aria-hidden="true" />
                {busy
                  ? '正在分配节点…'
                  : '一键开通云端 PG'}
              </Button>
              {onAskAgent && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="rounded-full"
                  disabled={busy}
                  onClick={handleAskAgentProvision}
                >
                  <Bot size={13} aria-hidden="true" />
                  让 AI 帮我开通
                </Button>
              )}
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="rounded-full"
              onClick={handleUpgradeClick}
            >
              <Crown size={13} className="text-accent" aria-hidden="true" />
              仅会员可用 · 升级 Lite 起
            </Button>
          ))}
      </div>

      {err && (
        <div className="px-4 pt-3">
          <Alert tone="danger">{err}</Alert>
        </div>
      )}

      <div className="space-y-3 p-4">
        {usage && entitlement && (entitlement.eligible || usage.siteCount > 0) && (
          <div className="space-y-1 text-caption text-muted">
            <div className="font-medium tabular-nums text-fg">
              账户共享用量：{formatStorageSize(usage.usedBytes)} / {formatStorageSize(entitlement.maxBytes)}
            </div>
            <div>
              {usage.siteCount} 个站点共用 · 剩余 {formatStorageSize(usage.remainingBytes)}
              {usage.remainingBytes === 0 && '。空间已用完，请释放空间或升级套餐。'}
            </div>
          </div>
        )}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {tiers.map((tier) => {
            const isCurrent = entitlement?.tierKey === tier.planCode
            return (
              <div
                key={tier.planCode}
                data-current-tier={isCurrent ? 'true' : 'false'}
                className={cn(
                  'rounded-xl border px-3 py-2 transition-colors',
                  isCurrent
                    ? 'border-accent/60 bg-accent-soft/40'
                    : 'border-border/60 bg-bg/40',
                )}
              >
                <div className="flex items-center justify-between gap-1">
                  <span
                    className={cn(
                      'text-caption font-medium',
                      isCurrent ? 'text-fg' : 'text-muted',
                    )}
                  >
                    {tier.label}
                  </span>
                  {isCurrent && (
                    <span className="oc-badge-craft rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-semibold text-accent">
                      当前档位
                    </span>
                  )}
                </div>
                <div className="mt-1 font-mono text-body font-semibold tabular-nums text-fg">
                  {tier.quotaLabel}
                </div>
              </div>
            )
          })}
        </div>

        {entitlement && !entitlement.eligible && (
          <div className="space-y-2">
            <p className="text-caption text-muted">
              当前为免费版（默认内置 200 MiB SQLite），升级至 Lite
              及以上会员即可开通对应容量的独立云端 PostgreSQL；也可直接在对话中让 AI 帮你自助开通。
            </p>
            {showUpgradeHint && (
              <Alert tone="info" density="compact">
                已为你预选 Lite 套餐，请前往「设置 → 账户与订阅」完成升级，即可解锁 500 MiB 云端
                PostgreSQL。
              </Alert>
            )}
          </div>
        )}

        {db ? (
          <div className="space-y-3">
            {overview.canSyncQuota && entitlement && (
              <Alert tone="info" density="compact">
                你的会员等级已升级至 {entitlement.planName}，可将当前库上限从{' '}
                {formatStorageSize(db.maxBytes)} 升级至 {entitlement.quotaLabel}（不增加账户共享总额）。
              </Alert>
            )}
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
                <div className="text-faint">本站占用</div>
                <div className="mt-0.5 font-mono font-medium tabular-nums text-fg">
                  {formatStorageSize(db.sizeBytes)}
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
              <p className="mt-2 text-caption text-muted">
                在对话中也可让 AI 直接用 <code className="font-mono text-fg">oc-site pg</code>{' '}
                管理库与建表。
              </p>
            </div>
          </div>
        ) : (
          isEligible && (
            <div className="rounded-xl border border-border/60 bg-bg/40 px-3.5 py-2.5 text-caption text-muted">
              当前站点默认使用内置 SQLite（最大 200 MiB）。需要更大容量或 PostgreSQL
              事务/全文检索能力时，既可点击上方按钮一键开通，也可直接在对话中告诉 AI「帮我给站点开通云端
              PG」由 Agent 自助开通并完成表结构初始化。
            </div>
          )
        )}
      </div>
    </div>
  )
}
