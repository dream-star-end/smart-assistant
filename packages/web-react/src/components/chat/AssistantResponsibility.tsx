import type { AssistantOfficeCommand, AssistantOfficeReport } from '@openclaude/protocol/browser'
import { CheckCircle2, Lightbulb, Milestone } from 'lucide-react'

const action = 'oc-btn-tactile min-h-11 min-w-11 rounded-lg px-2 text-meta font-medium text-accent hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-8 [@media(hover:none)]:min-h-11'

interface Props {
  report: AssistantOfficeReport
  busy: boolean
  send: (command: AssistantOfficeCommand) => void
  draft: (goal: string) => void
  adding: boolean
}

export function AssistantResponsibility({ report, busy, send, draft, adding }: Props) {
  const { idea, follows } = report
  return <>
    {!!follows?.length && (
      <div className="space-y-1 rounded-xl border border-border px-2.5 py-2">
        <p className="flex items-center gap-1.5 font-medium">
          <Milestone size={15} aria-hidden className="text-accent" />
          重点跟进 · {follows.length}
        </p>
        <p className="text-caption text-muted">
          {report.watching ? '只读跟进至关单。变化记入助理回报，不代替验收。' : '跟进已暂停，以下仅为当前快照。'}
        </p>
        <ul className="divide-y divide-border">
          {follows.map(item => <li key={item.identifier} className="space-y-1 py-2 [overflow-wrap:anywhere]">
            <p>{item.identifier} · {item.title}</p>
            <p className={item.status === 'unknown' ? 'text-warning' : 'text-muted'}>
              {item.status === 'done' && item.evidence && <CheckCircle2 size={14} aria-hidden className="mr-1 inline text-success-fg" />}
              {item.next}
            </p>
            {item.evidence && <p className="select-text text-caption text-muted">验收记录：{item.evidence}</p>}
            <div className="flex items-center justify-end">
              <button type="button" data-product-control className={action} disabled={busy}
                aria-label={`取消跟进 ${item.identifier}`}
                onClick={() => send({ action: 'unfollow', identifier: item.identifier })}>取消跟进</button>
            </div>
          </li>)}
        </ul>
      </div>
    )}
    {!adding && idea && (
      <div className="space-y-1 rounded-xl bg-accent-soft px-2.5 py-2 [overflow-wrap:anywhere]">
        <p className="flex items-center gap-1.5 font-medium">
          <Lightbulb size={15} aria-hidden className="text-accent" /> 要我以后接手吗？
        </p>
        <p>{idea.goal}</p>
        <p className="text-caption text-muted">近 14 天已完成 {idea.count} 次。只预填目标，确认前不会执行。</p>
        <div className="flex flex-wrap justify-end gap-1">
          <button type="button" data-product-control className={action} disabled={busy}
            onClick={() => send({ action: 'dismissIdea', id: idea.id })}>不再建议</button>
          <button type="button" data-product-control className={action} disabled={busy}
            onClick={() => send({ action: 'later', id: idea.id })}>一周后再说</button>
          <button type="button" data-product-control className={action} disabled={busy}
            onClick={() => draft(idea.goal)}>预览职责</button>
        </div>
      </div>
    )}
  </>
}
