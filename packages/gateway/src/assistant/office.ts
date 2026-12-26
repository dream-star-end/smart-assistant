import { localClockZone } from '../gatewayRuntimeSettings.js'
import { instructions } from './dutySpec.js'
import { createHash, randomUUID } from 'node:crypto'
import type { AssistantDuty, AssistantNotifyPolicy, AssistantOfficeReport, AssistantQuotaAnomaly } from '@openclaude/protocol'
import { limitedDuty } from './officeControl.js'
import type { CronJob } from '../cronTypes.js'
import { ASSISTANT_DUTY_PREFIX } from '../contracts/assistantDuty.js'
import type { CronJobWithMeta } from '../cronCrud.js'
import type { CronScheduler } from '../cronScheduler.js'
import { readArchivedCronOutput } from '../storageSeam/cronHistory.js'
import type { TaskboardDb } from '../taskboard/db/schema.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { AssistantError, type Body, field } from './operations.js'
import { emptyQueue, inspectQueue, personalBoard, signalFor, type OfficeQueue } from './officeQueue.js'
import { CHANGE_PREFIX, REPORT_PREFIX, projectDigest } from './changeDuty.js'

const INTERVAL = 5 * 60_000
const QUOTA_COOLDOWN = 24 * 60 * 60_000
const UNREAD_QUOTA_COOLDOWN = 7 * QUOTA_COOLDOWN
type Clock = Pick<CronScheduler, 'listJobsWithMeta' | 'listJobRuns' | 'addJob' | 'updateJob' | 'removeJob'>
interface Ports {
  uid: string
  routineModel?: string
  reconcileProofs?: (now: number, stop: () => boolean) => Promise<void>
  checkQuotaAnomaly?: () => Promise<AssistantQuotaAnomaly | null>
  onImmediateAlert?: (id: string, title: string, text: string, originSessionKey: string) => void
  heartbeat?: (enabled: boolean) => void
  inbox: AssistantCallbackInbox
  clock: () => Clock | null
  db?: () => TaskboardDb | null
  now?: () => number
  wake: (jobId: string) => void
  warn: (error: unknown) => void
  reconcile?: () => void
  healthy?: () => boolean
  output?: typeof readArchivedCronOutput
}

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex').slice(0, 32)
}

function duty(job: CronJobWithMeta): AssistantDuty {
  return {
    id: job.id, model: job.model, usage: job.officeUsage, enabled: job.enabled !== false, schedule: job.schedule,
    goal: job.prompt.startsWith(instructions(job.id)) ? job.prompt.slice(instructions(job.id).length) : job.prompt,
    ...(job.id.startsWith(CHANGE_PREFIX) ? { mode: 'changes' as const, checks: job.officeChecks }
      : job.id.startsWith(REPORT_PREFIX) ? { mode: 'report' as const } : {}),
    projectId: job.boardProjectId ?? undefined, nextAt: job.nextRunAt, checkedAt: job.lastRunFinishedAt,
    status: job.lastRunStatus, summary: (job.lastRunError || job.lastRunSummary || '').slice(0, 500),
  }
}

