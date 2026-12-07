/**
 * 定时任务「立即试跑（POST /api/cron/:id/run）」与执行历史（GET /api/cron/:id/runs）回归测试。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/cronRunNow.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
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

const { CronScheduler } = await import('../cron.js')
const { handleCronRun, handleCronRuns } = await import('../cronTaskWebhook.js')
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
