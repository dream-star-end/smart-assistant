import { Compass, ListChecks, PenLine, Sparkles, Radar } from 'lucide-react'
import { useState } from 'react'
import { AtelierIcon } from '../ui/AtelierIcons'

const suggestions = [
  {
    icon: ListChecks,
    title: '理一理今天的事',
    prompt: '帮我梳理今天的待办，挑出最重要的三件事并排个轻松的节奏。缺什么信息就问我。',
  },
  {
    icon: Compass,
    title: '帮我查清一件事',
    prompt: '我想快速弄清楚一个问题，先问我想了解什么主题，再帮我查资料整理成清晰要点。',
  },
  {
    icon: PenLine,
    title: '写一段得体的回复',
    prompt: '帮我起草一段自然得体的消息回复，先问我发给谁、想表达什么。',
  },
  {
    icon: Radar,
    title: '排查卡住的事',
    prompt: '核对任务看板，区分仍受阻、前置已完成和明确暂停的事项。只在已授权范围内补齐材料并核验，不重启暂停项。只告诉我有变化或需要决定的事。',
  },
] as const

export type AssistantEmptyContextHint = {
  title: string
  detail: string
  prompt?: string
  onClick?: () => void
}

export function AssistantEmptyState({
  disabled,
  onSend,
  contextHint,
}: {
  disabled: boolean
  onSend: (text: string) => unknown
  contextHint?: AssistantEmptyContextHint | null
}) {
  const [pending, setPending] = useState(false)
  const send = async (prompt: string) => {
    setPending(true)
    try {
      await onSend(prompt)
    } finally {
      setPending(false)
    }
  }
  const handleContextHintClick = () => {
    if (!contextHint || disabled || pending) return
    if (contextHint.onClick) {
      contextHint.onClick()
      return
    }
    if (contextHint.prompt) {
      void send(contextHint.prompt)
    }
  }
  return (
    <section
      data-testid="assistant-empty-state"
      className="mx-auto flex min-h-full max-w-2xl flex-col items-center justify-center gap-6 px-4 py-8 text-center sm:pt-4"
    >
      <div className="flex flex-col items-center gap-2.5">
        <AtelierIcon name="sparkles" size={32} className="text-accent" />
        <h2 className="text-xl font-medium tracking-tight text-fg sm:text-2xl">
          今天，想把什么交给我？
        </h2>
        <p className="max-w-md text-body text-muted">
          把目标和边界告诉我。需要长期跟进的事，可以在上方的「助理事务」里托管。
        </p>
      </div>
      {contextHint && (
        <button
          type="button"
          data-product-control
          data-testid="assistant-empty-context-hint"
          disabled={disabled || pending}
          onClick={handleContextHintClick}
          className="oc-btn-tactile flex w-full max-w-xl items-center gap-2.5 rounded-2xl border border-accent/35 bg-accent-soft/45 px-3.5 py-2.5 text-left outline-none hover:border-accent/40 hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          <Sparkles aria-hidden size={15} className="shrink-0 text-accent" />
          <span className="min-w-0 flex-1">
            <span className="block text-meta font-medium text-fg">{contextHint.title}</span>
            <span className="block text-caption text-muted">{contextHint.detail}</span>
          </span>
        </button>
      )}
      <div className="flex w-full max-w-xl flex-col items-stretch gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:justify-center">
        {suggestions.map(({ icon: Icon, title, prompt }) => (
          <button
            key={title}
            type="button"
            data-product-control
            disabled={disabled || pending}
            onClick={() => void send(prompt)}
            className="oc-starter-chip oc-spring-press inline-flex min-h-11 items-center justify-center gap-2 rounded-full px-4 text-body text-fg/85 outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-9 [@media(hover:none)]:min-h-11"
          >
            <Icon aria-hidden size={15} strokeWidth={1.6} className="shrink-0 text-muted" />
            <span>{title}</span>
          </button>
        ))}
      </div>
    </section>
  )
}
