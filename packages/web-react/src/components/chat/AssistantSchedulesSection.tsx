import type { AssistantScheduleItem } from '@openclaude/protocol/browser'
import { ChevronDown, Clock } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  deleteAssistantSchedule,
  fetchAssistantSchedules,
  patchAssistantSchedule,
} from '../../lib/assistantMode'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { useToast } from '../ui/Toast'

const controlBtn =
  'oc-btn-tactile inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg px-2.5 text-meta font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [@media(hover:none)]:min-h-11'

const WEEKDAY_LABELS: Readonly<Record<string, string>> = {
  '0': '周日',
  '1': '周一',
  '2': '周二',
  '3': '周三',
  '4': '周四',
  '5': '周五',
  '6': '周六',
  '7': '周日',
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatScheduleSummary(schedule: string): string {
  const raw = schedule.trim()
  if (!raw) return ''
  const parts = raw.split(/\s+/)
  if (parts.length !== 5) return raw
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string]

  const stepMin = /^\*\/(\d+)$/.exec(min)
  if (stepMin && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `每 ${stepMin[1]} 分钟`
  }

  const stepHour = /^\*\/(\d+)$/.exec(hour)
  if (min === '0' && stepHour && dom === '*' && mon === '*' && dow === '*') {
    return `每 ${stepHour[1]} 小时`
  }

  if (/^\d{1,2}$/.test(min) && /^\d{1,2}$/.test(hour)) {
    const mm = Number(min)
    const hh = Number(hour)
    if (mm >= 0 && mm <= 59 && hh >= 0 && hh <= 23) {
      const time = `${pad2(hh)}:${pad2(mm)}`
      if (dom === '*' && mon === '*') {
        if (dow === '*') return `每天 ${time}`
        if (dow === '1-5') return `工作日 ${time}`
        if (dow === '0,6' || dow === '6,0') return `周末 ${time}`
        const weekday = WEEKDAY_LABELS[dow]
        if (weekday) return `每${weekday} ${time}`
      }
      if (/^\d{1,2}$/.test(dom) && mon === '*' && dow === '*') {
        return `每月 ${Number(dom)} 日 ${time}`
      }
      if (/^\d{1,2}$/.test(dom) && /^\d{1,2}$/.test(mon) && dow === '*') {
        return `${Number(mon)}月${Number(dom)}日 ${time}`
      }
    }
  }

  return raw
}

export type AssistantSchedulesSectionProps = {
  auth: AuthSession
}

