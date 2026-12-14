import type { AssistantScheduleItem } from '@openclaude/protocol/browser'
import { ChevronDown, Clock } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  deleteAssistantSchedule,
  fetchAssistantSchedules,
  patchAssistantSchedule,
} from '../../lib/assistantMode'
import { buildSchedule, CRON_TZ, cronHuman, WEEKDAY_OPTIONS } from '../../lib/cron'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { Input } from '../ui/Input'
import { Select } from '../ui/Select'
import { useToast } from '../ui/Toast'

const controlBtn =
  'oc-btn-tactile inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg px-2.5 text-meta font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-55 sm:min-h-8 [@media(hover:none)]:min-h-11'

const runLabels = { ok: '成功', error: '失败', silent: '静默' }
const runTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: CRON_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

function formatRun(ms: number | undefined, fallback: string) {
  return ms !== undefined && Number.isFinite(new Date(ms).getTime()) ? runTime.format(ms) : fallback
}

const cycles = [
  { value: '*', label: '每天' },
  { value: '1-5', label: '工作日' },
  { value: '0,6', label: '周末' },
  ...WEEKDAY_OPTIONS.map(({ value, label }) => ({ value: String(value), label: `每${label}` })),
]

function fixedTime(schedule: string) {
  const parts = schedule.trim().split(/\s+/)
  const [minute, hour, day, month, weekday] = parts
  if (parts.length !== 5 || !/^\d{1,2}$/.test(minute) || !/^\d{1,2}$/.test(hour)) return null
  if (+minute > 59 || +hour > 23) return null
  const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
  const cycle = day === '*' && month === '*' && cycles.find((c) => c.value === weekday)
  return { time, cycle, suffix: parts.slice(2).join(' ') }
}

export function formatScheduleSummary(schedule: string): string {
  const raw = schedule.trim()
  const fixed = fixedTime(raw)
  if (fixed?.cycle) return `${fixed.cycle.label} ${fixed.time}`
  if (fixed?.suffix === '* * 6,0') return `周末 ${fixed.time}`
  if (fixed?.suffix === '* * 7') return `每周日 ${fixed.time}`
  const human = cronHuman(raw)
  return human === raw ? '自定义时间' : human
}

function initialOnceTime(item: AssistantScheduleItem) {
  const ms = item.nextRunAt
  if (ms == null || !Number.isFinite(new Date(ms).getTime())) return ''
  // datetime-local represents a wall clock; use the same UTC+8 as the schedule.
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16)
}

