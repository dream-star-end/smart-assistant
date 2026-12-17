import { ArrowRight, Check, ExternalLink, Sparkles, Timer } from 'lucide-react'
import { useState } from 'react'
import { cn } from '../../lib/utils'
import { Markdown } from '../../hooks/sharedRenderers'
import { StatusPill } from '../ui/StatusPill'
import { ArtifactPreview } from './ArtifactPreview'
import { DEMO_SCENARIOS, type DemoScenario, type DemoTranscriptBlock } from './demoScripts'

type InteractiveScenario = Extract<DemoScenario, { presentation: 'interactive' }>
type TranscriptScenario = Extract<DemoScenario, { presentation: 'transcript' }>
type TurnFilter = 'all' | 1 | 2

const TURN_FILTERS: readonly { value: TurnFilter; label: string }[] = [
  { value: 'all', label: '全部两轮' },
  { value: 1, label: '第 1 轮 · 开发实测' },
  { value: 2, label: '第 2 轮 · 公网发布' },
]

function InteractiveRail({ scenario }: { scenario: InteractiveScenario }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-4 sm:px-5">
      <div>
        <span className="mb-1.5 block text-micro font-semibold uppercase tracking-wider text-faint">
          用户目标
        </span>
        <div className="rounded-2xl rounded-br-sm border border-border bg-bubble px-3.5 py-2.5 text-section leading-relaxed text-fg">
          {scenario.request}
        </div>
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-micro font-semibold uppercase tracking-wider text-faint">
            精简协同执行轨
          </span>
          <span className="rounded-full bg-accent-soft px-2 py-0.5 text-micro font-medium text-accent">
            4 步闭环交付
          </span>
        </div>
        <ol className="flex flex-col gap-2">
          {scenario.tracks.map((step, index) => (
            <li
              key={step.phase}
              className="flex items-start gap-2.5 rounded-xl border border-border bg-sidebar/45 px-3 py-2"
            >
              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-success-soft text-micro font-semibold text-success">
                {index + 1}
              </span>
              <div className="min-w-0 flex-1">
                <span className="block text-meta font-semibold text-fg">{step.phase}</span>
                <span className="mt-0.5 block text-meta leading-snug text-muted">
                  {step.detail}
                </span>
              </div>
            </li>
          ))}
        </ol>
      </div>

      <div className="mt-auto flex flex-col gap-2 pt-1">
        <div className="rounded-xl border border-border bg-sidebar/65 px-3 py-2 text-caption leading-relaxed text-faint">
          <span className="font-semibold text-muted">真实边界：</span>
          {scenario.boundaryNote}
        </div>
        {scenario.sourceRepo && (
          <div className="flex flex-wrap items-center gap-1.5 pl-0.5 text-caption text-faint">
            <span className="font-semibold text-muted">开源社区标杆：</span>
            {scenario.sourceUrl ? (
              <a
                href={scenario.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-medium text-accent underline-offset-2 outline-none transition-opacity hover:underline focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                {scenario.sourceRepo} ({scenario.license ?? 'MIT'})
                <ExternalLink size={11} className="shrink-0" aria-hidden="true" />
              </a>
            ) : (
              <span>
                {scenario.sourceRepo} ({scenario.license ?? 'MIT'})
              </span>
            )}
          </div>
        )}
        {scenario.runMeta && (
          <div className="flex items-center gap-1.5 pl-0.5 text-caption text-faint">
            <Timer size={12} className="shrink-0 text-accent" aria-hidden="true" />
            <span className="min-w-0">{scenario.runMeta}</span>
          </div>
        )}
      </div>
    </div>
  )
}

