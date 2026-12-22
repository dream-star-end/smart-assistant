import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  KeyRound,
  MessageSquarePlus,
  Tag,
  Users,
  type LucideIcon,
} from 'lucide-react'
import { Badge, Button } from '../../../components/ui'
import { cn } from '../../../lib/utils'
import { ADMIN_COPILOT_PLAYBOOKS, launchAdminOpsExpert } from '../../lib/adminCopilotLaunch'
import { fmtPct } from './format'

type PulseTodo = {
  key: string
  label: string
  tone: 'warning' | 'danger'
  tab: string
}

export function SystemPulseHeroCard({
  loading,
  failed,
  firing,
  errRate,
  hasReqData,
  successRate,
  poolAvail,
  poolCooldown,
  poolBanned,
  hostPct,
  hasHostCap,
  onNavigate,
}: {
  loading: boolean
  failed: boolean
  firing: number
  errRate: number
  hasReqData: boolean
  successRate: number
  poolAvail: string
  poolCooldown: number
  poolBanned: number
  hostPct: number
  hasHostCap: boolean
  onNavigate: (tab: string) => void
}) {
  const todos: PulseTodo[] = []
  if (firing > 0) {
    todos.push({
      key: 'alerts',
      label: `${firing} 条告警待确认 → 去处理`,
      tone: 'danger',
      tab: 'alerts',
    })
  }
  if (poolBanned > 0) {
    todos.push({
      key: 'pool-banned',
      label: `${poolBanned} 个模型账号异常封禁 → 去处理`,
      tone: 'danger',
      tab: 'pools',
    })
  }
  if (poolCooldown > 0) {
    todos.push({
      key: 'pool-cooldown',
      label: `${poolCooldown} 个模型账号冷却中 → 去恢复`,
      tone: 'warning',
      tab: 'pools',
    })
  }
  if (hasReqData && errRate > 0.02) {
    todos.push({
      key: 'err-rate',
      label: `近期对话错误率偏高（${fmtPct(errRate, 1)}）→ 查看健康`,
      tone: errRate > 0.05 ? 'danger' : 'warning',
      tab: 'health',
    })
  }
  if (hasHostCap && hostPct >= 0.75) {
    todos.push({
      key: 'host-cap',
      label: '主机水位偏高 → 查看容量',
      tone: hostPct >= 0.9 ? 'danger' : 'warning',
      tab: 'hosts',
    })
  }

  const hasDanger = todos.some((t) => t.tone === 'danger')
  const badgeCls = failed || hasDanger
    ? 'oc-icon-badge-danger'
    : todos.length > 0
      ? 'oc-icon-badge-warning'
      : 'oc-icon-badge-success'

  const handleLaunchExpert = () => {
    const basePrompt = ADMIN_COPILOT_PLAYBOOKS[0]?.prompt ?? '请帮我执行一次平台全局运行与经营健康巡检。'
    const contextTail =
      todos.length > 0
        ? `（当前驾驶舱提示关注：${todos.map((t) => t.label.replace(/\s*→.*$/, '')).join('、')}）`
        : ''
    launchAdminOpsExpert(`${basePrompt}${contextTail}`)
  }

  return (
    <section
      aria-label="今日系统状态结论"
      className="oc-surface-card overflow-hidden rounded-xl px-4 py-4 sm:px-5"
    >
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-start gap-3.5">
          <span className={cn('oc-icon-badge mt-0.5 size-10 shrink-0 rounded-xl', badgeCls)}>
            {todos.length > 0 || failed ? (
              <AlertTriangle size={18} strokeWidth={1.95} />
            ) : (
              <CheckCircle2 size={18} strokeWidth={1.95} />
            )}
          </span>
          <div className="min-w-0 flex-1">
            {loading ? (
              <div className="flex flex-col gap-2 py-0.5">
                <div className="h-5 w-72 max-w-full animate-pulse rounded-md bg-skeleton" />
                <div className="h-4 w-52 max-w-full animate-pulse rounded-md bg-skeleton" />
              </div>
            ) : failed ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-title font-semibold tracking-tight text-fg">
                    实时运行状态暂未获取成功，建议刷新重试
                  </h2>
                  <Badge tone="danger" size="sm">
                    网络或接口异常
                  </Badge>
                </div>
                <p className="mt-1 text-meta text-muted">
                  可点击右上角「刷新」，或直接呼叫 AI 运维专家协助检查后台服务连通性。
                </p>
              </>
            ) : todos.length === 0 ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-title font-semibold tracking-tight text-fg">
                    系统运行平稳 · 对话服务、模型账号池与主机容量一切正常
                  </h2>
                  <Badge tone="success" size="sm">
                    安心运行中
                  </Badge>
                </div>
                <p className="mt-1 text-meta text-muted tabular-nums">
                  今日对话成功率 {hasReqData ? fmtPct(successRate, 1) : '—'} · 订阅账号可用{' '}
                  {poolAvail} · 主机容量使用率 {hasHostCap ? fmtPct(hostPct, 0) : '—'}
                </p>
              </>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-title font-semibold tracking-tight text-fg">
                    当前有 {todos.length} 项事项建议处理
                  </h2>
                  <Badge tone={hasDanger ? 'danger' : 'warning'} size="sm">
                    建议优先跟进
                  </Badge>
                </div>
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  {todos.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => onNavigate(item.tab)}
                      className={cn(
                        'oc-btn-tactile oc-surface-recessed inline-flex min-h-11 items-center gap-2 rounded-lg px-3 py-1.5 text-meta font-medium outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8',
                        item.tone === 'danger' ? 'text-danger' : 'text-warning',
                      )}
                    >
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center">
          <Button
            variant="primary"
            size="sm"
            onClick={handleLaunchExpert}
            className="oc-btn-tactile min-h-11 w-full justify-center gap-1.5 sm:min-h-9 sm:w-auto"
          >
            <Bot size={15} />
            一键请 AI 运维专家巡检
          </Button>
        </div>
      </div>
    </section>
  )
}

