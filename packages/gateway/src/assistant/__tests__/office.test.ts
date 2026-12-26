import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { CronJobWithMeta } from '../../cronCrud.js'
import { withDutyEvidence } from '../../cronDutyContext.js'
import { cronMatches, deriveCronIndexPayload } from '../../cronExpr.js'
import type { CronRunRecord } from '../../cronTypes.js'
import { openTaskboardDb } from '../../taskboard/db/index.js'
import { updateSettings } from '../../taskboard/db/settings.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { AssistantOffice } from '../office.js'
import { isAssistantUserScheduleJob } from '../schedules.js'

function setup(t: TestContext) {
  const db = openTaskboardDb(':memory:')
  const inbox = new AssistantCallbackInbox(':memory:')
  const uid = '3'
  inbox.setPrimarySession({ userId: uid, agentId: 'main', sessionId: 'web-assistant-office', title: '助理' })
  const jobs: CronJobWithMeta[] = []
  const runs: CronRunRecord[] = []
  const wakes: string[] = []
  const errors: unknown[] = []
  const counters = { now: Date.UTC(2026, 11, 14, 15, 59), reconciled: 0, healthy: true }
  const create = () => new AssistantOffice({
    routineModel: 'antigravity-gemini-4-neon', uid, inbox, db: () => db, now: () => counters.now, wake: id => wakes.push(id),
    warn: error => errors.push(error), output: async () => '核验完成'.repeat(200),
    reconcile: () => { counters.reconciled++ }, healthy: () => counters.healthy,
    clock: () => ({
      async listJobsWithMeta() { return jobs },
      async listJobRuns(id) { return runs.filter(r => r.jobId === id) },
      async addJob(job) { jobs.push(job) },
      async updateJob(id, patch) {
        const job = jobs.find(j => j.id === id)
        if (!job) return false
        Object.assign(job, patch)
        return true
      },
      async removeJob(id) {
        const i = jobs.findIndex(j => j.id === id)
        return i < 0 ? false : Boolean(jobs.splice(i, 1).length)
      },
    }),
  })
  const office = create()
  db.prepare("INSERT INTO tb_project(id,key,name,created_at,updated_at) VALUES('project','AA','演示',1,1)").run()
  const add = (id: string, status: string, reason?: string, due?: number) => {
    db.prepare(`INSERT INTO tb_ticket(id,identifier,project_id,title,status,priority,blocked_reason,due_date,
      type,reporter,source,created_at,updated_at) VALUES (?,?,'project',?,?,'P1',?,?,'task','me','user',1,1)`)
      .run(id, id, id, status, reason ?? null, due ?? null)
  }
  t.after(() => { office.stop(); inbox.close(); db.close(); assert.deepEqual(errors, []) })
  return { db, inbox, jobs, runs, wakes, create, office, add, uid, counters }
}

const { installAssistantBoardPort } = await import('../../taskboard/hostBindings.js')
installAssistantBoardPort()