function TranscriptBlockItem({ block }: { block: DemoTranscriptBlock }) {
  if (block.kind === 'user') {
    return (
      <div className="flex min-w-0 justify-end">
        <div className="max-w-[94%] break-words rounded-2xl rounded-br-sm border border-border bg-bubble px-3.5 py-2.5 text-body leading-relaxed text-fg">
          <span className="mb-1 block text-micro font-semibold text-faint">
            第 {block.turn} 轮 · 用户
          </span>
          {block.text}
        </div>
      </div>
    )
  }

  if (block.kind === 'work') {
    return (
      <div className="rounded-xl border border-border bg-sidebar/45 px-3 py-2.5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-meta font-semibold text-fg">{block.label}</span>
          <span className="rounded-full bg-accent-soft px-2 py-0.5 text-micro font-medium text-accent">
            生产记录 · {block.toolCallCount} 次工具调用
          </span>
        </div>
        <div className="flex flex-col gap-1.5">
          {block.steps.map((step) => (
            <div key={step} className="flex items-start gap-2 text-meta leading-relaxed text-muted">
              <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-success-soft text-success">
                <Check size={10} strokeWidth={3} aria-hidden="true" />
              </span>
              <span className="min-w-0 break-words">{step}</span>
            </div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-w-0 justify-start">
      <div className="min-w-0 max-w-[98%] overflow-hidden rounded-2xl rounded-bl-sm border border-border bg-bg px-3.5 py-2.5">
        <span className="mb-1 block text-micro font-semibold text-faint">
          第 {block.turn} 轮 · Agent 完成
        </span>
        <div className="min-w-0 break-words text-body leading-relaxed text-fg [overflow-wrap:anywhere] [&_.prose]:max-w-none [&_.prose]:text-body [&_.prose]:leading-relaxed [&_pre]:max-w-full [&_pre]:overflow-x-auto">
          <Markdown>{block.text}</Markdown>
        </div>
      </div>
    </div>
  )
}

function TranscriptRail({ scenario }: { scenario: TranscriptScenario }) {
  const [turnFilter, setTurnFilter] = useState<TurnFilter>('all')
  const visibleBlocks =
    turnFilter === 'all'
      ? scenario.transcript
      : scenario.transcript.filter((block) => block.turn === turnFilter)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-border px-4 pb-3 pt-3.5 sm:px-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-micro font-semibold text-accent">
            真实公开案例
          </span>
          <fieldset
            className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
            aria-label="对话轮次筛选"
          >
            {TURN_FILTERS.map((item) => {
              const active = turnFilter === item.value
              return (
                <button
                  key={String(item.value)}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTurnFilter(item.value)}
                  className={cn(
                    'rounded-full border px-2 py-0.5 text-micro font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-2.5',
                    active
                      ? 'border-accent bg-accent-soft text-accent'
                      : 'border-border bg-surface text-muted hover:border-border-strong hover:text-fg',
                  )}
                >
                  {item.label}
                </button>
              )
            })}
          </fieldset>
        </div>
        <p className="rounded-xl border border-accent/20 bg-accent-soft/40 px-2.5 py-1.5 text-caption leading-relaxed text-muted">
          <span className="font-semibold text-accent">展示说明：</span>
          {scenario.disclosure}
        </p>
      </div>

      <div className="max-h-[420px] min-h-0 flex-1 overflow-y-auto px-4 py-3.5 sm:px-5 lg:max-h-none">
        <div className="flex min-w-0 flex-col gap-3">
          {visibleBlocks.map((block) => (
            <TranscriptBlockItem key={`${block.turn}-${block.kind}`} block={block} />
          ))}
        </div>
        {scenario.runMeta && (
          <div className="mt-3.5 flex items-center gap-1.5 pl-0.5 text-caption text-faint">
            <Timer size={12} className="shrink-0 text-accent" aria-hidden="true" />
            <span className="min-w-0">{scenario.runMeta}</span>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * 落地页第二屏可交互真成品工作台：
 * 顶部 5 大代表作切换栏 + 左 35% 精简协同执行轨 + 右 65% 即点即试真成品舞台。
 * 默认展示首屏王牌 `fluid-sim`（GPU 流体物理），无自动轮播切走，保证用户在舞台内交互体验时不受干扰。
 */
export function DemoShowcase({
  onTry,
  initialScenarioId,
}: {
  onTry: (prompt?: string) => void
  initialScenarioId?: string
}) {
  const matchedIndex = initialScenarioId
    ? DEMO_SCENARIOS.findIndex((scenario) => scenario.id === initialScenarioId)
    : 0
  const [idx, setIdx] = useState(matchedIndex >= 0 ? matchedIndex : 0)
  const sc = DEMO_SCENARIOS[idx] ?? DEMO_SCENARIOS[0]

  return (
    <div className="w-full">
      {/* 顶部 5 大代表作切换栏：窄屏横向可滚 + 右缘渐隐提示 */}
      <div className="relative -mx-1 mb-3.5">
        <div className="no-scrollbar flex gap-2 overflow-x-auto px-1 pb-1 sm:flex-wrap sm:justify-center">
          {DEMO_SCENARIOS.map((s, i) => {
            const active = i === idx
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setIdx(i)}
                aria-pressed={active}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-body font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11',
                  active
                    ? 'border-accent bg-accent-soft text-accent'
                    : 'border-border bg-surface text-muted hover:border-border-strong hover:bg-hover hover:text-fg',
                )}
              >
                <s.icon size={14} aria-hidden="true" className="shrink-0" />
                {s.tab}
              </button>
            )
          })}
        </div>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-surface to-transparent sm:hidden"
        />
      </div>

      {/* 精密工作室检视器：左 35% 精简协同轨 + 右 65% 可交互真成品舞台 */}
      <div className="overflow-hidden rounded-2xl border border-border bg-surface shadow-float">
        {/* 窗口顶栏 */}
        <div className="flex items-center gap-2.5 border-b border-border bg-sidebar/70 px-4 py-2.5">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-grad-cta text-primary-fg">
            <Sparkles size={13} aria-hidden="true" />
          </span>
          <span className="text-body font-semibold text-fg">从简协同工作台</span>
          {sc.deliverable && (
            <span className="hidden truncate text-meta text-faint sm:inline">
              · {sc.deliverable}
            </span>
          )}
          <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border-strong bg-elevated px-2.5 py-0.5 text-caption font-medium text-muted">
            <StatusPill tone="done" decorative />
            {sc.sourceLabel}
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(310px,35%)_minmax(0,65%)]">
          {/* 左 35% 精简协同轨 */}
          <div className="flex min-w-0 flex-col bg-surface lg:h-[620px]">
            {sc.presentation === 'transcript' ? (
              <TranscriptRail scenario={sc} />
            ) : (
              <InteractiveRail scenario={sc} />
            )}

            <div className="flex shrink-0 items-center justify-between gap-2.5 border-t border-border bg-sidebar/55 px-4 py-3 sm:px-5">
              <span className="min-w-0 truncate text-caption text-faint">
                带入同款草稿 · 可改后再发
              </span>
              <button
                type="button"
                onClick={() => onTry(sc.tryPrompt)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-body font-semibold text-primary-fg outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-4"
              >
                {sc.ctaLabel}
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* 右 65% 可交互真成品舞台 */}
          <div className="h-[460px] min-w-0 border-t border-border bg-code sm:h-[540px] lg:h-[620px] lg:min-h-[540px] lg:border-l lg:border-t-0">
            <ArtifactPreview artifact={sc.artifact} />
          </div>
        </div>
      </div>
    </div>
  )
}