// One per personal gateway. The scheduler is the only executor; this observer never submits a turn.
export class AssistantOffice {
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private tail: Promise<unknown> = Promise.resolve()
  private ticking = false
  private boardVersion = ''
  private readonly seen = new Map<string, string>()
  constructor(private readonly ports: Ports) {}

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(() => {
      if (this.stopped) throw new AssistantError(503, 'OFFICE_STOPPED')
      return fn()
    })
    this.tail = run.catch(() => undefined)
    return run
  }

  start() {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => { void this.tick() }, INTERVAL)
    this.timer.unref()
    void this.tick()
  }
  stop() {
    this.stopped = true
    clearInterval(this.timer)
  }

  private async jobs(clock: Clock) {
    return (await clock.listJobsWithMeta()).filter(job =>
      job.id.startsWith(ASSISTANT_DUTY_PREFIX) && job.sourceUserId === this.ports.uid && job.agent === 'main')
  }
  private queue(now: number) {
    try {
      const db = (this.ports.db ?? personalBoard)()
      if (db) return inspectQueue(db, now)
    } catch (error) { this.ports.warn(error) }
    return emptyQueue()
  }

  // The existing board tick checks two cheap SQLite counters. Same-process
  // writes change total_changes; other writers advance data_version.
  react() {
    if (this.ticking || this.stopped) return
    try {
      const { inbox, uid } = this.ports
      if (!inbox.getPrimarySession(uid) || !inbox.officeState(uid).watching) return
      const db = (this.ports.db ?? personalBoard)()
      if (!db) return
      const version = JSON.stringify(db.prepare('SELECT total_changes(),data_version FROM pragma_data_version').get())
      if (version !== this.boardVersion) {
        this.boardVersion = version
        void this.tick()
      }
    } catch (error) { this.ports.warn(error) }
  }

  async tick() {
    if (this.ticking || this.stopped) return
    this.ticking = true
    try {
      const { inbox, uid } = this.ports
      if (!inbox.getPrimarySession(uid)) return
      if (inbox.officeState(uid).watching) {
        try { await this.ports.reconcileProofs?.((this.ports.now ?? Date.now)(), () => this.stopped || !inbox.officeState(uid).watching) }
        catch (error) { this.ports.warn(error) }
      }
      if (this.stopped) return
      await this.serialize(async () => {
        if (inbox.officeState(uid).watching) {
          try { this.ports.reconcile?.() } catch (error) { this.ports.warn(error) }
        }
        if (inbox.officeState(uid).watching && inbox.autonomy.get(uid)?.verify) {
          try {
            const board = (this.ports.db ?? personalBoard)()
            if (board) {
              const { acceptDeliveries } = await import('./autonomyAcceptance.js')
              const closed = await acceptDeliveries(inbox,uid,board,()=>this.stopped,this.ports.now)
              if (closed.length) this.post(`accepted-${hash(closed.join(','))}`,'报告交付已验收',`${closed.join('、')} · 证据已附在任务记录中`)
            }
          } catch (error) { this.ports.warn(error) }
        }
        if (!this.stopped) await this.refresh(true)
      })
    } catch (error) { this.ports.warn(error) }
    finally { this.ticking = false }
  }

  async handle(userId: string, command?: Body) {
    if (userId !== this.ports.uid) throw new AssistantError(403, 'OFFICE_OWNER_REQUIRED')
    return this.serialize(async () => {
      if (command) await this.change(command)
      return this.refresh()
    })
  }

  private async change(body: Body) {
    const { inbox, uid } = this.ports
    if (body.action === 'reviewed') {
      const key = field(body,'key',64)
      if (!key || !inbox.receipts.review(uid,key,(this.ports.now ?? Date.now)())) throw new AssistantError(409,'PROOF_CHANGED')
      return
    }
    if (body.action === 'watch' && typeof body.enabled === 'boolean') {
      if (body.enabled && inbox.officeState(uid).watching) return
      inbox.setOfficeWatch(uid, body.enabled)
      inbox.control.reset(uid)
      if (!body.enabled) this.ports.heartbeat?.(false)
      this.boardVersion = ''
      return
    }
    const records = inbox.officeRecords
    if (body.action === 'follow' || body.action === 'unfollow') {
      const id = field(body, 'identifier', 128)
      if (!id) throw new AssistantError(400, 'INVALID_TICKET')
      if (body.action === 'unfollow') return records.remove(uid, id)
      if (!inbox.getPrimarySession(uid) || !inbox.officeState(uid).watching) throw new AssistantError(409, 'WATCH_REQUIRED')
      const db = (this.ports.db ?? personalBoard)()
      if (!db || !records.follow(uid, db, id)) throw new AssistantError(409, 'FOLLOW_UNAVAILABLE')
      return
    }
    if (body.action === 'later' || body.action === 'dismissIdea') {
      const id = field(body, 'id', 64)
      if (!id || !/^[a-f0-9]{64}$/.test(id)) throw new AssistantError(400, 'INVALID_IDEA')
      return records.hide(uid, id, body.action === 'later' ? (this.ports.now ?? Date.now)() + 7 * 86_400_000 : Number.MAX_SAFE_INTEGER)
    }
    const clock = this.ports.clock()
    if (!clock) throw new AssistantError(503, 'SCHEDULES_UNAVAILABLE')
    const jobs = await this.jobs(clock)
    const limited = body.action === 'createLimited'
    if (body.action === 'create' || body.action === 'createSmart' || limited) {
      if (this.ports.healthy?.() === false) throw new AssistantError(503, 'SCHEDULES_UNAVAILABLE')
      const goal = field(body, 'goal', 1200)
      const hours = body.hours
      if (!goal || (hours !== 6 && hours !== 12 && hours !== 24)) throw new AssistantError(400, 'INVALID_DUTY')
      if (!inbox.getPrimarySession(uid)) throw new AssistantError(409, 'PRIMARY_REQUIRED')
      const projectId = field(body, 'projectId', 128)
      const now = (this.ports.now ?? Date.now)()
      if (projectId && !this.queue(now).projects.some(p => p.id === projectId)) {
        throw new AssistantError(409, 'PROJECT_UNAVAILABLE')
      }
      const mode = limited && body.mode === 'normal' ? undefined : body.mode
      if (limited && (!this.ports.routineModel || !['normal','changes','report'].includes(String(body.mode)) ||
        (body.days !== 7 && body.days !== 30) || typeof body.daily !== 'number' || !Number.isInteger(body.daily) ||
        body.daily < 1 || body.daily > 24 / hours)) throw new AssistantError(400, 'INVALID_ALLOWANCE')
      if ((body.action === 'createSmart' || (limited && body.mode !== 'normal')) ? mode !== 'changes' && mode !== 'report' : mode !== undefined) {
        throw new AssistantError(400, 'INVALID_DUTY')
      }
      const baseline = mode === 'changes' && projectId
        ? projectDigest((this.ports.db ?? personalBoard)(), projectId, now) : null
      if (mode === 'changes' && !baseline) throw new AssistantError(409, 'PROJECT_UNAVAILABLE')
      const id = (baseline ? CHANGE_PREFIX : mode === 'report' ? REPORT_PREFIX : ASSISTANT_DUTY_PREFIX) + (limited ? 'limited-' : '') + randomUUID()
      if (jobs.some(j => duty(j).goal === goal && (j.boardProjectId || '') === (projectId || ''))) {
        throw new AssistantError(409, 'DUTY_EXISTS')
      }
      if (jobs.length >= 6) throw new AssistantError(409, 'DUTY_LIMIT')
      // Spread checks out; the first one starts at the next matching minute.
      const local = new Date(new Date(now + 120_000).toLocaleString('en-US', { timeZone: localClockZone() }))
      const minute = local.getMinutes()
      const hour = local.getHours() % hours
      const slots = Array.from({ length: 24 / hours }, (_, i) => hour + i * hours)
      const job: CronJob = {
        ...(this.ports.routineModel ? { model: this.ports.routineModel } : {}),
        ...(baseline ? { officeBaseline: baseline } : {}),
        id, sourceUserId: uid, agent: 'main', enabled: true,
        label: `托管 · ${goal.slice(0, 40)}`, prompt: instructions(id) + goal,
        schedule: `${minute} ${slots.join(',')} * * *`, createdAt: now,
        deliver: 'local', resume: 'isolated', oneshot: false,
        ...(projectId ? { projectMode: 'fixed', boardProjectId: projectId } : {}),
      }
      // Grant first. A crash between writes can only leave an inert grant, never an unguarded job.
      if (limited) inbox.control.grant(uid,job,now + Number(body.days)*86_400_000,Number(body.daily))
      await clock.addJob(job)
      return
    }
    if (body.action === 'pauseAll') {
      inbox.setOfficeWatch(uid, false)
      inbox.control.reset(uid)
      this.ports.heartbeat?.(false)
      for (const job of jobs) if (limitedDuty(job.id)) inbox.control.setPaused(uid,job,true,Date.now())
      for (const job of jobs) {
        if (job.enabled !== false && !await clock.updateJob(job.id, { enabled: false })) {
          throw new AssistantError(409, 'DUTY_CHANGED')
        }
      }
      return
    }
    const job = jobs.find(j => j.id === body.id)
    if (!job) throw new AssistantError(404, 'DUTY_NOT_FOUND')
    const limitedJob = limitedDuty(job.id)
    const at = (this.ports.now ?? Date.now)()
    if (limitedJob && (body.action === 'remove' || body.action === 'pause')) inbox.control.setPaused(uid,job,true,at)
    if (body.action === 'remove') {
      if (!await clock.removeJob(job.id)) throw new AssistantError(409, 'DUTY_CHANGED')
    } else if (body.action === 'pause' || body.action === 'resume') {
      if (body.action === 'resume' && (!job.prompt.startsWith(instructions(job.id))
        || job.deliver !== 'local' || job.resume !== 'isolated')) throw new AssistantError(409, 'DUTY_CHANGED')
      if (limitedJob && body.action === 'resume' && !['active','paused'].includes(inbox.control.status(uid,job,at).state)) {
        throw new AssistantError(409,'GRANT_EXPIRED')
      }
      if (!await clock.updateJob(job.id, { enabled: body.action === 'resume' })) {
        throw new AssistantError(409, 'DUTY_CHANGED')
      }
      if (limitedJob && body.action === 'resume' && !inbox.control.setPaused(uid,job,false,(this.ports.now ?? Date.now)())) {
        throw new AssistantError(409,'GRANT_EXPIRED')
      }
    } else throw new AssistantError(400, 'INVALID_ACTION')
  }

  private post(
    id: string,
    goal: string,
    output: string,
    failed = false,
    createdAt?: number,
    options: { notifyPolicy?: AssistantNotifyPolicy; topic?: string } = {},
  ) {
    if (this.stopped) return
    const { notifyPolicy = 'quiet_pill', topic } = options
    const { inbox, uid } = this.ports
    const primary = inbox.getPrimarySession(uid)
    if (!primary) return
    const originSessionKey = `agent:${primary.agentId}:webchat:dm:${primary.sessionId}`
    const { reused } = inbox.enqueueCallback({
      userId: uid,
      originSessionKey,
      jobId: id,
      terminalVersion: 1,
      notifyPolicy,
      createdAt,
      payload: { goal, agentId: 'main', office: true,
        ...(topic && !failed ? { officeTopic: hash(topic) } : {}),
        ...(failed ? { error: output } : { output }) },
    })
    if (!reused) {
      this.ports.wake(id)
      if (notifyPolicy === 'immediate') {
        this.ports.onImmediateAlert?.(id, goal, output, originSessionKey)
      }
    }
  }

  private notifyQuotaAnomaly(anomaly: AssistantQuotaAnomaly, now: number) {
    const { inbox, uid } = this.ports
    // Bucket changes alone are not a reason to wake the assistant. Keep
    // acute and sustained spikes independent, and bound even an unread mute.
    const prefix = `quota-anomaly-${anomaly.reason}-`
    const previous = inbox.latestQuotaAlert(uid, prefix)
    if (previous) {
      if (previous.state === 'pending' && previous.notifyPolicy === 'immediate') return
      const unread = previous.state !== 'read' && previous.readAt == null
      if (now - previous.createdAt < (unread ? UNREAD_QUOTA_COOLDOWN : QUOTA_COOLDOWN)) return
    }
    const fingerprint = hash(anomaly.fingerprint)
    const alertKey = prefix + fingerprint
    // The previous release keyed receipts by fingerprint alone.
    if (inbox.hasCallbackForJob(uid, alertKey) || inbox.hasCallbackForJob(uid, `quota-anomaly-${fingerprint}`)) return
    const parts = [
      `检测到${anomaly.windowLabel}额度消耗明显偏高（累计 ${anomaly.credits} 积分${
        anomaly.ratio != null ? `，约为平时均值的 ${anomaly.ratio} 倍` : ''
      }）。`,
      anomaly.topModel ? `主要消耗模型：${anomaly.topModel}。` : '',
      '任务仍在运行。若不是计划内用量，请检查后台任务是否重复执行。',
    ].filter(Boolean)
    this.post(alertKey, '额度异常消耗提醒', parts.join(' '), false, now, { notifyPolicy: 'immediate' })
  }

  private observe(queue: OfficeQueue, now: number) {
    if (queue.board === 'unavailable') return
    const { inbox, uid } = this.ports
    const prior = inbox.officeState(uid)
    if (!prior.watching || !inbox.getPrimarySession(uid)) return
    const signals = queue.focus.flatMap(item => signalFor(item) ?? [])
    // Record waiting edges quietly. Only the transition from a known blocked
    // path to an executable one is interesting, not every minute it stays ready.
    const previous = new Set(prior.signals)
    const released = new Set<string>()
    for (const item of queue.focus) {
      const marker = `await-edge:${item.identifier}`
      if (item.plan?.group==='await' && item.plan.blockers.length) signals.push(marker)
      else if (item.plan?.group==='advance' && previous.has(marker)) released.add(item.identifier)
    }
    const tracked = new Set(inbox.officeRecords.list(uid).map(row => row.identifier))
    const changes = queue.focus.filter(item => {
      if (tracked.has(item.identifier)) return false
      if (released.has(item.identifier)) return true
      const key = signalFor(item)
      return key && !previous.has(key)
    })
    if (prior.checkedAt && changes.length) {
      const lines = changes.map(t => `${t.identifier} · ${t.title}：${released.has(t.identifier) ? '前置已满足，仍按原授权推进。' : t.reason === 'soon' ? '一天内到期，' : t.reason === 'overdue' ? '已到期，' : ''}${t.next}`)
      this.post(`watch-${hash(prior.checkedAt + JSON.stringify(signals))}`, `事务巡查 · ${changes.length} 项变化`,
        lines.join('\n'), false, now, {
          // Deadlines and review requests are separate, actionable events.
          topic: changes.every(t => released.has(t.identifier) && !signalFor(t))
            ? 'watch:' + JSON.stringify([...lines].sort()) : undefined,
        })
    }
    if (!this.stopped) inbox.recordOfficeCheck(uid, now, signals)
  }

  private async collect(clock: Clock, jobs: CronJobWithMeta[]) {
    const { uid, inbox } = this.ports
    if (!inbox.getPrimarySession(uid)) return
    for (const id of this.seen.keys()) if (!jobs.some(j => j.id === id)) this.seen.delete(id)
    for (const job of jobs) {
      const stamp = job.lastRunFinishedAt
      if (!stamp || this.seen.get(job.id) === stamp) continue
      const runs = await clock.listJobRuns(job.id, 20)
      if (!runs) continue
      for (const run of [...runs].reverse()) {
        if (this.stopped) return
        if (run.status === 'silent' || run.code === 'OFFICE_BUDGET_EXHAUSTED' || run.jobId !== job.id || run.finishedAt < (job.createdAt ?? 0)) continue
        const key = `report-${hash(`${job.id}:${run.id}`)}`
        if (inbox.hasCallbackForJob(uid, key)) continue
        let text = run.error || run.summary || run.code || '未取得可核验的输出，请查看执行记录'
        if (run.status === 'succeeded' && run.outputFile && /^[\w.-]+$/.test(run.outputFile) && run.outputFile.startsWith(`${job.id}-`)) {
          try { text = (await (this.ports.output ?? readArchivedCronOutput)(run.outputFile)).trim() || text }
          catch (error) { this.ports.warn(error) }
        }
        this.post(key, job.label || '托管复查', text, run.status === 'failed', run.finishedAt, {
          topic: run.status === 'succeeded' && run.trigger === 'scheduled' && !run.error
            ? 'report:' + JSON.stringify([job.id, text]) : undefined,
        })
      }
      this.seen.set(job.id, stamp)
    }
  }

  private async refresh(background = false): Promise<AssistantOfficeReport> {
    const { inbox, uid } = this.ports
    const now = (this.ports.now ?? Date.now)()
    const queue = this.queue(now)
    this.observe(queue, now)
    const state = inbox.officeState(uid)
    const clock = this.ports.clock()
    let jobs: CronJobWithMeta[] = []
    let available = false
    if (clock) {
      try {
        jobs = await this.jobs(clock)
        await this.collect(clock, jobs)
        available = this.ports.healthy?.() ?? true
      } catch (error) { this.ports.warn(error) }
    }
    const duties = jobs.map(job => {
      const item = duty(job)
      if (!item.model && this.ports.routineModel) item.model = this.ports.routineModel
      if (limitedDuty(job.id)) item.allowance = inbox.control.status(uid,job,now)
      return item
    })
    if (background && available && clock) for (const item of duties) {
      if (item.enabled && item.allowance && item.allowance.state !== 'active') {
        if (await clock.updateJob(item.id, { enabled: false })) {
          item.enabled = false
          this.post(`scope-${hash(item.id)}`, '职责已停止', item.allowance.state === 'expired'
            ? '授权期满；未自动续期。' : '授权状态或内容变化；请核实后再开启。', false, now)
        }
      }
    }
    const learning = available && state.watching && inbox.getPrimarySession(uid)
      ? inbox.getLearningSummary(uid, now) : null
    const idea = learning?.enabled && duties.length < 6
      ? inbox.officeRecords.idea(uid, now, duties.map(d => d.goal), learning.resetAt) : undefined
    if (idea && !inbox.hasCallbackForJob(uid, `idea-${idea.id}`) && inbox.officeRecords.canSuggest(uid, now)) {
      this.post(`idea-${idea.id}`, '有一项重复工作可以交给我',
        `近 14 天同一目标已完成 ${idea.count} 次。在「全天候托管」可以预览或忽略建议，未开启任何新任务。`, false, now)
    }
    const follows = inbox.officeRecords.inspect(uid, queue.board === 'unavailable' ? null : (this.ports.db ?? personalBoard)(),
      queue, now, state.watching && !!inbox.getPrimarySession(uid),
      (key, title, output, topic) => this.post(`follow-${hash(key)}`, title, output, false, now, { topic }))
    if (this.stopped) throw new AssistantError(503,'OFFICE_STOPPED')
    const proofs = inbox.receipts.snapshot(uid,now)
    const stale = queue.focus.filter(t => t.plan?.stale)
    const overdue = queue.focus.filter(t => t.reason === 'overdue').length
    const waiting = queue.focus.filter(t => t.plan?.group === 'await').length
    if (background && state.watching && queue.board !== 'unavailable' && !this.stopped) {
      const issues = [...proofs.receipts.filter(r => r.issue).map(r => r.key),
        ...stale.filter(t => !signalFor(t) && !follows.some(f => f.identifier === t.identifier)).map(t => `${t.identifier}:${t.status}`)].sort()
      const initial = !inbox.control.scan(uid).lastSweep
      inbox.control.commit(uid,now,issues.length ? hash(JSON.stringify(issues)) : '',key => {
        if (initial && !proofs.unresolved) return
        const summary = [proofs.unresolved ? `${proofs.unresolved} 项回执待核对，未重发` : '',
          stale.length ? `${stale.length} 项进展待核实` : '',
          ...stale.slice(0,3).map(t => `${t.identifier} · ${t.plan?.signal}`)]
        this.post(`review-${hash(key)}`,'托管复查',summary.filter(Boolean).join('\n'),false,now)
      })
      this.ports.heartbeat?.(true)
    }
    if (background && !this.stopped && this.ports.checkQuotaAnomaly && inbox.getPrimarySession(uid)) {
      try {
        const anomaly = await this.ports.checkQuotaAnomaly()
        if (anomaly && !this.stopped) this.notifyQuotaAnomaly(anomaly, now)
      } catch (error) {
        this.ports.warn(error)
      }
    }
    const { lastSweep, gapMs, recoveredAt } = inbox.control.scan(uid)
    return {
      continuity: { lastSweep, gapMs, recoveredAt, stale: stale.length, waiting, overdue, ...proofs,
        routineModel: this.ports.routineModel ?? '' },
      ok: true, ...queue, follows, idea, watching: state.watching, checkedAt: state.checkedAt,
      nextCheckAt: state.watching && state.checkedAt ? state.checkedAt + INTERVAL : null,
      scheduler: available ? 'available' : 'unavailable', duties,
    }
  }
}