test('follow persists across restart, proves terminal state, coalesces alerts and respects suspension', async t => {
  const { office, add, uid, db, inbox, wakes, create, counters } = setup(t)
  add('AA-1', 'ready')
  await assert.rejects(office.handle(uid, { action: 'follow', identifier: 'missing' }), /FOLLOW_UNAVAILABLE/)
  const first = await office.handle(uid, { action: 'follow', identifier: 'AA-1' })
  assert.equal(first.follows?.[0].status, 'active')
  db.exec("UPDATE tb_ticket SET status='waiting_human'")
  await office.tick()
  assert.equal(wakes.length, 1, 'review and follow do not double-notify')
  await office.handle(uid, { action: 'watch', enabled: false })
  db.exec("UPDATE tb_ticket SET status='done', closed_at=3")
  await office.tick()
  assert.equal(wakes.length, 1)
  db.prepare("INSERT INTO tb_ticket_activity(id,ticket_id,actor,actor_id,action,to_value,created_at) VALUES('audit','AA-1','agent','test','close_audit',?,3)")
    .run(JSON.stringify({ evidence: '验收记录 #42' }))
  await office.handle(uid, { action: 'watch', enabled: true })
  assert.equal(wakes.length, 2)
  assert.match(String(inbox.callbackForJob(uid, wakes[1])?.payload.output), /验收记录 #42/)
  office.stop()
  const restarted = create()
  t.after(() => restarted.stop())
  counters.now += 300000
  await restarted.tick()
  assert.equal(wakes.length, 2)
  db.exec("UPDATE tb_ticket SET closed_at=4")
  assert.equal((await restarted.handle(uid)).follows?.[0].evidence, undefined, 'prior closure cannot prove a new closure')
  db.exec('UPDATE tb_project SET archived_at=4')
  assert.equal((await restarted.handle(uid)).follows?.[0].status, 'unknown')
  await restarted.tick()
  assert.equal(wakes.length, 4)
  assert.deepEqual((await restarted.handle(uid, { action: 'unfollow', identifier: 'AA-1' })).follows, [])
  assert.equal(db.prepare('SELECT status FROM tb_ticket').pluck().get(), 'done')
})

test('ideas use three distinct, recent same-owner successes; no implicit approval, cooldown and opt-out persist', async t => {
  const { office, inbox, uid, jobs, wakes, counters } = setup(t)
  const { DecisionRouter } = await import('../decisionRouter.js')
  const goal = '核对项目进度并汇报'
  const decision = await new DecisionRouter({ enabled: false }).route({ goal })
  function add(id: string, userId = uid, risk = false) {
    inbox.upsertOperation({ operationId: id, requestHash: id, jobId: id, agentId: 'main', userId,
      request: { goal }, routeDecision: { ...decision, riskAlert: risk }, status: 'completed' })
    counters.now = Date.now() + 1
  }
  add('one'); add('two'); add('foreign', '4'); add('risk', uid, true)
  assert.equal((await office.handle(uid)).idea, undefined)
  add('three')
  const idea = (await office.handle(uid)).idea!
  assert.equal(idea.count, 3)
  assert.equal(idea.goal, goal)
  assert.equal((await office.handle(uid, { action: 'later', id: idea.id })).idea, undefined)
  counters.now += 8 * 86_400_000
  assert.equal((await office.handle(uid)).idea?.id, idea.id)
  assert.equal((await office.handle(uid, { action: 'dismissIdea', id: idea.id })).idea, undefined)
  assert.deepEqual([jobs.length, wakes.length], [0, 1])
  assert.equal(inbox.callbackForJob(uid, wakes[0])?.notifyPolicy, 'quiet_pill')
})

test('follow progress is one live snapshot per subscription; review and completion remain independent', async t => {
  const { office, uid, db, add, inbox, counters } = setup(t)
  add('AA-8', 'ready')
  await office.handle(uid, { action: 'follow', identifier: 'AA-8' })
  for (const status of ['running', 'ready', 'running', 'waiting_human', 'done']) {
    counters.now += 1000
    db.prepare("UPDATE tb_ticket SET status=?,updated_at=? WHERE id='AA-8'").run(status, counters.now)
    await office.tick()
  }
  const feed = inbox.listUnreadCompleted(uid)
  assert.equal(feed.length, 3)
  assert.match(String(feed[0]?.payload.output), /已关单/)
  assert.match(String(feed[1]?.payload.output), /验收/)
  assert.match(String(feed[2]?.payload.output), /跟进执行回执/)
  assert.equal(inbox.history(uid, Number.MAX_SAFE_INTEGER).length, 5)
})

test('deadline crossings trigger a digest change even with no ticket edit; archived data is never unchanged', async t => {
  const { projectDigest } = await import('../changeDuty.js')
  const { office, add, uid, db, counters } = setup(t)
  await assert.rejects(office.handle(uid, { action: 'create', mode: 'changes', goal: '核实', hours: 6 }), /INVALID_DUTY/)
  await assert.rejects(office.handle(uid, { action: 'createSmart', mode: 'changes', goal: '核实', hours: 6 }), /PROJECT_UNAVAILABLE/)
  const now = counters.now
  add('DUE', 'ready', undefined, now + 86_400_001)
  const sample = (at: number) => projectDigest(db, 'project', at)
  assert.equal(sample(now), sample(now - 1))
  assert.notEqual(sample(now), sample(now + 1))
  assert.notEqual(sample(now + 1), sample(now + 86_400_001))
  db.exec('UPDATE tb_project SET archived_at=1')
  assert.equal(sample(now), null)
})

test('offline inspections batch changes once, preserve held/blocked work and honor board and assistant stops across restart', async t => {
  const { db, inbox, uid, add, office, create, wakes, counters } = setup(t)
  add('A', 'ready')
  add('B', 'blocked', '等待依赖')
  add('C', 'blocked', '用户明确暂停', 1)
  add('D', 'waiting_human')
  add('E', 'backlog')
  add('F', 'ready', undefined, counters.now + 86_401_000)
  db.exec("INSERT INTO tb_ticket_relation VALUES('r','A','B','blocks',1)")
  const first = await office.handle(uid)
  assert.equal(first.board, 'available')
  assert.deepEqual(first.counts, { ready: 2, running: 0, blocked: 2, waiting_human: 1, held: 1 })
  assert.equal(first.focus[0].identifier, 'D')
  assert.equal(wakes.length, 0)
  db.exec("UPDATE tb_ticket SET status='done' WHERE id='A'")
  counters.now += 120_000
  await Promise.all([office.tick(), office.tick()])
  assert.equal(counters.reconciled, 1)
  assert.equal(wakes.length, 1)
  const report = inbox.callbackForJob(uid, wakes[0])!
  assert.equal(report.notifyPolicy, 'quiet_pill')
  assert.match(String(report.payload.output), /前置已完成/)
  assert.match(String(report.payload.output), /一天内到期/)
  assert.doesNotMatch(String(report.payload.output), /C ·|D ·/)
  assert.equal(db.prepare("SELECT count(*) n FROM tb_ticket WHERE status='blocked'").pluck().get(), 2)
  office.stop()
  const restarted = create()
  t.after(() => restarted.stop())
  await restarted.tick()
  assert.equal(wakes.length, 1)
  await restarted.handle(uid, { action: 'watch', enabled: false })
  add('G', 'waiting_human')
  updateSettings(db, { patrolPaused: true })
  await restarted.tick()
  const paused = await restarted.handle(uid)
  assert.equal(paused.nextCheckAt, null)
  assert.equal(paused.board, 'paused')
  assert.equal(wakes.length, 1)
  await restarted.handle(uid, { action: 'watch', enabled: true })
  assert.equal(wakes.length, 1, 'resume starts with a fresh baseline')
})

test('explicit duties use the real wake-index contract; no double create, no cross-owner control, receipts survive restart', async t => {
  const { inbox, uid, office, create, jobs, runs, wakes, counters } = setup(t)
  const request = { action: 'create', goal: '跟进交付', hours: 6, projectId: 'project' }
  await assert.rejects(office.handle('4', request), /OWNER_REQUIRED/)
  await assert.rejects(office.handle(uid, { ...request, hours: 1 }), /INVALID_DUTY/)
  await assert.rejects(office.handle(uid, { ...request, projectId: 'wrong' }), /PROJECT_UNAVAILABLE/)
  const created = await Promise.allSettled([office.handle(uid, request), office.handle(uid, request)])
  assert.deepEqual(created.map(r => r.status), ['fulfilled', 'rejected'])
  assert.equal(jobs.length, 1)
  const job = jobs[0]
  assert.equal(job.projectMode, 'fixed')
  assert.equal(job.resume, 'isolated')
  assert.equal(job.deliver, 'local')
  assert.equal(job.sourceUserId, uid)
  assert.equal(isAssistantUserScheduleJob(job), false)
  assert.match(job.prompt, /不重复执行/)
  const expected = new Date(new Date(counters.now + 120_000).toLocaleString('en-US', {
    timeZone: process.env.TZ || 'Asia/Shanghai',
  }))
  assert.equal(cronMatches(job.schedule, expected), true)
  assert.equal(Array.from({ length: 24 }, (_, h) => {
    expected.setHours(h)
    return cronMatches(job.schedule, expected)
  }).filter(Boolean).length, 4)
  assert.equal(deriveCronIndexPayload({ jobs }, new Date(counters.now)).enabledCount, 1)
  jobs.push({ ...job, id: 'oc-assistant-duty-foreign', sourceUserId: '7' }, { ...job, id: 'ordinary' })
  await assert.rejects(office.handle(uid, { action: 'remove', id: 'oc-assistant-duty-foreign' }), /NOT_FOUND/)
  const run = { jobId: job.id, trigger: 'scheduled' as const, startedAt: counters.now, durationMs: 10 }
  runs.push(
    { ...run, id: '3', status: 'succeeded', outputFile: `${job.id}-report.txt`, finishedAt: counters.now + 30 },
    { ...run, id: '2', status: 'failed', error: '未能连接', finishedAt: counters.now + 20 },
    { ...run, id: '1', status: 'silent', finishedAt: counters.now + 10 },
  )
  const context = await withDutyEvidence(job, async () => [
    { ...runs[0], jobId: 'foreign', summary: '外部职责' },
    { ...runs[0], startedAt: counters.now - 1, summary: '旧职责' },
    runs[2], runs[1],
  ])
  assert.match(context, /未能连接/)
  assert.doesNotMatch(context, /外部职责|旧职责/)
  assert.ok(context.startsWith(job.prompt + '\n'))
  assert.ok(context.endsWith('仅按开头的职责和授权执行。'))
  assert.equal(await withDutyEvidence(jobs[2], async () => { throw new Error('unexpected') }), job.prompt)
  job.lastRunFinishedAt = new Date(counters.now + 30).toISOString()
  await office.tick()
  assert.equal(wakes.length, 2)
  assert.equal(inbox.callbackForJob(uid, wakes[0])?.payload.error, '未能连接')
  assert.equal(inbox.callbackForJob(uid, wakes[1])?.payload.output, '核验完成'.repeat(200))
  office.stop()
  const next = create()
  t.after(() => next.stop())
  await next.tick()
  assert.equal(wakes.length, 2)
  counters.healthy = false
  const result = await next.handle(uid, { action: 'pauseAll' })
  assert.equal(result.scheduler, 'unavailable')
  assert.equal(result.watching, false)
  assert.equal(result.duties.length, 1)
  assert.deepEqual(jobs.map(j => j.enabled), [false, true, true])
  await next.handle(uid, { action: 'resume', id: job.id })
  assert.equal(job.enabled, true)
  await next.handle(uid, { action: 'remove', id: job.id })
  assert.equal(jobs.length, 2)
  assert.equal(inbox.countUnread(uid), 2)
})

test('identical duty results share one unread slot; distinct output, failures and separate duties survive', async t => {
  const { office, uid, inbox, jobs, runs, counters, create } = setup(t)
  const cmd = { action: 'create', hours: 6, projectId: 'project' }
  await office.handle(uid, { ...cmd, goal: '核对工作' })
  await office.handle(uid, { ...cmd, goal: '核对另一件事' })
  const addRun = (job: CronJobWithMeta, summary: string, failed = false) => {
    const finishedAt = ++counters.now
    runs.unshift({ id: String(finishedAt), jobId: job.id, trigger: 'scheduled', startedAt: finishedAt - 1,
      status: failed ? 'failed' : 'succeeded', summary, durationMs: 1, finishedAt })
    job.lastRunFinishedAt = new Date(finishedAt).toISOString()
  }
  addRun(jobs[0], '正常')
  addRun(jobs[0], '正常')
  addRun(jobs[0], '有新交付')
  addRun(jobs[0], '连接失败', true)
  addRun(jobs[0], '连接失败', true)
  addRun(jobs[1], '正常')
  await office.tick()
  assert.equal(inbox.countUnread(uid), 5)
  assert.equal(inbox.history(uid, Number.MAX_SAFE_INTEGER).length, 6)
  office.stop()
  const restarted = create()
  t.after(() => restarted.stop())
  await restarted.tick()
  assert.equal(inbox.countUnread(uid), 5)
  assert.equal(inbox.listUnreadCompleted(uid).filter(r => r.payload.error).length, 2)
})

test('unread automation suggestions back off for a week, not once per new goal per day', t => {
  const { inbox, uid, counters } = setup(t)
  const now = counters.now, day = 86_400_000
  inbox.enqueueCallback({ userId: uid, jobId: 'idea-first', originSessionKey: 'p', terminalVersion: 1,
    notifyPolicy: 'quiet_pill', payload: { office: true }, createdAt: now })
  assert.equal(inbox.officeRecords.canSuggest(uid, now + 2 * day), false)
  assert.equal(inbox.officeRecords.canSuggest('4', now + 2 * day), true)
  assert.equal(inbox.officeRecords.canSuggest(uid, now + 7 * day), true)
  inbox.markRead(uid, 'idea-first')
  assert.equal(inbox.officeRecords.canSuggest(uid, now + day / 2), false)
  assert.equal(inbox.officeRecords.canSuggest(uid, now + 2 * day), true)
})

test('background health cannot be forged by loading UI; missed window, ranking and revocation survive restart', async t => {
  const { db, add, office, uid, counters, create, inbox } = setup(t)
  const { rankReady } = await import('../workPlan.js')
  add('AA-1','ready')
  add('AA-2','blocked','网络超时')
  add('AA-3','blocked','已暂停')
  add('AA-4','ready',undefined,counters.now+1000)
  db.exec("INSERT INTO tb_ticket_relation VALUES('edge','AA-1','AA-2','blocks',1)")
  const first = await office.handle(uid)
  assert.equal(first.continuity?.lastSweep,null)
  const plan = (id: string) => first.focus.find(f=>f.identifier===id)!.plan!
  assert.equal(plan('AA-1').unlocks,1)
  assert.deepEqual(plan('AA-2').blockers,['AA-1'])
  assert.equal(plan('AA-2').group,'await')
  assert.equal(plan('AA-3').nextReview,null)
  const weights = rankReady(db,first.focus.map(f => ({identifier:f.identifier,createdAt:1,dueDate:f.dueAt})),counters.now)
  assert.ok(weights.get('AA-4')! > weights.get('AA-1')! && weights.get('AA-1')! > weights.get('AA-2')!)
  await office.tick()
  const last = counters.now
  assert.equal(inbox.control.wakeAt(uid),last+600000)
  counters.now += 901000
  office.stop()
  const restarted = create()
  t.after(() => restarted.stop())
  assert.equal((await restarted.handle(uid)).continuity?.lastSweep,last)
  await restarted.tick()
  const recovered = (await restarted.handle(uid)).continuity!
  assert.equal(recovered.gapMs,901000)
  assert.equal(recovered.recoveredAt,counters.now)
  await restarted.handle(uid,{action:'watch',enabled:true})
  assert.equal(inbox.control.scan(uid).lastSweep,counters.now)
  await restarted.handle(uid,{action:'watch',enabled:false})
  await restarted.tick()
  assert.equal(inbox.control.wakeAt(uid),null)
})

test('grants are job/owner/content-bound, atomic across delivery IDs and roll off without automatic renewal',async t => {
  const {uid,inbox,jobs,counters,office} = setup(t)
  const command = {action:'createLimited',hours:6,days:7,daily:2,goal:'检查交付',mode:'normal'}
  await assert.rejects(office.handle(uid,{...command,daily:5}),/INVALID_ALLOWANCE/)
  await assert.rejects(office.handle(uid,{...command,days:90}),/INVALID_ALLOWANCE/)
  await office.handle(uid,command)
  const job=jobs[0]
  const {control}=inbox
  const now=counters.now
  assert.equal(control.reserve('4',job,'a',now),false)
  for (const patch of [{prompt:'new'}, {agent:'other'}, {model:'other'}, {schedule:'* * * * *'}, {boardProjectId:'x'}]) {
    assert.equal(control.reserve(uid,{...job,...patch},'wrong',now),false)
  }
  assert.equal(control.reserve(uid,job,'a',now),true)
  assert.equal(control.reserve(uid,job,'a',now),false)
  await office.handle(uid,{action:'pause',id:job.id})
  assert.equal(control.reserve(uid,{...job,enabled:true},'b',now),false)
  await office.handle(uid,{action:'resume',id:job.id})
  assert.equal(control.reserve(uid,job,'b',now),true)
  assert.equal(control.reserve(uid,job,'c',now+86399999),false)
  assert.equal(control.reserve(uid,job,'c',now+86400000),true)
  counters.now+=7*86400000
  await office.tick()
  assert.equal(job.enabled,false)
  assert.equal(control.status(uid,job,counters.now).state,'expired')
  await assert.rejects(office.handle(uid,{action:'resume',id:job.id}),/GRANT_EXPIRED/)
})

test('edge release is a single quiet signal for an already enabled stage; it does not dispatch or unpause',async t=>{
  const {db,add,office,wakes,inbox,uid,counters}=setup(t)
  add('UP-1','running')
  add('UP-2','ready')
  db.exec("INSERT INTO tb_pipeline(id,project_id,name,created_at,updated_at) VALUES('pi','project','p',1,1);"+
    "INSERT INTO tb_pipeline_stage(id,pipeline_id,ordinal,name,kind,patrol_enabled,max_runs_per_day,timeout_sec,"+
    "circuit_breaker_threshold,on_success,on_failure,created_at,updated_at) VALUES('st','pi',1,'s','agent',1,1,60,2,'next','stop',1,1);"+
    "UPDATE tb_ticket SET stage_id='st', pipeline_id='pi' WHERE id='UP-2';"+
    "INSERT INTO tb_ticket_relation VALUES('prior','UP-1','UP-2','blocks',1)")
  await office.tick()
  assert.equal(wakes.length,0)
  db.exec("UPDATE tb_ticket SET status='done' WHERE id='UP-1'")
  counters.now+=60000
  await office.tick()
  await office.tick()
  assert.equal(wakes.length,1)
  const signal=inbox.callbackForJob(uid,wakes[0]!)
  assert.equal(signal?.notifyPolicy,'quiet_pill')
  assert.match(String(signal?.payload.output),/前置已满足/)
  assert.equal(inbox.listActiveOperations(uid).length,0)
  assert.deepEqual(db.prepare("SELECT status FROM tb_ticket WHERE id='UP-2'").get(),{status:'ready'})
})

test('quota alerts: immediate on a real spike, coalesce unread across windows and restarts', async t => {
  const { db, inbox, uid, counters } = setup(t)
  const wakes: string[] = []
  const immediateAlerts: Array<{ id: string; title: string; text: string; originSessionKey: string }> = []
  let anomaly: {
    severity: 'warning'
    reason: 'hourly_spike' | 'daily_spike'
    windowLabel: string
    credits: number
    baselineCredits: number | null
    ratio: number | null
    topModel?: string
    detectedAt: number
    fingerprint: string
  } | null = null

  const createOffice = () => new AssistantOffice({
    uid,
    inbox,
    db: () => db,
    now: () => counters.now,
    wake: (id) => wakes.push(id),
    warn: (err) => assert.fail(String(err)),
    clock: () => ({
      async listJobsWithMeta() { return [] },
      async listJobRuns() { return [] },
      async addJob() {},
      async updateJob() { return false },
      async removeJob() { return false },
    }),
    checkQuotaAnomaly: async () => anomaly,
    onImmediateAlert: (id, title, text, originSessionKey) => {
      immediateAlerts.push({ id, title, text, originSessionKey })
    },
  })
  const office = createOffice()
  t.after(() => office.stop())

  // Normal usage: zero alerts, zero inbox notifications
  await office.tick()
  assert.equal(wakes.length, 0)
  assert.equal(immediateAlerts.length, 0)

  // Abnormal usage: posts single non-blocking immediate alert and triggers onImmediateAlert
  anomaly = {
    severity: 'warning',
    reason: 'hourly_spike',
    windowLabel: '过去 1 小时',
    credits: 3200,
    baselineCredits: 250,
    ratio: 12.8,
    topModel: 'gpt-6.3-astra',
    detectedAt: counters.now,
    fingerprint: '1h:2026-12-17T15:3200',
  }
  counters.now += 60_000
  await office.tick()
  assert.equal(wakes.length, 1)
  assert.equal(immediateAlerts.length, 1)
  assert.equal(immediateAlerts[0]!.title, '额度异常消耗提醒')
  assert.match(immediateAlerts[0]!.text, /3200/)
  const cb = inbox.callbackForJob(uid, wakes[0]!)
  assert.equal(cb?.notifyPolicy, 'immediate')
  assert.equal(cb?.payload.goal, '额度异常消耗提醒')
  assert.equal(inbox.listPendingConfirmations(uid).length, 0)

  // Same fingerprint on next tick: deduped (no spam)
  counters.now += 60_000
  await office.tick()
  assert.equal(wakes.length, 1)
  assert.equal(immediateAlerts.length, 1)

  // Crossing the detector's bucket boundary is not a new incident, even after delivery.
  const hour = 3_600_000
  assert.equal(inbox.markDelivered(cb!.id), 1)
  office.stop()
  const restarted = createOffice()
  t.after(() => restarted.stop())
  anomaly = { ...anomaly, credits: 3280, fingerprint: 'hourly_spike:2' }
  counters.now += 6 * hour
  await restarted.tick()
  assert.equal(wakes.length, 1)
  assert.equal(immediateAlerts.length, 1)
  counters.now += 24 * hour
  anomaly = { ...anomaly, fingerprint: 'hourly_spike:6' }
  await restarted.tick()
  assert.equal(inbox.countUnread(uid), 1, 'delivery does not mean read')
  assert.equal(immediateAlerts.length, 1)
  assert.equal(inbox.markRead(uid, wakes[0]!), 1)
  inbox.enqueueCallback({
    userId: 'other', originSessionKey: 'another', terminalVersion: 1, jobId: wakes[0]!,
    notifyPolicy: 'immediate', payload: { office: true }, createdAt: counters.now,
  })
  await restarted.tick()
  assert.equal(wakes.length, 2)
  assert.equal(immediateAlerts.length, 2)

  // Reading does not cancel the rolling 24h limit.
  const second = inbox.callbackForJob(uid, wakes[1]!)!
  inbox.markDelivered(second.id)
  inbox.markRead(uid, second.jobId)
  counters.now += 6 * hour
  anomaly = { ...anomaly, fingerprint: 'hourly_spike:7' }
  await restarted.tick()
  assert.equal(immediateAlerts.length, 2)
  counters.now += 18 * hour
  anomaly = { ...anomaly, fingerprint: 'hourly_spike:10' }
  await restarted.tick()
  assert.equal(immediateAlerts.length, 3)

  // An independent day-long surge is still actionable; ignoring it cannot mute it forever.
  anomaly = { ...anomaly, reason: 'daily_spike', credits: 32_000, windowLabel: '近 24 小时', fingerprint: 'daily_spike:4' }
  await restarted.tick()
  assert.equal(immediateAlerts.length, 4)
  const daily = inbox.callbackForJob(uid, wakes[3]!)!
  inbox.markDelivered(daily.id)
  counters.now += 7 * 24 * hour
  anomaly = { ...anomaly, fingerprint: 'daily_spike:11' }
  await restarted.tick()
  assert.equal(immediateAlerts.length, 5)
  // Unlike a delivered (but unread) alert, an outstanding replay still owns delivery.
  counters.now += 8 * 24 * hour
  anomaly = { ...anomaly, fingerprint: 'daily_spike:19' }
  await restarted.tick()
  assert.equal(immediateAlerts.length, 5)
  assert.equal(inbox.listPendingConfirmations(uid).length, 0)
})

