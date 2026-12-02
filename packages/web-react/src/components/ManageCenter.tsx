import { ArrowUpRight, Brain, CircleHelp, Clock, LogIn, Plug, Puzzle } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useMdViewport } from '../hooks/useMdViewport'
import { MANAGE_TABS, type ManageTab, SCOPED_MANAGE_TABS } from '../lib/manageTabs'
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from '../lib/productCapabilities'
import type { AuthSession } from '../lib/types'
import { CronPanel } from './manage/CronPanel'
import { MemoryPanel } from './manage/MemoryPanel'
import { SkillsPanel } from './manage/SkillsPanel'
import { ConnectorsTab } from './settings/ConnectorsTab'
import {
  Button,
  EmptyState,
  HeaderSlotProvider,
  Modal,
  ProjectScopeSelect,
  QuietSurface,
  SectionNav,
  Tabs,
} from './ui'
import { AtelierLazyIcon } from './ui/AtelierLazyIcons'

export type { ManageTab }

const MANAGE_TAB_META: Record<ManageTab, { icon: ReactNode; keywords: string[] }> = {
  memory: {
    icon: <Brain size={16} strokeWidth={1.7} />,
    keywords: ['记忆', '上下文', '偏好', 'memory'],
  },
  skills: {
    icon: <Puzzle size={16} strokeWidth={1.7} />,
    keywords: ['技能', '工作流', 'skills'],
  },
  cron: {
    icon: <Clock size={16} strokeWidth={1.7} />,
    keywords: ['定时', '自动化', '日程', 'cron', 'automations'],
  },
  connectors: {
    icon: <Plug size={16} strokeWidth={1.7} />,
    keywords: ['插件', '连接器', '应用', 'connectors', 'plugins'],
  },
}

/**
 * 管理中心：记忆 / 技能 / 定时 / 插件。均经 commercial router 容器代理读写用户容器内
 * gateway。与设置中心共用同一套 Manus 2.0 左侧搜索 + 图标分组导航。
 */
