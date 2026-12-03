import type { Agent } from '../lib/agents'
import { cn } from '../lib/utils'
import { AtelierIcon } from './ui/AtelierIcons'

/**
 * Agent avatar that renders a market agent's emoji OR a built-in agent's lucide
 * icon, over its gradient. `className` controls the box size/shape (e.g. "size-7
 * rounded-lg"); `iconSize` the glyph size.
 *
 * 可访问性(tools 审计 T-25):传 `name` 时整枚头像是 `role="img"` + aria-label,读屏念一次名字;
 * 不传则 `aria-hidden` —— 旁边通常已有可见名字,emoji 再被逐码点朗读只是噪音。
 * `overflow-hidden leading-none`:多码点/宽 emoji 在不支持 ZWJ 的平台不会溢出圆角框。
 */
export function AgentAvatar({
  agent,
  className,
  iconSize = 16,
  name,
  tone = 'vivid',
}: {
  agent: Pick<Agent, 'icon' | 'grad' | 'avatarEmoji'>
  className?: string
  iconSize?: number
  /** 可及名;有则 role="img",无则对读屏隐藏。 */
  name?: string
  /** 顶栏等高克制区域传 `subtle`：去掉刺眼高饱和渐变球，改为编辑风暖灰微框，仍保留 emoji/图标识别度。 */
  tone?: 'vivid' | 'subtle'
}) {
  const grad = agent.grad ?? 'from-violet-500 to-fuchsia-600'
  const Icon = agent.icon
  const a11y = name ? { role: 'img' as const, 'aria-label': name } : { 'aria-hidden': true as const }
  const subtle = tone === 'subtle'
  return (
    <span
      {...a11y}
      data-avatar-tone={tone}
      className={cn(
        'relative flex shrink-0 select-none items-center justify-center overflow-hidden leading-none transition-transform duration-150 ease-standard',
        subtle
          ? 'bg-fg/[0.06] text-muted ring-1 ring-inset ring-border/80'
          : cn('bg-gradient-to-br text-white ring-1 ring-inset ring-white/20', grad),
        className,
      )}
    >
      {agent.avatarEmoji ? (
        <span className="relative z-[1]" style={{ fontSize: iconSize + 1, lineHeight: 1 }}>
          {agent.avatarEmoji}
        </span>
      ) : Icon ? (
        <Icon size={iconSize} strokeWidth={subtle ? 1.65 : 1.75} className="relative z-[1]" aria-hidden="true" />
      ) : (
        <AtelierIcon name="sparkles" size={iconSize} className="relative z-[1]" />
      )}
    </span>
  )
}
