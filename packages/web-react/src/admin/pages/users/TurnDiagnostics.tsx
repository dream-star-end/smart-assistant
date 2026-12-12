import { Activity, ChevronDown } from 'lucide-react'
import { useState } from 'react'
import { adminGet } from '../../lib/adminApi'

type Report = {
  unknown: boolean
  turns: Array<{
    dispatchId: string
    model: string | null
    status: string
    attempt: number
    admittedAt: string | null
    admissionMs: number | null
    firstVisibleMs: number | null
    runtime: string | null
    host: string | null
    materialization: string | null
    held: boolean | null
  }>
}

const duration = (value: number | null) => value == null ? '未知' : `${value.toLocaleString()} ms`
const states: Record<string, string> = {
  admitted: '等待接收', accepted: '已接收', rejecting: '拒绝中', terminal: '已结束',
  failed: '失败', pending: '处理中', complete: '完成',
}

// Keyed by user and session at the viewer boundary. Never poll or mutate a turn.
export function TurnDiagnostics({ userId, sessionId }: { userId: string; sessionId: string }) {
  const [open, setOpen] = useState(false)
  const [report, setReport] = useState<Report | null>(null)
  const [busy, setBusy] = useState(false)

  async function toggle() {
    setOpen(!open)
    if (open || busy) return
    setBusy(true)
    try {
      setReport(await adminGet<Report>(`/sessions/${encodeURIComponent(sessionId)}/turns`, { user_id: userId }))
    } catch {
      setReport({ unknown: true, turns: [] })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="shrink-0 border-b border-border bg-surface text-caption">
      <button
        type="button"
        aria-expanded={open}
        className="oc-btn-tactile flex min-h-10 w-full items-center gap-2 px-5 text-muted hover:text-fg"
        onClick={toggle}
      >
        <Activity size={14} className="text-accent" /> 回合诊断
        <span className="ml-auto text-faint">最近 8 轮</span>
        <ChevronDown size={14} className={open ? 'rotate-180' : ''} />
      </button>
      {open && (
        <div aria-live="polite" className="max-h-[30dvh] overflow-auto px-5 pb-3 text-muted">
          {busy ? '正在读取…' : !report || report.unknown ? '诊断数据未知，收起后可重试。'
            : !report.turns.length ? '暂无可关联的回合。' : (
              <>
                <p>首响从容器接收算起，包含思考和工具事件，不代表浏览器首绘。</p>
                <ol className="mt-2 divide-y divide-border">
                  {report.turns.map((t) => (
                    <li key={t.dispatchId} className="space-y-1 py-2 tabular-nums">
                      <div className="flex flex-wrap items-center gap-x-3">
                        <strong className="font-medium text-fg">{t.model || '未知模型'}</strong>
                        <span>{t.admittedAt ? new Date(t.admittedAt).toLocaleString() : '时间未知'}</span>
                        <span>{states[t.status] ?? '未知'} · 尝试 {t.attempt}</span>
                      </div>
                      <p>等待接收 {duration(t.admissionMs)} · 首响 {duration(t.firstVisibleMs)} · 落库 {states[t.materialization ?? ''] ?? '未知'} · 结算{t.held == null ? '未知' : t.held ? '挂起' : '未挂起'}</p>
                      <p>宿主 {t.host?.slice(0, 9) ?? '未知'} · 容器 {t.runtime?.slice(0, 9) ?? '未知'}</p>
                      <code className="select-all break-all text-faint">{t.dispatchId}</code>
                    </li>
                  ))}
                </ol>
              </>
            )}
        </div>
      )}
    </section>
  )
}