export function ManageCenter({
  open,
  tab,
  auth,
  agentId,
  agents,
  autoAuthorizePluginSlug,
  onAutoAuthorizeConsumed,
  onTabChange,
  onClose,
  onOpenMarketplace,
  onAskInChat,
  onOpenHelp,
  onRequireLogin,
}: {
  open: boolean
  tab: ManageTab
  auth: AuthSession | null
  /** 记忆按 agent 维度；默认选中当前对话 agent。 */
  agentId: string
  /** 可切换的智能体（全能助手 + 已安装市场智能体），记忆面板内切换。 */
  agents: { id: string; name: string }[]
  /** 市场安装后一次性自动打开对应 Plugin 的授权弹层。 */
  autoAuthorizePluginSlug?: string | null
  onAutoAuthorizeConsumed?: () => void
  onTabChange: (t: ManageTab) => void
  onClose: () => void
  /** 去 AI 市场添加。带上类目：技能页 → 技能，插件页 → 插件（OCV5-379）。 */
  onOpenMarketplace?: (kind: 'skill' | 'connector') => void
  /** 「怎么用」：打开对应功能的教程。省略则不渲染帮助入口。 */
  onOpenHelp?: (featureId: ProductFeatureId) => void
  /** 关闭管理中心 → 新对话 → 输入框预填（插件详情页「可以这样用」「在对话中登录」，OCV5-383）。 */
  onAskInChat?: (text: string) => void
  /** 未登录态 CTA：关闭本壳并把用户送到登录页。省略则空态只剩说明。 */
  onRequireLogin?: () => void
}) {
  const desktop = useMdViewport()
  const current = MANAGE_TABS.find((t) => t.id === tab) ?? MANAGE_TABS[0]
  // 上下文行右侧的插槽节点：PanelHeader 的 action 经 portal 渲染到这里。
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  // 内容是否已滚离顶部：决定上下文行下沿的发丝线（切分区时面板重挂、回到顶部）。
  const [scrolled, setScrolled] = useState(false)
  const scoped = SCOPED_MANAGE_TABS.has(current.id)

  // 两种导航同一个 id 体系（manage-tab-<id> / manage-panel-<id>），任一时刻只挂一种。
  const navItems = MANAGE_TABS.map((t) => ({
    id: t.id,
    label: t.label,
    featureId: t.featureId,
    icon: MANAGE_TAB_META[t.id].icon,
    keywords: MANAGE_TAB_META[t.id].keywords,
  }))

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      title={
        <span className="inline-flex items-center gap-2.5">
          <span className="oc-icon-badge size-7 rounded-lg" aria-hidden="true">
            <AtelierLazyIcon name="manage" size={15} />
          </span>
          <span className="text-title font-semibold tracking-tight text-fg">管理中心</span>
        </span>
      }
      headerActions={
        onOpenHelp ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onOpenHelp(current.featureId)}
            className="oc-btn-tactile gap-1.5 rounded-lg text-muted hover:text-fg"
          >
            <CircleHelp size={15} strokeWidth={1.75} aria-hidden="true" />
            怎么用
          </Button>
        ) : undefined
      }
      size="xl"
      fixedHeight
      mobile="center"
      className="oc-surface-popover rounded-2xl bg-surface md:max-w-[min(1000px,calc(100vw-2rem))]"
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
    >
      <QuietSurface>
        <HeaderSlotProvider value={slot}>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
            {desktop ? (
              <SectionNav
                aria-label="管理分区"
                idBase="manage-tab"
                panelIdBase="manage-panel"
                value={current.id}
                onChange={onTabChange}
                groups={[{ label: '功能', items: navItems }]}
                showGroupHeaders
                searchable
                searchPlaceholder="搜索"
                className="w-[228px] bg-sidebar"
                footer={
                  onOpenMarketplace && (
                    <button
                      type="button"
                      onClick={() => onOpenMarketplace(tab === 'connectors' ? 'connector' : 'skill')}
                      className="oc-btn-tactile group flex w-full items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-2 text-left text-body font-medium text-fg outline-none transition-colors hover:border-border-strong hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span
                        className="oc-icon-badge oc-icon-badge-accent size-6 shrink-0 rounded-md"
                        aria-hidden="true"
                      >
                        <AtelierLazyIcon name="market" size={14} />
                      </span>
                      <span className="flex-1 truncate">去市场添加</span>
                      <ArrowUpRight
                        size={14}
                        strokeWidth={1.75}
                        aria-hidden="true"
                        className="shrink-0 text-faint transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-fg"
                      />
                    </button>
                  )
                }
              />
            ) : (
              <div className="shrink-0 border-b border-border bg-surface px-4 py-3">
                <Tabs
                  aria-label="管理分区"
                  idBase="manage"
                  layout="grid"
                  value={current.id}
                  onValueChange={(v) => onTabChange(v as ManageTab)}
                  items={navItems.map((it) => ({ value: it.id, label: it.label, featureId: it.featureId }))}
                  className="oc-surface-recessed grid-cols-4 [&_[role=tab]]:px-1.5"
                />
              </div>
            )}

            <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
              {/* 上下文行：左作用范围，右分区操作插槽（四个分区都至少有其一）。 */}
              <div
                data-scrolled={scrolled || undefined}
                className="oc-manage-toolbar flex min-h-12 shrink-0 items-center gap-2 bg-surface px-4 py-2 md:min-h-14 md:px-6"
              >
                {scoped && (
                  <div className="oc-manage-scope oc-surface-recessed flex min-w-0 items-center gap-1.5 rounded-lg px-2.5 py-0.5 max-md:max-w-[62%] md:max-w-72">
                    <label
                      htmlFor="manage-scope-select"
                      className="shrink-0 cursor-pointer text-body text-muted"
                    >
                      作用范围
                    </label>
                    <ProjectScopeSelect id="manage-scope-select" className="w-auto min-w-0 max-w-full" />
                  </div>
                )}
                <div
                  ref={setSlot}
                  data-manage-slot=""
                  className="ml-auto flex min-w-0 items-center justify-end gap-1.5"
                />
              </div>

              <div
                role="tabpanel"
                id={`manage-panel-${tab}`}
                aria-labelledby={`manage-tab-${tab}`}
                aria-describedby="manage-panel-blurb"
                tabIndex={0}
                onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 2)}
                className="oc-manage-panel flex min-h-0 flex-1 flex-col overflow-y-auto bg-surface outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span id="manage-panel-blurb" className="sr-only">
                  {current.blurb}
                </span>
                <div
                  key={auth ? tab : 'login'}
                  className="oc-manage-page flex w-full max-w-[800px] flex-1 flex-col pb-6 pt-1 md:px-2 md:pb-10"
                >
                  {!auth ? (
                    <div className="px-4 pt-3 md:px-2">
                      <div className="oc-surface-card rounded-2xl p-2">
                        <EmptyState
                          icon={LogIn}
                          title="登录后即可管理"
                          hint="记忆、技能、定时任务与插件都需要登录后才能读写。"
                          action={
                            onRequireLogin ? (
                              <Button
                                variant="primary"
                                className="oc-btn-tactile oc-btn-primary-craft"
                                onClick={onRequireLogin}
                              >
                                去登录
                              </Button>
                            ) : undefined
                          }
                        />
                      </div>
                    </div>
                  ) : (
                    <>
                      {tab === 'memory' && (
                        <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.memory.id}>
                          <MemoryPanel auth={auth} agentId={agentId} agents={agents} />
                        </div>
                      )}
                      {tab === 'skills' && (
                        <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.skills.id}>
                          <SkillsPanel
                            auth={auth}
                            onOpenMarketplace={onOpenMarketplace && (() => onOpenMarketplace('skill'))}
                            onAskInChat={onAskInChat}
                          />
                        </div>
                      )}
                      {tab === 'cron' && (
                        <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.schedules.id}>
                          <CronPanel auth={auth} />
                        </div>
                      )}
                      {tab === 'connectors' && (
                        <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.connectors.id}>
                          <ConnectorsTab
                            auth={auth}
                            onOpenMarketplace={onOpenMarketplace && (() => onOpenMarketplace('connector'))}
                            autoAuthorizePluginSlug={autoAuthorizePluginSlug}
                            onAutoAuthorizeConsumed={onAutoAuthorizeConsumed}
                            onAskInChat={onAskInChat}
                          />
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </HeaderSlotProvider>
      </QuietSurface>
    </Modal>
  )
}
