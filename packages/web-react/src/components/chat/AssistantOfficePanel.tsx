import type {
  AssistantDuty,
  AssistantOfficeCommand,
  AssistantOfficeReport,
} from '@openclaude/protocol/browser'
import { ChevronDown, Radar } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, fetchAuthenticatedJson } from '../../lib/api'
import type { AuthSession } from '../../lib/types'
import { Select } from '../ui/Select'
import { Textarea } from '../ui/Textarea'
import { AssistantResponsibility } from './AssistantResponsibility'

const control = 'oc-btn-tactile min-h-11 min-w-11 rounded-lg px-2 text-meta font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-8 [@media(hover:none)]:min-h-11'
const modes = [
  { value: 'normal', label: '定期复查 · 有变化再汇报' },
  { value: 'changes', label: '盯项目变化 · 有变化再处理' },
  { value: 'report', label: '固定简报 · 每次都交付' },
]
const frequencies = [
  { value: '24', label: '每天一次' },
  { value: '12', label: '每 12 小时' },
  { value: '6', label: '每 6 小时' },
]
const reasonLabels = {
  overdue: '已到期', soon: '一天内到期', dependency: '前置已完成', review: '待验收',
  held: '已暂停', working: '执行中', blocked: '受阻', queued: '待执行',
}
const statusLabels = { succeeded: '有回报', failed: '执行失败', silent: '静默结束' }