type ShortcutItem = {
  tab: string
  title: string
  hint: string
  icon: LucideIcon
  badgeClass: string
}

const SHORTCUTS: readonly ShortcutItem[] = [
  {
    tab: 'users',
    title: '查找用户 / 调整余额',
    hint: '查账户状态、充值明细与积分调账',
    icon: Users,
    badgeClass: 'oc-icon-badge-accent',
  },
  {
    tab: 'pricing',
    title: '模型上架与价格',
    hint: '开关模型可见性、直观核对单价',
    icon: Tag,
    badgeClass: 'oc-icon-badge-info',
  },
  {
    tab: 'pools',
    title: '订阅账号与冷却恢复',
    hint: '查看渠道健康度、一键解除冷却',
    icon: KeyRound,
    badgeClass: 'oc-icon-badge-success',
  },
  {
    tab: 'inbox',
    title: '群发或定向站内信',
    hint: '向全体或指定用户发送通知公告',
    icon: MessageSquarePlus,
    badgeClass: 'oc-icon-badge-warning',
  },
]

export function QuickShortcutsRow({
  onNavigate,
  className,
}: {
  onNavigate: (tab: string) => void;
  className?: string;
}) {
  return (
    <section
      aria-label="高频快捷操作"
      className={cn("grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4", className)}
    >
      {SHORTCUTS.map((item) => {
        const Icon = item.icon;
        return (
          <button
            key={item.tab}
            type="button"
            onClick={() => onNavigate(item.tab)}
            className="oc-surface-card oc-surface-card-hover oc-btn-tactile group flex min-h-11 w-full cursor-pointer items-center justify-between gap-2.5 rounded-xl px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-14 sm:gap-3 sm:px-4 sm:py-3"
          >
            <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
              <span className={cn("oc-icon-badge size-8 shrink-0 rounded-lg sm:size-9", item.badgeClass)}>
                <Icon size={15} strokeWidth={1.9} />
              </span>
              <div className="min-w-0">
                <div className="truncate text-meta font-semibold text-fg sm:text-body">
                  {item.title}
                </div>
                <div className="mt-0.5 hidden truncate text-caption text-muted sm:block">
                  {item.hint}
                </div>
              </div>
            </div>
            <ArrowRight
              size={15}
              className="hidden shrink-0 text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-accent sm:block"
            />
          </button>
        );
      })}
    </section>
  );
}
