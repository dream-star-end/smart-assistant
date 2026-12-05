import { Check, KeyRound, Users } from 'lucide-react'
import { useEffect, useState } from 'react'
import { type Agent, MAIN_AGENT, agentFromApiRow } from '../lib/agents'
import { api } from '../lib/api'
import { expertLocalApi, localPrivateAgentToAgent } from '../lib/expertLocalApi'
import { PRODUCT_CAPABILITIES } from '../lib/productCapabilities'
import type { AuthSession } from '../lib/types'
import { cn } from '../lib/utils'
import { AgentAvatar } from './AgentAvatar'
import { Badge, Button, ListSkeleton, Modal } from './ui'

/**
 * B-positioning agent picker: lists the user's agents from /api/marketplace/my-agents
 * (default 全能助手 + installed market agents), not a hardcoded set. "从市场添加"
 * routes to the marketplace agent tab.
 *
 * 布局:「全能助手」(main,默认) 单独占满宽度作 featured 卡，其它已安装 agent + 市场入口
 * 走 2 列均匀网格；协作方式统一收口在模型选择面板，让本弹窗专注选专家、手机首屏即可看到预设专家。
 */
export function AgentPicker({
  open,
  current,
  auth,
  onClose,
  onPick,
  onAddFromMarket,
  onOpenPluginAuth,
  knownAgents,
}: {
  open: boolean
  current: Agent
  auth: AuthSession | null
  /** App 登录后已拉到的智能体目录:打开即按它排版,后台重拉只就地更新(OCV5-639)。 */
  knownAgents?: readonly Agent[]
  onClose: () => void
  onPick: (a: Agent) => void
  onAddFromMarket?: () => void
  /**
   * 未就绪智能体(Plugin 待授权 / 能力待修复)的恢复入口(C-06):传入则卡片内出现「去授权」并可点整卡跳转
   * (调用方通常接到管理中心插件页);不传则卡片只保留说明,不阻塞合入。
   */
  onOpenPluginAuth?: (agent: Agent) => void
}) {
  // 打开时网格先空着、预设卡异步长出来,弹层(垂直居中)会整体上移半行(OCV5-639)。
  // 有 App 已拉到的目录就直接用它排版。
  const [agents, setAgents] = useState<Agent[]>(() =>
    knownAgents?.some((a) => !a.isDefault) ? [...knownAgents] : [MAIN_AGENT],
  )
  const [privateIds, setPrivateIds] = useState<ReadonlySet<string>>(() => new Set())
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)

  useEffect(() => {
    if (open && auth) setLoading(true)
  }, [open, auth])

  useEffect(() => {
    if (!open || !auth || !loading) return
    let alive = true
    setLoadFailed(false)
    Promise.all([
      api.listMyAgents(auth),
      expertLocalApi.listLocalAgents(auth).catch(() => []),
    ])
      .then(([rows, localRows]) => {
        if (!alive) return
        const mapped = rows.map(agentFromApiRow)
        const existingIds = new Set(mapped.map((a) => a.id))
        const privateRows = localRows.filter(
          (row) => row.source === 'private' && !existingIds.has(row.id),
        )
        const privateMapped = privateRows.map(localPrivateAgentToAgent)
        setPrivateIds(new Set(privateRows.map((row) => row.id)))
        const merged = [...mapped, ...privateMapped]
        setAgents(merged.length > 0 ? merged : [MAIN_AGENT])
      })
      .catch(() => alive && setLoadFailed(true))
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [open, auth, loading])

  const defaultAgent = agents.find((a) => a.isDefault) ?? MAIN_AGENT
  const others = agents.filter((a) => !a.isDefault)
  const defaultActive = defaultAgent.id === current.id

  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="选择专家"
      description="全能助手与官方预设专家开箱即用，更多专家可前往专家页发现与召唤。"
      className="max-w-2xl"
    >
      {/* 已有列表时后台重拉不插提示行(插在最上面会把整块往下推,数据回来又弹回去,OCV5-639);
          首次加载(网格还空着)在网格位置放骨架卡(见下),避免先空后跳(C-33)。 */}
      {/* 全能助手(默认)—— featured 整块占满宽度,团队模式开关为其内嵌页脚 */}
      <div
        className={cn(
          'mb-3 overflow-hidden rounded-xl border transition-colors',
          defaultActive ? 'border-accent' : 'border-accent/35',
        )}
      >
        <button
          type="button"
          data-product-feature={PRODUCT_CAPABILITIES.agents.id}
          onClick={() => onPick(defaultAgent)}
          className={cn(
            'flex w-full items-start gap-3 p-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
            defaultActive ? 'bg-accent-soft' : 'bg-accent-soft/40 hover:bg-accent-soft',
          )}
        >
          <AgentAvatar
            agent={defaultAgent}
            className="size-10 rounded-full shadow-sm"
            iconSize={19}
          />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="text-title font-semibold text-fg">{defaultAgent.name}</span>
              {/* 徽章落在本就 bg-accent-soft 着色的默认卡上:soft 叠 soft 在深色只有 4.11:1(bg-accent/15 时 3.89),
                  改成与 SubscriptionDialog「当前」同款的实底 accent + -fg(浅 6.2 / 深 6.45),尺寸不变(a11y-C)。 */}
              <span className="rounded bg-accent px-1.5 py-0.5 text-micro font-medium text-accent-fg">
                默认
              </span>
              {defaultActive && <Check size={14} className="text-accent" />}
            </span>
            <span className="mt-0.5 line-clamp-2 text-meta leading-snug text-muted">
              {defaultAgent.description}
            </span>
          </span>
        </button>
      </div>

      {loadFailed && (
        <p role="alert" className="mb-2 text-caption text-warning">
          专家列表加载失败。
          <button type="button" className="ml-2 underline" onClick={() => setLoading(true)}>重试</button>
        </p>
      )}

      {/* 其它已安装 agent + 市场入口 —— 2 列均匀网格 */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" aria-busy={loading || undefined}>
        {/* 4 = 官方预设数:骨架和到达后的卡片占同样的行数,网格不长高。 */}
        {loading && others.length === 0 && <ListSkeleton variant="card" rows={4} className="contents" />}
        {others.map((a) => {
          const active = a.id === current.id
          const unavailable = a.ready === false
          const needsAuth = (a.needsAuthorization?.length ?? 0) > 0
          const whyId = `agent-unavailable-${a.id}`
          if (unavailable) {
            // 不可用卡此前整卡 disabled(C-06):不可聚焦、读屏读不到原因、也没有任何去处理的入口。
            // 现在保持可聚焦(aria-disabled 表达「不能选」),说明文案挂 aria-describedby,并在传入
            // onOpenPluginAuth 时提供「去授权」—— 整卡点击同样跳转,不会静默无反应。
            // 作为 agents 的教程 CTA 入口登记(data-product-feature):教程正文「按任务而不是名字选择」
            // 已描述待授权 / 待修复卡与「去授权 / 去处理」(t-1046,agents v5),q-1076 的临时降级到此恢复。
            return (
              <div
                key={a.id}
                data-testid={`agent-card-unavailable-${a.id}`}
                className="flex flex-col overflow-hidden rounded-xl border border-warning/35 bg-warning-soft/25"
              >
                <button
                  type="button"
                  data-product-feature={PRODUCT_CAPABILITIES.agents.id}
                  aria-disabled="true"
                  aria-describedby={whyId}
                  title={onOpenPluginAuth ? '前往授权 / 修复所需能力' : undefined}
                  onClick={() => onOpenPluginAuth?.(a)}
                  className={cn(
                    'flex w-full items-start gap-3 p-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                    onOpenPluginAuth ? 'hover:bg-warning-soft/60' : 'cursor-default',
                  )}
                >
                  <AgentAvatar agent={a} className="size-10 rounded-full opacity-80 shadow-sm" iconSize={19} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="text-title font-semibold text-fg">{a.name}</span>
                      {a.preset && <Badge tone="accent">预设</Badge>}
                      <Badge tone="warning">{needsAuth ? '插件待授权' : '能力待修复'}</Badge>
                    </span>
                    <span className="mt-0.5 line-clamp-2 text-meta leading-snug text-muted">
                      {a.description}
                    </span>
                    <span id={whyId} className="mt-1 block text-caption leading-snug text-warning">
                      {needsAuth
                        ? `有 ${a.needsAuthorization?.length ?? 0} 项插件待授权，完成授权后即可使用`
                        : '所需能力暂不可用，修复后即可使用'}
                    </span>
                  </span>
                </button>
                {onOpenPluginAuth && (
                  <div className="flex justify-end border-t border-warning/25 px-3 py-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      data-product-control
                      onClick={() => onOpenPluginAuth(a)}
                    >
                      <KeyRound size={13} />
                      {needsAuth ? '去授权' : '去处理'}
                    </Button>
                  </div>
                )}
              </div>
            )
          }
          // 目录重拉在途时卡片照常占位但先不接受点选(Codex r1):打开时用的是 App 缓存的目录,那张卡
          // 可能已被卸载或变成不可用;选中会立刻关窗,重拉结果随之作废,错选纠正不回来。
          return (
            <button
              type="button"
              data-product-feature={PRODUCT_CAPABILITIES.agents.id}
              key={a.id}
              aria-disabled={loading || undefined}
              onClick={() => {
                if (!loading) onPick(a)
              }}
              className={cn(
                'group flex items-start gap-3 rounded-xl border p-3.5 text-left outline-none transition-[transform,box-shadow,border-color,background-color] duration-150 ease-standard focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg',
                active
                  ? 'border-accent bg-accent-soft'
                  : loading
                    ? 'cursor-progress border-border bg-surface'
                    : 'border-border bg-surface hover:-translate-y-0.5 hover:border-border-strong hover:shadow-soft',
              )}
            >
              <AgentAvatar agent={a} className="size-10 rounded-full shadow-sm" iconSize={19} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="text-title font-semibold text-fg">{a.name}</span>
                  {a.preset && <Badge tone="accent">预设</Badge>}
                  {privateIds.has(a.id) && <Badge tone="info">私用</Badge>}
                  {active && <Check size={14} className="text-accent" />}
                </span>
                <span className="mt-0.5 line-clamp-2 text-meta leading-snug text-muted">
                  {a.description}
                </span>
              </span>
            </button>
          )
        })}

        {onAddFromMarket && (
          <button
            type="button"
            data-product-feature={PRODUCT_CAPABILITIES.agents.id}
            onClick={onAddFromMarket}
            className="group flex items-center justify-center gap-2 rounded-xl border border-dashed border-border p-3.5 text-section text-muted outline-none transition-colors hover:border-accent/50 hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Users size={16} />
            去专家页发现更多专家
          </button>
        )}
      </div>
    </Modal>
  )
}
