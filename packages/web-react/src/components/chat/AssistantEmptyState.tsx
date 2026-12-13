import { Compass, ListChecks, PenLine, Utensils } from 'lucide-react'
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
    icon: Utensils,
    title: '想想晚餐吃什么',
    prompt: '想做一顿半小时内能上桌的家常晚餐，给我两套菜单和买菜清单。',
  },
] as const

export function AssistantEmptyState({ disabled, onSend }: {
  disabled: boolean
  onSend: (text: string) => unknown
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
          直接说目标就好，小事立刻答复，费时的事我会在后台跟进，办好了叫你。
        </p>
      </div>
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
