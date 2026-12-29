import type { AssistantOfficeCommand, AssistantOfficeReport } from '@openclaude/protocol/browser'
import { useDeveloperMode } from '../../lib/developerMode'

const action = 'oc-btn-tactile min-h-11 min-w-11 rounded-lg px-2 text-meta font-medium text-accent hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-8 [@media(hover:none)]:min-h-11'
const lanes = { advance: '可推进', prepare: '先核实', decide: '待决定', await: '跟进中', hold: '暂停' }
const modes: Record<string, string> = { single_worker: '单人', swarm_parallel: '并行', roundtable_debate: '多视角' }
const routingSources: Record<string, string> = {
  auto: '自动匹配',
  manual: '手动指定',
  rule: '按规则',
  default: '默认配置',
  fallback: '兜底选择',
  planner: '智能规划',
  duty: '定时职责',
}
const routingTiers: Record<string, string> = {
  routine: '常规',
  standard: '标准',
  complex: '复杂',
  deep: '深度',
  fast: '快速',
  light: '轻量',
  heavy: '深度',
  premium: '高阶',
}
function stamp(ms: number) {
  return new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour:'2-digit', minute:'2-digit' })
}

export function AssistantPlan({ report, busy, send, draft, adding }: {
  report: AssistantOfficeReport; busy: boolean; send: (c: AssistantOfficeCommand) => void
  draft: (goal: string) => void; adding: boolean
}) {
  const [devMode] = useDeveloperMode()
  const c = report.continuity
  if (!c) return null
  const late = !c.lastSweep || Date.now() - c.lastSweep > 600_000
  const historical = c.receipts.filter(r => r.historical && r.issue)
  const current = c.receipts.filter(r => !r.historical || !r.issue)
  const receipt = (r: typeof c.receipts[number]) => (
    <div key={r.key} className="mt-2 text-caption text-muted">
      <p>{stamp(r.at)} · {r.label}</p>
      {!r.historical && <p>{r.detail}</p>}
      {r.issue && <button type="button" data-product-control className={action} disabled={busy}
        onClick={() => send({ action: 'reviewed', key: r.key })}>已知悉，不重发</button>}
    </div>
  )
  const next = report.focus.filter(t => t.plan && t.plan.group !== 'hold')
    .sort((a,b) => (a.priority ?? '').localeCompare(b.priority ?? '') || (b.plan?.score ?? 0) - (a.plan?.score ?? 0)).slice(0,3)
  return <div className="space-y-2 rounded-xl border border-border p-3 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <strong className="font-medium">接下来</strong>
      <span className={report.watching && late ? 'text-warning' : 'text-muted'}>
        {!report.watching ? '已暂停' : !c.lastSweep ? '等待首轮后台检查' :
          `${late ? '检查逾时 · ' : '后台检查 · '}${stamp(c.lastSweep)}`}
      </span>
    </div>
    {!!c.recoveredAt && <p className="text-caption text-muted">
      {stamp(c.recoveredAt)} 已重新核对，距上次检查 {Math.ceil(c.gapMs / 60000)} 分钟
    </p>}
    {report.board !== 'unavailable' && <>
      <p className="text-caption text-muted">{c.overdue} 已到期 · {c.stale} 进展待核实 · {c.waiting} 等待中</p>
      {next.map(t => <div key={t.identifier} className="space-y-0.5 border-t border-border pt-2">
        <p><span className="mr-1 text-accent">{lanes[t.plan!.group]}</span>{t.identifier} · {t.title}</p>
        <p className="text-caption leading-relaxed text-muted">{t.plan!.signal}
          {t.plan!.unlocks > 0 && ` · 影响 ${t.plan!.unlocks} 项后续工作`}</p>
        {!adding && t.plan!.group === 'prepare' && /^[A-Za-z0-9_-]{1,64}$/.test(t.identifier) &&
          <button type="button" data-product-control className={action} disabled={busy}
            onClick={() => draft(`只读核对任务 ${t.identifier} 的阻塞原因、前置回执及剩余条件。整理可选方案、推荐做法和依据。不得重派、解锁或修改任务，已经结束则明确报告。`)}>拟定复查职责</button>}
      </div>)}
    </>}
    {!!c.receipts.length && <details open={c.unresolved > 0}>
      <summary className="cursor-pointer text-meta">回执核对 · {c.unresolved} 待核实 · 近一天 {c.delivered} 个回合已完成</summary>
      {current.map(receipt)}
      {!!historical.length && <details className="mt-2 rounded-lg bg-hover px-3 py-1">
        <summary className="cursor-pointer py-2 text-meta text-muted">历史操作缺少回执 · 未重复派发</summary>
        <p className="text-caption text-muted">无法核实是否执行。知悉只收起提醒，不会重新执行或标记完成。</p>
        {historical.map(receipt)}
      </details>}
    </details>}
    <details className="text-caption text-muted">
      <summary className="cursor-pointer">模型与分工 · 常规 {c.routineModel}</summary>
      <p>新派单按复杂度推荐专家、模型和模式。下方为派单决策，不代表实际用量或人数。原会话沿用原模型；定时职责单独执行。</p>
      {!c.routing.length && <p>还没有可核实的新派单记录。</p>}
      {c.routing.map((r,i) => {
        const sourceText = devMode ? r.source : (routingSources[r.source.toLowerCase()] ?? '自动匹配')
        const tierText = devMode ? r.tier : (routingTiers[r.tier.toLowerCase()] ?? '标准')
        return <p key={`${r.at}-${i}`}>{stamp(r.at)} · {sourceText} · {tierText} · {modes[r.mode] ?? r.mode} · {r.model}</p>
      })}
    </details>
  </div>
}