export function AssistantSchedulesSection({ auth }: AssistantSchedulesSectionProps) {
  const toast = useToast()
  const epoch = auth.snapshot().epoch
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<AssistantScheduleItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [busyById, setBusyById] = useState<Record<string, 'toggle' | 'delete'>>({})
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    void epoch
    setItems([])
    setLoaded(false)
    setLoading(false)
    setLoadFailed(false)
    setBusyById({})
    setActionError(null)
  }, [epoch])

  useEffect(() => {
    void reloadNonce
    if (!open || loaded) return
    let cancelled = false
    setLoading(true)
    setLoadFailed(false)
    void fetchAssistantSchedules(auth)
      .then((res) => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        if (!res?.ok || !Array.isArray(res.items)) {
          setLoadFailed(true)
          setLoading(false)
          return
        }
        setItems([...res.items])
        setLoaded(true)
        setLoading(false)
      })
      .catch(() => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        setLoadFailed(true)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [auth, epoch, loaded, open, reloadNonce])

  const setBusy = (id: string, mode: 'toggle' | 'delete' | null) => {
    setBusyById((cur) => {
      if (mode === null) {
        const next = { ...cur }
        delete next[id]
        return next
      }
      return { ...cur, [id]: mode }
    })
  }

  const handleToggle = async (item: AssistantScheduleItem) => {
    if (busyById[item.id]) return
    const nextEnabled = !item.enabled
    setActionError(null)
    setBusy(item.id, 'toggle')
    setItems((cur) => cur.map((it) => (it.id === item.id ? { ...it, enabled: nextEnabled } : it)))
    try {
      const res = await patchAssistantSchedule(auth, item.id, { enabled: nextEnabled })
      if (auth.snapshot().epoch !== epoch) return
      if (!res?.ok) {
        setItems((cur) =>
          cur.map((it) => (it.id === item.id ? { ...it, enabled: item.enabled } : it)),
        )
        setActionError('未能更新提醒状态，请重试')
        toast('未能更新提醒状态，请重试', 'error')
      } else if (res.item) {
        const updated = res.item
        setItems((cur) => cur.map((it) => (it.id === item.id ? updated : it)))
      }
    } catch {
      if (auth.snapshot().epoch !== epoch) return
      setItems((cur) =>
        cur.map((it) => (it.id === item.id ? { ...it, enabled: item.enabled } : it)),
      )
      setActionError('未能更新提醒状态，请重试')
      toast('未能更新提醒状态，请重试', 'error')
    } finally {
      if (auth.snapshot().epoch === epoch) setBusy(item.id, null)
    }
  }

  const handleDelete = async (item: AssistantScheduleItem, index: number) => {
    if (busyById[item.id]) return
    setActionError(null)
    setBusy(item.id, 'delete')
    setItems((cur) => cur.filter((it) => it.id !== item.id))
    const rollback = () => {
      setItems((cur) => {
        if (cur.some((it) => it.id === item.id)) return cur
        const next = [...cur]
        next.splice(Math.min(index, next.length), 0, item)
        return next
      })
      setActionError('未能删除该提醒，请重试')
      toast('未能删除该提醒，请重试', 'error')
    }
    try {
      const res = await deleteAssistantSchedule(auth, item.id)
      if (auth.snapshot().epoch !== epoch) return
      if (!res?.ok) rollback()
    } catch {
      if (auth.snapshot().epoch !== epoch) return
      rollback()
    } finally {
      if (auth.snapshot().epoch === epoch) setBusy(item.id, null)
    }
  }

  return (
    <div className="mb-2.5 space-y-2">
      <button
        type="button"
        data-product-control
        data-testid="assistant-schedules-toggle"
        aria-expanded={open}
        className="oc-btn-tactile flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-border/60 bg-hover/50 px-3 py-1.5 text-meta font-medium text-fg outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [@media(hover:none)]:min-h-11"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Clock aria-hidden size={14} className="shrink-0 text-muted" />
          <span className="truncate">已安排的提醒与简报</span>
          {loaded && items.length > 0 && (
            <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
              {items.length}
            </span>
          )}
        </span>
        <ChevronDown
          aria-hidden
          size={14}
          className={cn('shrink-0 text-muted transition-transform', open && 'rotate-180')}
        />
      </button>

      {open && (
        <div
          data-testid="assistant-schedules-panel"
          className="oc-surface-recessed space-y-2 rounded-xl p-3"
        >
          {actionError && (
            <output data-testid="assistant-schedules-error" className="block text-caption text-danger">
              {actionError}
            </output>
          )}
          {loading && !loaded ? (
            <p className="text-meta text-muted">正在读取提醒与简报…</p>
          ) : loadFailed && !loaded ? (
            <div className="flex items-center justify-between gap-2 text-meta text-danger">
              <span>暂时无法读取提醒列表</span>
              <button
                type="button"
                data-product-control
                data-testid="assistant-schedules-retry"
                className={controlBtn}
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                重试
              </button>
            </div>
          ) : items.length === 0 ? (
            <p data-testid="assistant-schedules-empty" className="text-meta text-muted">
              暂无定时提醒或周期简报，直接告诉我即可安排
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {items.map((item, index) => {
                const busy = busyById[item.id]
                const summary = formatScheduleSummary(item.schedule)
                return (
                  <li
                    key={item.id}
                    data-testid={`assistant-schedule-row-${item.id}`}
                    className="space-y-1.5 py-2 first:pt-0 last:pb-0"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <p className="text-meta font-medium text-fg [overflow-wrap:anywhere]">
                          {item.label.trim() || '未命名提醒'}
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                            {item.oneshot ? '一次性' : '周期重复'}
                          </span>
                          {summary && (
                            <span className="text-caption tabular-nums text-muted">{summary}</span>
                          )}
                        </div>
                      </div>
                      <span
                        data-testid={`assistant-schedule-status-${item.id}`}
                        className={cn(
                          'shrink-0 rounded-full px-2 py-0.5 text-caption font-medium',
                          item.enabled
                            ? 'bg-success-soft/70 text-success'
                            : 'bg-hover text-muted',
                        )}
                      >
                        {item.enabled ? '启用中' : '已暂停'}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-1">
                      <button
                        type="button"
                        data-product-control
                        data-testid={`assistant-schedule-toggle-${item.id}`}
                        disabled={Boolean(busy)}
                        className={cn(
                          controlBtn,
                          item.enabled ? 'text-muted hover:text-fg' : 'text-accent',
                        )}
                        onClick={() => void handleToggle(item)}
                      >
                        {busy === 'toggle' ? '处理中…' : item.enabled ? '暂停' : '恢复'}
                      </button>
                      <button
                        type="button"
                        data-product-control
                        data-testid={`assistant-schedule-delete-${item.id}`}
                        disabled={Boolean(busy)}
                        className={cn(controlBtn, 'text-muted hover:text-danger')}
                        onClick={() => void handleDelete(item, index)}
                      >
                        {busy === 'delete' ? '删除中…' : '删除'}
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
