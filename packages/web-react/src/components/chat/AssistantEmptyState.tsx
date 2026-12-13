import { CalendarDays, ListChecks, Utensils } from 'lucide-react'
import { useState } from 'react'
import { AtelierIcon } from '../ui/AtelierIcons'

const suggestions = [
  { icon: ListChecks, title: '理一理今天的事', prompt: '帮我整理今天的待办，从最重要的三件事开始。缺什么信息就问我。' },
  { icon: Utensils, title: '想想晚餐吃什么', prompt: '想做一顿半小时内能上桌的家常晚餐，给我两套菜单和买菜清单。' },
  { icon: CalendarDays, title: '安排一个慢周末', prompt: '帮我安排一个轻松的周末，留些时间休息。先问我想在哪里过周末。' },
]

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
    <section data-testid="assistant-empty-state" className="mx-auto flex min-h-full max-w-3xl flex-col items-center justify-center gap-6 px-4 py-8 text-center sm:pt-4">
      <div className="flex flex-col items-center gap-3">
        <AtelierIcon name="sparkles" size={32} className="text-accent" />
        <h2 className="text-xl font-medium tracking-tight text-fg sm:text-2xl">今天，想把什么交给我？</h2>
      </div>
      <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:justify-center">
        {suggestions.map(({ icon: Icon, title, prompt }) => (
          <button key={title} type="button" data-product-control disabled={disabled || pending}
            onClick={() => void send(prompt)}
            className="oc-starter-chip oc-spring-press inline-flex min-h-11 items-center gap-2 rounded-full px-4 text-body text-muted outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring sm:min-h-9">
            <Icon aria-hidden size={15} strokeWidth={1.6} className="text-faint" />
            {title}
          </button>
        ))}
      </div>
    </section>
  )
}
