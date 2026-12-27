/**
 * 定时任务「立即试跑（POST /api/cron/:id/run）」与执行历史（GET /api/cron/:id/runs）回归测试。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/cronRunNow.test.ts
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ORIGINAL_OPENCLAUDE_HOME = process.env.OPENCLAUDE_HOME
const ORIGINAL_SEED_DEFAULT_CRON = process.env.OC_SEED_DEFAULT_CRON
const TEST_HOME = mkdtempSync(join(tmpdir(), 'oc-cron-run-now-'))
process.env.OPENCLAUDE_HOME = TEST_HOME
process.env.OC_SEED_DEFAULT_CRON = '0'

import { describe, it, beforeEach, after } from 'node:test'
import * as assert from 'node:assert/strict'
import type { CronTaskWebhookHost } from '../cronTaskWebhook.js'
import type { SessionRegistryPort } from '../contracts/sessionRegistryPort.js'
import type { CodexProviderConfigOverride } from '../engine/routeOverrides.js'

const { installAssistantBoardPort } = await import('../taskboard/hostBindings.js')
installAssistantBoardPort()
const { CronScheduler } = await import('../cron.js')
const { handleCronApi, handleCronItem, handleCronRun, handleCronRuns } = await import('../cronTaskWebhook.js')
const { paths } = await import('@openclaude/storage')
const { setHostStaticProviderKeys } = await import('../hostStaticProviders.js')

function writeTestAgentsConfig() {
  mkdirSync(paths.home, { recursive: true })
  writeFileSync(
    paths.agentsYaml,
    'agents:\n  - id: main\n    name: 主助手\n    model: glm-5.2\nroutes: []\ndefault: main\n',
    'utf8',
  )
}

function makeFakeSessions(impl: {
  submitText?: string
  submitError?: Error
}) {
  const destroyed: string[] = []
  return {
    destroyed,
    getOrCreate: async ({ sessionKey }: { sessionKey: string }) => ({
      sessionKey,
      id: sessionKey,
    }),
    submit: async (
      _session: unknown,
      _prompt: string,
      onEvent: (e: { kind: string; block?: { kind: string; text: string } }) => void,
    ) => {
      if (impl.submitError) throw impl.submitError
      if (impl.submitText) {
        onEvent({ kind: 'block', block: { kind: 'text', text: impl.submitText } })
      }
    },
    destroySession: async (sessionKey: string) => {
      destroyed.push(sessionKey)
    },
    interrupt: async () => {},
  }
}

function makeHost(cron: InstanceType<typeof CronScheduler>) {
  const responses: Array<{ status: number; body: any }> = []
  const host = {
    cron,
    sendJson: (_res: unknown, status: number, body: unknown) => {
      responses.push({ status, body })
    },
    sendError: (_res: unknown, status: number, message: string) => {
      responses.push({ status, body: { error: message } })
    },
  } as unknown as CronTaskWebhookHost
  return { host, responses }
}

describe('CronScheduler.runJobNow & HTTP /api/cron/:id/run(s)', () => {
  beforeEach(() => {
    writeTestAgentsConfig()
    setHostStaticProviderKeys({ opencodego: 'og-key' })
  })

  after(() => {
    setHostStaticProviderKeys(null)
    if (ORIGINAL_OPENCLAUDE_HOME === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
    else process.env.OPENCLAUDE_HOME = ORIGINAL_OPENCLAUDE_HOME
    if (ORIGINAL_SEED_DEFAULT_CRON === undefined) Reflect.deleteProperty(process.env, 'OC_SEED_DEFAULT_CRON')
    else process.env.OC_SEED_DEFAULT_CRON = ORIGINAL_SEED_DEFAULT_CRON
    rmSync(TEST_HOME, { recursive: true, force: true })
  })

  it('selfhost isolated Cron carries the catalog Codex route through submit into launch arguments and archives a silent round', async (t) => {
    const { _setModelCatalogClientForTests } = await import('../modelCatalogClient.js')
    const { applyEngineRoutes } = await import('../engine/routeOverrides.js')
    const { buildCodexProviderConfigArgs } = await import('../engine/codexShared.js')
    const { getCatalogEngineCapabilities } = await import('../engine/engineAdapter.js')
    for (const key of ['OC_MODEL_AUTHORITY', 'OC_SELFHOST_ENGINE_LOCAL_TURNS']) {
      const saved = process.env[key]
      process.env[key] = '1'
      t.after(() => {
        if (saved === undefined) delete process.env[key]
        else process.env[key] = saved
      })
    }
    // Catalog-only id: falling back to the baked model list must not work.
    const model = 'gpt-cron-catalog-only'
    const entry = { modelId: model, engine: 'codex', available: true, supportsVision: true }
    _setModelCatalogClientForTests({ getRoutingView: async () => ({
      models: [entry], canonicalize: (m: string) => m,
      isRoutable: (m: string) => m === model, resolve: (m: string) => m === model ? entry : undefined,
    }) } as any)
    t.after(() => _setModelCatalogClientForTests(null))
    const launches: string[][] = []
    const destroyed: string[] = []
    const runner = {
      capabilities: getCatalogEngineCapabilities(entry.engine),
      setCodexRoute(route: CodexProviderConfigOverride | null) {
        launches.push(buildCodexProviderConfigArgs({}, route))
      },
    }
    const sessions = {
      getOrCreate: async ({ sessionKey, executionAuthority }: { sessionKey: string; executionAuthority: { engine: string } }) => {
        assert.equal(executionAuthority.engine, entry.engine)
        return { sessionKey, model, runner }
      },
      submit: async (...[session, , emit, effort, actualModel, , , opts]: Parameters<SessionRegistryPort['submit']>) => {
        assert.equal(actualModel, model)
        assert.equal(effort, 'high')
        applyEngineRoutes(session.runner, opts)
        if (launches.at(-1)?.includes('model_provider="oc_chatgpt_official"')) {
          emit({ kind: 'block', block: { kind: 'text', text: '[SILENT]' } })
        }
      },
      destroySession: async (key: string) => { destroyed.push(key) },
    }
    const config = { defaults: { model: 'glm-5.2' }, gateway: { port: 19271 } }
    const scheduler = new CronScheduler(config as any, sessions as any, () => assert.fail('silent run delivered'))
    const id = 'cron-codex-relay'
    t.after(async () => { await scheduler.removeJob(id); scheduler.stop() })
    await scheduler.addJob({ id, schedule: '0 3 * * *', prompt: 'one round', agent: 'main', model, effort: 'high', enabled: true })
    const result = await scheduler.runJobNow(id)
    assert.ok(result.ok)
    assert.equal(result.run.status, 'silent', result.run.code ?? '')
    assert.equal(readFileSync(join(paths.cronOutputsDir, result.run.outputFile!), 'utf8'), '[SILENT]')
    assert.ok(launches[0].includes('model_providers.oc_chatgpt_official.base_url="http://127.0.0.1:19271/internal/v3/codex-relay/backend-api/codex"'))
    assert.ok(launches[0].includes('model_providers.oc_chatgpt_official.requires_openai_auth=true'))
    config.gateway.port = 0
    const rejected = await scheduler.runJobNow(id)
    assert.ok(rejected.ok)
    assert.equal(rejected.run.code, 'CRON_CODEX_ROUTE_UNAVAILABLE')
    assert.equal(launches.length, 1, 'must not start with the built-in provider')
    assert.equal(new Set(destroyed).size, 2, 'both isolated sessions released')
  })

  it('preflights inherited and explicit background routes before saving; rejected edits leave the stored plan intact', async () => {
    writeFileSync(paths.agentsYaml, 'agents:\n  - id: main\n    model: antigravity-gemini-4-neon\nroutes: []\ndefault: main\n')
    const scheduler = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any, {} as any, () => assert.fail('unexpected delivery'),
      async () => ({ kind: 'injected' }),
    )
    const { host, responses } = makeHost(scheduler)
    const base = { schedule: '0 8 * * 1', agent: 'main', prompt: 'weekly report', oneshot: false }
    const request = (data: Record<string, unknown>) => ({
      ...host,
      stampCronProject: async () => ({ projectMode: 'follow_session' as const, boardProjectId: null }),
      readBody: async () => JSON.stringify(data),
    }) as CronTaskWebhookHost
    try {
      const before = await scheduler.listJobs()
      await handleCronApi.call(request(base), { method: 'POST' } as any, {} as any)
      assert.equal(responses[0].status, 400)
      assert.match(responses[0].body.error, /CRON_ENGINE_ROUTE_REQUIRED/)
      await assert.rejects(scheduler.addJob({ ...base, id: 'missing', agent: 'missing' }), /CRON_AGENT_NOT_FOUND/)
      assert.deepEqual(await scheduler.listJobs(), before)
      const id = 'weekly-route'
      await scheduler.addJob({ ...base, id, model: 'glm-5.2', enabled: true })
      await handleCronItem.call(request({ model: '', schedule: '0 10 * * 1' }), { method: 'PUT' } as any, {} as any, id)
      assert.equal(responses[1].status, 400)
      assert.match(responses[1].body.error, /CRON_ENGINE_ROUTE_REQUIRED/)
      const saved = (await scheduler.listJobs()).find(j => j.id === id)!
      assert.equal(saved.model, 'glm-5.2')
      assert.equal(saved.schedule, base.schedule)
      await scheduler.updateJob(id, { enabled: false, model: '' })
      await assert.rejects(scheduler.updateJob(id, { enabled: true }), /CRON_ENGINE_ROUTE_REQUIRED/)
      assert.equal((await scheduler.listJobs()).find(j => j.id === id)!.enabled, false)
      assert.equal(await scheduler.updateJob(id, { enabled: true, model: 'glm-5.2' }), true)
      await assert.rejects(scheduler.updateJob(id, { model: 'antigravity-gemini-4-neon' }), /CRON_ENGINE_ROUTE_REQUIRED/)
      assert.equal(await scheduler.updateJob(id, {
        resume: 'origin-session', sourceSessionKey: 'agent:main:webchat:dm:origin', model: '',
      }), true)
      await assert.rejects(scheduler.updateJob(id, { resume: 'isolated' }), /CRON_ENGINE_ROUTE_REQUIRED/)
      assert.deepEqual(await scheduler.listJobRuns(id), [])
    } finally {
      await scheduler.removeJob('weekly-route')
      scheduler.stop()
    }
  })

  it('change-only projects: real persisted scheduler skips stable states, checks time edges and never hides source failures', async () => {
    const { AssistantOffice } = await import('../assistant/office.js')
    const { AssistantCallbackInbox } = await import('../assistant/callbackInbox.js')
    const { getTaskboardDb, closeTaskboardDb } = await import('../taskboard/db/index.js')
    const db = getTaskboardDb()
    const projectId = 'e46dfd5e-56fc-4808-abe6-9765786c54f0'
    db.prepare("INSERT INTO tb_project(id,key,name,created_at,updated_at) VALUES(?,'FX','监测',1,1)").run(projectId)
    const inbox = new AssistantCallbackInbox(':memory:')
    inbox.setPrimarySession({ userId: '3', agentId: 'main', sessionId: 'web-assistant-test', title: '助理' })
    const impl = { submitText: '待办有变更' }
    const sessions = makeFakeSessions(impl)
    const scheduler = new CronScheduler({ defaults: { model: 'glm-5.2' } } as any, sessions as any, async () => assert.fail('external delivery'))
    scheduler.setProjectPorts({ getBoardProject: async id => ({ id, archivedAt: null }), getSessionBoardProject: async () => null })
    const office = new AssistantOffice({ uid: '3', inbox, clock: () => scheduler, wake: () => {}, warn: e => assert.fail(String(e)) })
    const run = async (id: string) => {
      const result = await scheduler.runJobNow(id)
      assert.ok(result.ok)
      return result.run
    }
    try {
      const report = await office.handle('3', { action: 'createSmart', mode: 'changes', goal: '核对项目', hours: 6, projectId })
      const id = report.duties.find(d => d.mode === 'changes')!.id
      // Exercise the scheduled path, not just run-now. No model session or
      // occurrence should be created on a stable baseline.
      const minute = new Date().getMinutes()
      await scheduler.updateJob(id, { schedule: `${minute},${(minute + 1) % 60} * * * *` })
      await (scheduler as unknown as { tick(): Promise<void> }).tick()
      const scheduled = (await scheduler.listJobRuns(id))!
      assert.equal(scheduled[0]?.trigger, 'scheduled')
      assert.equal(scheduled[0]?.officeCheck?.skipped, true)
      assert.equal(sessions.destroyed.length, 0)
      db.prepare(`INSERT INTO tb_ticket(id,identifier,project_id,title,status,priority,type,reporter,source,created_at,updated_at)
          VALUES('t','FX-1',?,'测试','running','P1','task','me','user',1,1)`).run(projectId)
      const changed = await run(id)
      assert.equal(changed.status, 'succeeded', changed.error ?? '')
      assert.equal(changed.officeCheck?.skipped, false)
      assert.equal((await run(id)).officeCheck?.skipped, true)
      assert.equal(sessions.destroyed.length, 1)
      db.exec('UPDATE tb_project SET archived_at=1')
      assert.equal((await run(id)).code, 'OFFICE_SOURCE_UNAVAILABLE')
      db.exec("UPDATE tb_project SET archived_at=NULL; UPDATE tb_ticket SET status='blocked'")
      impl.submitText = ''
      assert.equal((await run(id)).status, 'failed')
      impl.submitText = 'HEARTBEAT_OK'
      assert.equal((await run(id)).officeCheck?.skipped, false, 'failed run cannot commit a new baseline')
      assert.equal((await run(id)).officeCheck?.skipped, true)
      const latest = (await office.handle('3')).duties.find(d => d.id === id)
      assert.deepEqual(latest?.checks, { total: 5, skipped: 3 })
      const fixed = await office.handle('3', { action: 'createSmart', mode: 'report', goal: '交付简报', hours: 24 })
      const fixedId = fixed.duties.find(d => d.mode === 'report')!.id
      assert.equal((await run(fixedId)).code, 'OFFICE_REPORT_MISSING')
      impl.submitText = '今日无变化'
      assert.equal((await run(fixedId)).status, 'succeeded')
      assert.equal((await run(fixedId)).status, 'succeeded')
      await office.handle('3', { action: 'remove', id })
      await office.handle('3', { action: 'remove', id: fixedId })
    } finally {
      office.stop()
      scheduler.stop()
      inbox.close()
      closeTaskboardDb()
    }
  })

  it('scoped office: persisted Neon allocation uses the managed route, no generic session, pause at admission stops submit', async () => {
    const { AssistantOffice } = await import('../assistant/office.js')
    const { AssistantCallbackInbox } = await import('../assistant/callbackInbox.js')
    const { ROUTINE_MODEL } = await import('../assistant/officeControl.js')
    const inbox = new AssistantCallbackInbox(':memory:')
    inbox.setPrimarySession({userId:'3',agentId:'main',sessionId:'web-assistant-test',title:'助理'})
    const sessions = makeFakeSessions({submitError:Error('unrouted turn')})
    const scheduler = new CronScheduler({defaults:{model:'glm-5.2'}} as any,sessions as any,async()=>assert.fail('external'))
    const office = new AssistantOffice({uid:'3',routineModel:ROUTINE_MODEL,inbox,clock:()=>scheduler,wake:()=>{},warn:e=>assert.fail(String(e))})
    const command = {action:'createLimited',mode:'normal',goal:'核实主干状态',hours:6,days:7,daily:1}
    let submits = 0
    let revoke = false
    let activeId = ''
    scheduler.setAssistantOffice({
      uid:'3', control:inbox.control, watching:()=>true, react:()=>{},
      async run(input) {
        assert.equal(input.model,ROUTINE_MODEL)
        assert.equal(input.channel,'cron')
        assert.equal(input.targetAgentId,'main')
        assert.match(input.goal,/核实主干状态/)
        assert.ok(input.sessionKey?.includes(activeId))
        if (revoke) await office.handle('3',{action:'pause',id:activeId})
        assert.equal(input.beforeSubmit?.('another-model'),false)
        if (!input.beforeSubmit?.(input.model)) return {kind:'rejected',httpStatus:409,message:'denied'}
        submits++
        assert.equal(input.beforeSubmit?.(input.model),false)
        return {kind:'completed',runId:'fake',ok:true,output:'确认通过',timedOut:false,
          tokensIn:200,tokensOut:25,cacheRead:123,actualModel:input.model}
      },
    })
    const run=async()=>{
      const r=await scheduler.runJobNow(activeId)
      assert.ok(r.ok)
      return r.run
    }
    try {
      const created=await office.handle('3',command)
      activeId=created.duties.find(d=>d.goal===command.goal)!.id
      assert.equal(created.duties.find(d=>d.id===activeId)?.allowance?.state,'active')
      const r=await run()
      assert.equal(r.status,'succeeded',r.error ?? '')
      assert.ok(r.outputFile)
      const current=(await office.handle('3')).duties.find(d=>d.id===activeId)!
      assert.equal(current.allowance?.used,1)
      assert.equal(current.usage?.cacheRead,123)
      assert.equal(current.usage?.cacheWrite,undefined)
      assert.equal((await run()).code,'OFFICE_BUDGET_EXHAUSTED')
      await office.handle('3',{action:'remove',id:activeId})
      activeId=(await office.handle('3',command)).duties.find(d=>d.goal===command.goal)!.id
      revoke=true
      assert.equal((await run()).code,'OFFICE_NOT_SUBMITTED')
      await office.handle('3',{action:'resume',id:activeId})
      await scheduler.updateJob(activeId,{prompt:'篡改职责'})
      assert.equal((await run()).code,'OFFICE_SCOPE_DENIED')
      assert.equal(submits,1)
      await office.handle('3',{action:'remove',id:activeId})
    } finally { office.stop(); scheduler.stop(); inbox.close() }
  })

  it('office → persisted cron → simulated model → local archive → quiet receipt survives restart; generic routes cannot mutate duties', async () => {
    const { AssistantOffice } = await import('../assistant/office.js')
    const { AssistantCallbackInbox } = await import('../assistant/callbackInbox.js')
    const inbox = new AssistantCallbackInbox(join(TEST_HOME, 'office.db'))
    inbox.setPrimarySession({ userId: '3', agentId: 'main', sessionId: 'web-assistant-test', title: '个人助理' })
    const output = '真实归档末尾可读'.repeat(100)
    const impl = { submitText: output }
    const sessions = makeFakeSessions(impl)
    const prompts: string[] = []
    const submit = sessions.submit
    sessions.submit = async (...args) => { prompts.push(args[1]); return submit(...args) }
    let outbound = 0
    const scheduler = new CronScheduler({ defaults: { model: 'glm-5.2' } } as any, sessions as any, async () => { outbound++ })
    const wakes: string[] = []
    const build = () => new AssistantOffice({ uid: '3', inbox, db: () => null, clock: () => scheduler,
      wake: id => wakes.push(id), warn: error => assert.fail(String(error)) })
    let office = build()
    try {
      const report = await office.handle('3', { action: 'create', goal: '核对交付', hours: 24 })
      const id = report.duties[0].id
      const { host, responses } = makeHost(scheduler)
      await handleCronApi.call(host, { method: 'GET', headers: {} } as any, {} as any)
      assert.ok(!responses[0].body.jobs.some((job: { id: string }) => job.id === id))
      await handleCronItem.call(host, { method: 'PUT' } as any, {} as any, id)
      await handleCronItem.call(host, { method: 'DELETE' } as any, {} as any, id)
      await handleCronRun.call(host, { method: 'POST' } as any, {} as any, id)
      assert.deepEqual(responses.slice(1).map(r => r.status), [404, 404, 404])
      assert.equal(prompts.length, 0)
      assert.equal((await scheduler.runJobNow(id)).ok, true)
      office.stop()
      office = build()
      await office.tick()
      assert.equal(wakes.length, 1)
      const receipt = inbox.callbackForJob('3', wakes[0])
      assert.equal(receipt?.payload.output, output)
      assert.equal(receipt?.notifyPolicy, 'quiet_pill')
      impl.submitText = 'HEARTBEAT_OK'
      assert.equal((await scheduler.runJobNow(id)).ok, true)
      assert.match(prompts[1], /上次非静默回报/)
      assert.match(prompts[1], /真实归档末尾可读/)
      assert.ok(prompts[1].startsWith(`${prompts[0]}\n`), 'evidence must not invalidate the duty prefix')
      await office.tick()
      assert.equal(wakes.length, 1)
      assert.equal(outbound, 0)
      await office.handle('3', { action: 'pauseAll' })
      assert.equal((await scheduler.listJobsWithMeta()).find(j => j.id === id)?.enabled, false)
    } finally {
      office.stop()
      inbox.close()
      scheduler.stop()
    }
  })

  it('POST /api/cron/:id/run 真实执行并落历史记录，且不改写原定 oneshot/enabled/lastRunAt', async () => {
    const delivered: Array<{ text: string; jobId: string }> = []
    const sessions = makeFakeSessions({ submitText: '今日早报：一切正常，共有 3 项待办。' })
    const scheduler = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      sessions as any,
      async (text, job) => {
        delivered.push({ text, jobId: job.id })
      },
    )

    await scheduler.addJob({
      id: 'remind-morning-brief',
      schedule: '0 9 * * *',
      agent: 'main',
      prompt: '整理今日早报',
      deliver: 'webchat',
      enabled: true,
      oneshot: true,
      label: '每日早报',
      createdAt: Date.now(),
    })

    const { host, responses } = makeHost(scheduler)
    await handleCronRun.call(
      host,
      { method: 'POST', url: '/api/cron/remind-morning-brief/run', headers: {} } as any,
      {} as any,
      'remind-morning-brief',
    )

    assert.equal(responses.length, 1)
    assert.equal(responses[0]!.status, 200)
    assert.equal(responses[0]!.body.ok, true)
    const run = responses[0]!.body.run
    assert.equal(run.jobId, 'remind-morning-brief')
    assert.equal(run.trigger, 'manual')
    assert.equal(run.status, 'succeeded')
    assert.equal(run.delivered, true)
    assert.match(run.summary, /今日早报/)
    assert.ok(run.durationMs >= 0)
    assert.equal(delivered.length, 1)

    // 原定 oneshot 任务仍保持启用且未污染 scheduled lastRunAt
    const jobsAfter = await scheduler.listJobsWithMeta()
    const after = jobsAfter.find((j) => j.id === 'remind-morning-brief')!
    assert.equal(after.enabled, true)
    assert.equal(after.lastRunAt, undefined)
    assert.equal(after.lastRunStatus, 'succeeded')
    assert.equal(after.lastRunTrigger, 'manual')

    // GET /api/cron/:id/runs 返回历史列表
    await handleCronRuns.call(
      host,
      { method: 'GET', url: '/api/cron/remind-morning-brief/runs?limit=5', headers: {} } as any,
      {} as any,
      'remind-morning-brief',
    )
    assert.equal(responses[1]!.status, 200)
    assert.equal(responses[1]!.body.runs.length, 1)
    assert.equal(responses[1]!.body.runs[0].id, run.id)
  })

  it('执行失败时落盘 failed 记录并带可读错误信息；不存在的任务返回 404', async () => {
    const sessions = makeFakeSessions({ submitError: new Error('upstream timeout 504') })
    const scheduler = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      sessions as any,
      async () => {},
    )

    await scheduler.addJob({
      id: 'remind-fail-case',
      schedule: '0 10 * * *',
      agent: 'main',
      prompt: '检查服务状态',
      deliver: 'local',
      enabled: true,
      oneshot: false,
      label: '健康检查',
      createdAt: Date.now(),
    })

    const { host, responses } = makeHost(scheduler)
    await handleCronRun.call(
      host,
      { method: 'POST', url: '/api/cron/remind-fail-case/run', headers: {} } as any,
      {} as any,
      'remind-fail-case',
    )
    assert.equal(responses[0]!.status, 200)
    assert.equal(responses[0]!.body.run.status, 'failed')
    assert.match(responses[0]!.body.run.error, /upstream timeout 504/)

    await handleCronRun.call(
      host,
      { method: 'POST', url: '/api/cron/not-exist/run', headers: {} } as any,
      {} as any,
      'not-exist',
    )
    assert.equal(responses[1]!.status, 404)

    await handleCronRuns.call(
      host,
      { method: 'GET', url: '/api/cron/not-exist/runs', headers: {} } as any,
      {} as any,
      'not-exist',
    )
    assert.equal(responses[2]!.status, 404)
  })
})