function time(value?: string | number | null) {
  if (!value) return '暂无记录'
  return new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

type ActionProps = { busy: boolean; send: (command: AssistantOfficeCommand) => void }

function DutyRow({ item, busy, send }: ActionProps & { item: AssistantDuty }) {
  const [confirm, setConfirm] = useState(false)
  return (
    <li className="space-y-1 border-t border-border py-2 [overflow-wrap:anywhere]">
      <p className="font-medium">{item.goal}</p>
      <p className="text-caption text-muted">
        {item.mode === 'changes' ? '盯项目变化 · ' : item.mode === 'report' ? '固定简报 · ' : ''}
        {item.enabled ? `下次 ${time(item.nextAt)}` : '已暂停'}
        {item.status && ` · 上次 ${time(item.checkedAt)} ${statusLabels[item.status]}`}
      </p>
      {item.checks && <p className="text-caption text-muted">
        最近 {item.checks.total} 次有效检查中，{item.checks.skipped} 次未调用模型
      </p>}
      {item.summary && item.status !== 'silent' && <p className="text-muted">{item.summary}</p>}
      <div className="flex flex-wrap items-center justify-end gap-1">
        {confirm ? <>
          <span className="mr-auto text-muted">删除后无法恢复</span>
          <button data-product-control type="button" className={control} onClick={() => setConfirm(false)}>保留</button>
          <button data-product-control type="button" className={`${control} text-danger`} disabled={busy}
            onClick={() => send({ action: 'remove', id: item.id })}>确认删除</button>
        </> : <>
          <button data-product-control type="button" className={`${control} text-muted`} disabled={busy}
            onClick={() => setConfirm(true)}>删除</button>
          <button data-product-control type="button" className={`${control} text-accent`} disabled={busy}
            onClick={() => send({ action: item.enabled ? 'pause' : 'resume', id: item.id })}>
            {item.enabled ? '暂停职责' : '恢复职责'}
          </button>
        </>}
      </div>
    </li>
  )
}

function NewDuty({ report, busy, send, close, initial }: ActionProps & {
  report: AssistantOfficeReport; close: () => void; initial: string
}) {
  const [goal, setGoal] = useState(initial)
  const [mode, setMode] = useState<'normal' | 'changes' | 'report'>('normal')
  const [projectId, setProjectId] = useState('')
  const [hours, setHours] = useState<6 | 12 | 24>(24)
  return (
    <div className="space-y-2 rounded-xl border border-border p-2">
      {Array.isArray(report.follows) && <Select aria-label="托管方式" inputSize="sm" value={mode} options={modes} disabled={busy}
        onValueChange={v => setMode(v as typeof mode)} />}
      <Textarea rows={3} aria-label="长期职责" maxLength={1200} value={goal} disabled={busy}
        placeholder="例如：核对本周交付，发现遗漏就补齐资料，只有需要我决定时才汇报。"
        onChange={event => setGoal(event.target.value)} />
      <div className="grid grid-cols-2 gap-2">
        <Select aria-label="关联项目" inputSize="sm" value={projectId} disabled={busy}
          onValueChange={setProjectId} options={[{ value: '', label: '不关联项目' },
            ...report.projects.map(p => ({ value: p.id, label: p.name }))]} />
        <Select aria-label="执行频率" inputSize="sm" value={String(hours)} options={frequencies} disabled={busy}
          onValueChange={v => setHours(Number(v) as 6 | 12 | 24)} />
      </div>
      <p className="text-caption leading-relaxed text-muted">
        {mode === 'changes' ? '请关联看板项目。仅检查任务变动、评论及到期节点，未变化不调用模型。不监控项目外的信息。'
          : mode === 'report' ? '即使没有变化，也会按时生成简报。' : '每次复查都可能调用模型，无变化不汇报。'}
        首次检查约 2 分钟后，每天 {24 / hours} 次，模型按实际用量计费。仅限已授权、可逆工作，回报留在助理里。
      </p>
      <div className="flex justify-end gap-2">
        <button data-product-control type="button" className={control} disabled={busy} onClick={close}>取消</button>
        <button data-product-control type="button" className={`${control} bg-accent-soft text-accent`}
          disabled={busy || !goal.trim() || (mode !== 'normal' && !report.follows) || (mode === 'changes' && !projectId) || report.scheduler !== 'available'}
          onClick={() => send({ ...(mode === 'normal' ? { action: 'create' as const } : { action: 'createSmart' as const, mode }),
            goal: goal.trim(), hours, ...(projectId ? { projectId } : {}) })}>
          确认开启
        </button>
      </div>
    </div>
  )
}

function Queue({ report, busy, send }: ActionProps & { report: AssistantOfficeReport }) {
  const [limit, setLimit] = useState(5)
  const { counts, watching, focus, board } = report
  return (
    <div className="space-y-1 rounded-xl bg-hover/60 px-2.5 py-2">
      <div className="flex flex-wrap items-center justify-between">
        <span className="font-medium">{watching ? '任务巡查' : '巡查已暂停'}</span>
        <button data-product-control type="button" className={`${control} text-accent`} disabled={busy}
          onClick={() => send({ action: 'watch', enabled: !watching })}>{watching ? '暂停巡查' : '恢复巡查'}</button>
      </div>
      {board === 'unavailable' ? <p className="text-warning">看板暂不可用，未能核对进度。</p> : <>
        <p>{counts.waiting_human} 待验收 · {counts.running} 执行中 · {counts.ready} 待执行 · {counts.blocked} 受阻</p>
        {board === 'paused' && <p className="text-warning">看板自动执行已暂停，巡查不会代为恢复。</p>}
        <p className="text-caption leading-relaxed text-muted">
          {watching ? `只读巡查，不调用模型。上次 ${time(report.checkedAt)}，下次 ${time(report.nextCheckAt)}`
            : '下方是当前快照，不主动汇总变化。'}
        </p>
        {focus.length > 0 && <ul className="divide-y divide-border">
          {focus.slice(0, limit).map(item => (
            <li key={item.identifier} className="space-y-0.5 py-2 [overflow-wrap:anywhere]">
              <p className="text-fg"><span className="text-muted">{item.identifier} · </span>{item.title}</p>
              <p className="text-caption text-muted">
                {reasonLabels[item.reason]}{item.dueAt ? ` ${time(item.dueAt)}` : ''} · {item.next}
              </p>
              {watching && report.follows && report.follows.length < 20 && !report.follows?.some(t => t.identifier === item.identifier) &&
                <button data-product-control type="button" disabled={busy} className={`${control} text-accent`}
                  aria-label={`跟进到结果 ${item.identifier}`}
                  onClick={() => send({ action: 'follow', identifier: item.identifier })}>跟进到结果</button>}
            </li>
          ))}
        </ul>}
        {limit < focus.length && <button data-product-control type="button" className={`${control} text-accent`}
          onClick={() => setLimit(limit + 10)}>再看 {Math.min(10, focus.length - limit)} 项</button>}
      </>}
    </div>
  )
}

export default function AssistantOfficePanel({ auth }: { auth: AuthSession }) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const adding = draft !== null
  const [report, setReport] = useState<AssistantOfficeReport>()
  const [hidden, setHidden] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = useRef<AbortController | null>(null)
  const epoch = auth.snapshot().epoch
  const load = useCallback(async (command?: AssistantOfficeCommand) => {
    if (current.current) return
    const controller = new AbortController()
    current.current = controller
    setBusy(true)
    setError('')
    const timeout = setTimeout(() => controller.abort(), 15_000)
    try {
      const data = await fetchAuthenticatedJson<AssistantOfficeReport>(auth, '/api/assistant/office', {
        ...(command ? { method: 'PUT', body: JSON.stringify(command) } : {}), signal: controller.signal,
      })
      if (current.current !== controller || epoch !== auth.snapshot().epoch) return
      if (!Array.isArray(data?.duties) || !data.counts) throw new Error('invalid report')
      setReport(data)
      if (command?.action === 'create' || command?.action === 'createSmart') setDraft(null)
    } catch (e) {
      if (current.current !== controller || epoch !== auth.snapshot().epoch) return
      if (!command && e instanceof ApiError && e.status === 404) setHidden(true)
      else setError(e instanceof ApiError && e.code === 'DUTY_EXISTS' ? '这项职责已经在托管中。'
        : e instanceof ApiError && e.code === 'DUTY_LIMIT' ? '最多托管 6 项，请先移除不再需要的职责。'
        : e instanceof ApiError && e.code === 'FOLLOW_UNAVAILABLE' ? '请刷新任务状态，最多同时跟进 20 项。'
        : e instanceof ApiError && e.code === 'PROJECT_UNAVAILABLE' ? '请选择仍可用的看板项目。'
        : '未能核实最新状态，请刷新后再操作。')
    } finally {
      clearTimeout(timeout)
      if (current.current === controller) {
        current.current = null
        setBusy(false)
      }
    }
  }, [auth, epoch])

  useEffect(() => {
    if (!open) return
    void load()
    return () => {
      current.current?.abort()
      current.current = null
    }
  }, [load, open])
  useEffect(() => {
    if (!open) return
    const timer = setInterval(() => { if (!document.hidden) void load() }, 60_000)
    return () => clearInterval(timer)
  }, [open, load])

  if (hidden) return null
  const active = report?.duties.filter(d => d.enabled).length ?? 0
  return (
    <section className="mb-2 min-w-0 text-meta text-fg" data-testid="assistant-office">
      <button data-product-control type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className={`${control} flex w-full items-center gap-2`}>
        <Radar size={16} aria-hidden className="shrink-0 text-accent" />全天候托管
        <span className="ml-auto truncate text-caption text-muted">
          {error ? '待刷新' : !report ? (open ? '正在核对' : '巡查与长期职责') : report.scheduler === 'unavailable' ? '调度暂不可用'
            : active ? `${active} 项职责` : report.watching && report.board !== 'unavailable' ? '巡查中' : '未在巡查'}
        </span>
        <ChevronDown aria-hidden size={14} className={open ? 'rotate-180' : ''}/>
      </button>
      {open && <div className="space-y-2 py-1">
        {report && <>
          <AssistantResponsibility report={report} busy={busy} send={load} draft={setDraft} adding={adding} />
          <Queue report={report} busy={busy} send={load} />
          <div className="flex items-center justify-between">
            <span className="font-medium">长期职责</span>
            {!adding && <button data-product-control type="button" className={`${control} text-accent`}
              disabled={busy || report.scheduler !== 'available'} onClick={() => setDraft('')}>新增职责</button>}
          </div>
          {report.scheduler === 'unavailable' && <p className="text-warning">未能连接调度器，无法核实执行状态。</p>}
          {!adding && !report.duties.length && <p className="text-muted">设定目标和频率，离开页面后也会继续跟进。有变化再汇报。</p>}
          {adding && <NewDuty initial={draft} report={report} busy={busy} send={load} close={() => setDraft(null)} />}
          <ul>{report.duties.map(item => <DutyRow key={item.id} item={item} busy={busy} send={load} />)}</ul>
          {(active > 0 || report.watching) && <p className="text-caption text-muted">暂停全部只停止后续巡查和职责，不中断在办任务、看板执行或普通提醒。</p>}
        </>}
        {error && <p role="alert" className="text-warning">{error}</p>}
        <div className="flex justify-end gap-1">
          <button data-product-control type="button" className={control} disabled={busy} onClick={() => void load()}>刷新托管</button>
          {(active > 0 || report?.watching) && <button data-product-control type="button" className={control} disabled={busy}
            onClick={() => void load({ action: 'pauseAll' })}>暂停全部托管</button>}
        </div>
      </div>}
    </section>
  )
}