function ScheduleEditor({
  item,
  busy,
  onSave,
  onCancel,
}: {
  item: AssistantScheduleItem
  busy: boolean
  onSave: (schedule: string) => void
  onCancel: () => void
}) {
  const fixed = fixedTime(item.schedule)
  const [cycle, setCycle] = useState(fixed?.cycle ? fixed.cycle.value : fixed ? 'keep' : '')
  const [time, setTime] = useState(() =>
    item.oneshot ? initialOnceTime(item) : (fixed?.time ?? ''),
  )
  const [error, setError] = useState('')
  const save = () => {
    try {
      if (item.oneshot) {
        onSave(buildSchedule('once', { at: `${time}+08:00` }).schedule)
        return
      }
      if (!cycle) throw new Error('请选择新的重复周期')
      const { schedule } = buildSchedule('daily', { time })
      const suffix = cycle === 'keep' && fixed ? fixed.suffix : `* * ${cycle}`
      onSave(schedule.replace(/\* \* \*$/, suffix))
    } catch (err) {
      setError(err instanceof Error ? err.message : '请检查提醒时间')
    }
  }
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        save()
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        {!item.oneshot && (
          <Select
            data-product-control
            aria-label="重复周期"
            className="min-w-0 flex-1 basis-28"
            placeholder="选择新周期"
            disabled={busy}
            value={cycle}
            options={
              fixed && !fixed.cycle ? [{ value: 'keep', label: '保留原周期' }, ...cycles] : cycles
            }
            onValueChange={(value) => {
              setCycle(value)
              setError('')
            }}
          />
        )}
        <Input
          data-product-control
          aria-label="提醒时间（北京时间）"
          data-testid={`assistant-schedule-time-${item.id}`}
          type={item.oneshot ? 'datetime-local' : 'time'}
          className="min-h-11 min-w-0 flex-1 basis-32 sm:min-h-10"
          disabled={busy}
          required
          value={time}
          onChange={(event) => {
            setTime(event.target.value)
            setError('')
          }}
        />
      </div>
      {error && (
        <p role="alert" className="text-meta text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-1">
        <button
          type="button"
          data-product-control
          disabled={busy}
          className={controlBtn}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="submit"
          data-product-control
          disabled={busy}
          className={cn(controlBtn, 'bg-accent text-accent-fg hover:bg-accent/90')}
        >
          {busy ? '保存中…' : '保存时间'}
        </button>
      </div>
    </form>
  )
}

export type AssistantSchedulesSectionProps = { auth: AuthSession }

type Action = 'toggle' | 'edit' | 'delete'
const errors = {
  toggle: '未能更新提醒状态，请重试',
  edit: '未能修改提醒时间，请重试',
  delete: '未能删除该提醒，请重试',
}

export function AssistantSchedulesSection({ auth }: AssistantSchedulesSectionProps) {
  const epoch = auth.snapshot().epoch
  // Two independent AuthSession instances can both be at epoch zero.
  const [session, setSession] = useState({ auth, generation: 0 })
  if (session.auth !== auth) {
    setSession({ auth, generation: session.generation + 1 })
    return null
  }
  return <Schedules key={`${session.generation}:${epoch}`} auth={auth} epoch={epoch} />
}

function Schedules({ auth, epoch }: AssistantSchedulesSectionProps & { epoch: number }) {
  const toast = useToast()
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<AssistantScheduleItem[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [active, setActive] = useState<{ id: string; mode: 'edit' | 'delete' } | null>(null)
  const [busy, setBusy] = useState<{ id: string; mode: Action } | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const owner = useRef<AuthSession | null>(null)
  const writing = useRef(false)

  useEffect(() => {
    owner.current = auth
    return () => {
      owner.current = null
    }
  }, [auth])

  useEffect(() => {
    void reloadNonce
    // If reopened mid-write, wait until the write settles before reading back.
    if (!open || items !== null || busy) return
    let cancelled = false
    void fetchAssistantSchedules(auth)
      .then((res) => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        if (!res?.ok || !Array.isArray(res.items)) setLoadFailed(true)
        else setItems([...res.items])
      })
      .catch(() => {
        if (!cancelled && auth.snapshot().epoch === epoch) setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [auth, epoch, items, open, reloadNonce, busy])

  const resetAction = () => {
    setActive(null)
    setActionError(null)
  }

  const mutate = async (item: AssistantScheduleItem, mode: Action, schedule?: string) => {
    const current = () => owner.current === auth && auth.snapshot().epoch === epoch
    if (!current() || writing.current) return
    writing.current = true
    setActionError(null)
    setBusy({ id: item.id, mode })
    const replace = (updated: AssistantScheduleItem) =>
      setItems((cur) => cur?.map((row) => (row.id === item.id ? updated : row)) ?? null)
    if (mode === 'toggle') replace({ ...item, enabled: !item.enabled })
    try {
      const res =
        mode === 'delete'
          ? await deleteAssistantSchedule(auth, item.id)
          : await patchAssistantSchedule(
              auth,
              item.id,
              mode === 'toggle' ? { enabled: !item.enabled } : { schedule },
            )
      if (!current()) return
      if (!res?.ok) throw new Error()
      if (mode === 'delete') {
        setItems((cur) => cur?.filter((row) => row.id !== item.id) ?? null)
      } else if (res.item?.id === item.id) {
        replace(res.item)
      } else {
        setItems(null)
      }
      resetAction()
    } catch {
      if (!current()) return
      if (mode === 'toggle') replace(item)
      if (mode === 'delete') setActive(null)
      setActionError(errors[mode])
      toast(errors[mode], 'error')
    } finally {
      if (current()) {
        writing.current = false
        setBusy(null)
      }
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
        onClick={() => {
          resetAction()
          setLoadFailed(false)
          setItems(null)
          setOpen((v) => !v)
        }}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Clock aria-hidden size={14} className="shrink-0 text-muted" />
          <span className="truncate">已安排的提醒与简报</span>
          {items && items.length > 0 && (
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
          {items && items.length > 0 && (
            <p className="text-caption text-muted">以下时间均为北京时间</p>
          )}
          {actionError && (
            <output
              data-testid="assistant-schedules-error"
              className="block text-caption text-danger"
            >
              {actionError}
            </output>
          )}
          {loadFailed ? (
            <div className="flex items-center justify-between gap-2 text-meta text-danger">
              <span>暂时无法读取提醒列表</span>
              <button
                type="button"
                data-product-control
                data-testid="assistant-schedules-retry"
                className={controlBtn}
                onClick={() => {
                  setLoadFailed(false)
                  setReloadNonce((n) => n + 1)
                }}
              >
                重试
              </button>
            </div>
          ) : !items ? (
            <p className="text-meta text-muted">正在读取提醒与简报…</p>
          ) : items.length === 0 ? (
            <p data-testid="assistant-schedules-empty" className="text-meta text-muted">
              暂无定时提醒或周期简报，直接告诉我即可安排
            </p>
          ) : (
            <ul className="divide-y divide-border" aria-label="已安排的提醒与简报（北京时间）">
              {items.map((item) => {
                const mode = active?.id === item.id ? active.mode : null
                const saving = busy?.id === item.id ? busy.mode : null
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
                          item.enabled ? 'bg-success-soft/70 text-success' : 'bg-hover text-muted',
                        )}
                      >
                        {item.enabled ? '启用中' : '已暂停'}
                      </span>
                    </div>
                    <div className="space-y-0.5 text-meta tabular-nums text-muted">
                      <p>
                        上次：{formatRun(item.lastRunAt, item.lastStatus ? '时间未知' : '暂无记录')}
                        {item.lastStatus && (
                          <span className={cn(item.lastStatus === 'error' && 'text-danger')}>
                            {' '}
                            · {runLabels[item.lastStatus]}
                          </span>
                        )}
                      </p>
                      <p>下次：{item.enabled ? formatRun(item.nextRunAt, '暂无时间') : '已暂停'}</p>
                      <p>去向：{item.isOriginSession ? '原对话' : '独立后台会话'}</p>
                    </div>
                    {mode === 'edit' ? (
                      <ScheduleEditor
                        item={item}
                        busy={Boolean(busy)}
                        onCancel={resetAction}
                        onSave={(schedule) => void mutate(item, 'edit', schedule)}
                      />
                    ) : mode === 'delete' ? (
                      <div className="flex flex-wrap items-center justify-end gap-1">
                        <span className="mr-auto text-meta text-fg">删除后无法恢复</span>
                        <button
                          type="button"
                          data-product-control
                          disabled={Boolean(busy)}
                          className={controlBtn}
                          onClick={resetAction}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          data-product-control
                          data-testid={`assistant-schedule-confirm-delete-${item.id}`}
                          disabled={Boolean(busy)}
                          className={cn(controlBtn, 'bg-danger text-danger-fg hover:bg-danger/90')}
                          onClick={() => void mutate(item, 'delete')}
                        >
                          {saving === 'delete' ? '删除中…' : '确认删除'}
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-end gap-1">
                        <button
                          type="button"
                          data-product-control
                          data-testid={`assistant-schedule-edit-${item.id}`}
                          disabled={Boolean(busy)}
                          className={cn(controlBtn, 'text-accent')}
                          onClick={() => {
                            setActionError(null)
                            setActive({ id: item.id, mode: 'edit' })
                          }}
                        >
                          改时间
                        </button>
                        <button
                          type="button"
                          data-product-control
                          data-testid={`assistant-schedule-toggle-${item.id}`}
                          disabled={Boolean(busy)}
                          className={cn(
                            controlBtn,
                            item.enabled ? 'text-muted hover:text-fg' : 'text-accent',
                          )}
                          onClick={() => {
                            resetAction()
                            void mutate(item, 'toggle')
                          }}
                        >
                          {saving === 'toggle' ? '处理中…' : item.enabled ? '暂停' : '恢复'}
                        </button>
                        <button
                          type="button"
                          data-product-control
                          data-testid={`assistant-schedule-delete-${item.id}`}
                          disabled={Boolean(busy)}
                          className={cn(controlBtn, 'text-muted hover:text-danger')}
                          onClick={() => {
                            setActionError(null)
                            setActive({ id: item.id, mode: 'delete' })
                          }}
                        >
                          删除
                        </button>
                      </div>
                    )}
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
