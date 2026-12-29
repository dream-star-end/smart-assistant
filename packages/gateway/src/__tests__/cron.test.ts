// Set OPENCLAUDE_HOME to an isolated temp dir BEFORE importing cron.ts —
// `paths.cronYaml` snapshots HOME at module load time, so this must run first.
import { mkdirSync, mkdtempSync, rmSync, existsSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ORIGINAL_OPENCLAUDE_HOME = process.env.OPENCLAUDE_HOME
const ORIGINAL_SEED_DEFAULT_CRON = process.env.OC_SEED_DEFAULT_CRON

const TEST_HOME = mkdtempSync(join(tmpdir(), 'oc-cron-test-'))
process.env.OPENCLAUDE_HOME = TEST_HOME

import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import * as assert from 'node:assert/strict'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

const {
  ensureCronFile,
  isUntouchedDefaultCronJob,
  isUserInitiatedCronJob,
  validateCronSchedule,
  resolveDueMinute,
  resolveCronOccurrence,
  getCatchupMinutes,
  getMaxJobs,
  getMaxPerHour,
  countMinuteHitsPerHour,
  frequencyQuotaError,
  deriveCronIndexPayload,
  catalogRejectOutcome,
  planCronRetry,
  deliveryFailureOutcome,
  cronDeliveryId,
  deriveDefaultCronLabel,
  deliverCronViaAdapter,
  classifyCronOccurrenceRecovery,
  cronExecutionTapeIsReplaySafe,
  classifySilentCronOutput,
  HEARTBEAT_OK_SILENT_MAX_CHARS,
  CRON_MAX_ATTEMPTS,
  CronScheduler,
} = await import('../cron.js')

const NOOP_CRON_DURABILITY = {
  consumeOccurrence: async () => {},
  stageDelivery: async () => {},
}
const { paths } = await import('@openclaude/storage')
const { setHostStaticProviderKeys } = await import('../hostStaticProviders.js')

describe('ensureCronFile — OC_SEED_DEFAULT_CRON gate', () => {
  before(() => {
    // sanity: paths.cronYaml must point under our temp HOME
    assert.ok(
      paths.cronYaml.startsWith(TEST_HOME),
      `paths.cronYaml=${paths.cronYaml} did not honor OPENCLAUDE_HOME=${TEST_HOME}`,
    )
  })

  beforeEach(() => {
    // Each case manages its own env value; reset to clean state up-front.
    delete process.env.OC_SEED_DEFAULT_CRON
    if (existsSync(paths.cronYaml)) unlinkSync(paths.cronYaml)
  })

  after(() => {
    if (ORIGINAL_SEED_DEFAULT_CRON === undefined) delete process.env.OC_SEED_DEFAULT_CRON
    else process.env.OC_SEED_DEFAULT_CRON = ORIGINAL_SEED_DEFAULT_CRON
    if (ORIGINAL_OPENCLAUDE_HOME === undefined) delete process.env.OPENCLAUDE_HOME
    else process.env.OPENCLAUDE_HOME = ORIGINAL_OPENCLAUDE_HOME
    rmSync(TEST_HOME, { recursive: true, force: true })
  })

  it('seeds DEFAULT_JOBS when env is unset (personal-version default)', async () => {
    const file = await ensureCronFile()
    assert.equal(file.jobs.length, 4, 'expected 4 default jobs (personal version)')
    const ids = file.jobs.map((j) => j.id).sort()
    assert.deepEqual(ids, ['daily-reflection', 'heartbeat', 'skill-check', 'weekly-curation'])
    for (const job of file.jobs) {
      assert.doesNotMatch(job.prompt ?? '', /skill_save|skill_delete/)
    }
    // Verify on-disk too — the gate path actually writes.
    const onDisk = parseYaml(readFileSync(paths.cronYaml, 'utf-8')) as { jobs: unknown[] }
    assert.equal(onDisk.jobs.length, 4)
  })

  it('writes empty jobs when env=0 (commercial container)', async () => {
    process.env.OC_SEED_DEFAULT_CRON = '0'
    const file = await ensureCronFile()
    assert.equal(file.jobs.length, 0, 'expected zero jobs (commercial container)')
    const onDisk = parseYaml(readFileSync(paths.cronYaml, 'utf-8')) as { jobs: unknown[] }
    assert.equal(onDisk.jobs.length, 0)
  })

  it('seeds DEFAULT_JOBS when env is any other value (only "0" is the gate)', async () => {
    process.env.OC_SEED_DEFAULT_CRON = '1'
    const file = await ensureCronFile()
    assert.equal(file.jobs.length, 4)
  })

  it('does not overwrite an existing cron.yaml (gate only fires on bootstrap)', async () => {
    // First call seeds with env=0 → empty
    process.env.OC_SEED_DEFAULT_CRON = '0'
    await ensureCronFile()
    // Second call with env unset would seed defaults if file were missing,
    // but the file now exists → ensureCronFile must just read it back.
    delete process.env.OC_SEED_DEFAULT_CRON
    const file = await ensureCronFile()
    assert.equal(file.jobs.length, 0, 'existing cron.yaml must be preserved regardless of env')
  })

  it('commercial startup removes only exact untouched legacy seeds and preserves edits/user jobs', async () => {
    delete process.env.OC_SEED_DEFAULT_CRON
    const seeded = await ensureCronFile()
    const edited = { ...structuredClone(seeded.jobs[0]), schedule: '18 3 * * *' }
    const user = {
      id: 'remind-product-review', schedule: '0 9 * * 1', agent: 'main',
      prompt: 'Review the product metrics', enabled: true, deliver: 'webchat',
      createdAt: Date.now(),
    }
    writeFileSync(paths.cronYaml, stringifyYaml({ jobs: [...seeded.jobs, edited, user] }))

    process.env.OC_SEED_DEFAULT_CRON = '0'
    const file = await ensureCronFile()
    assert.deepEqual(file.jobs.map((j) => j.id), [edited.id, user.id])
    assert.equal(file.jobs[0].schedule, '18 3 * * *', 'a one-field user edit must never be scrubbed')
    const onDisk = parseYaml(readFileSync(paths.cronYaml, 'utf8')) as { jobs: Array<{ id: string }> }
    assert.deepEqual(onDisk.jobs.map((j) => j.id), [edited.id, user.id])
  })

  it('recognizes shipped 80697968/pre-806 seeds but preserves every field edit or addition', () => {
    const cliSeed = {
      id: 'daily-reflection', schedule: '17 3 * * *', agent: 'main', enabled: true, deliver: 'local' as const,
      prompt: `You are doing a DAILY REFLECTION pass. It is currently early morning.

1. Run \`oc-memory session-search "<query>"\` in the shell with query terms that cover yesterday's activity (e.g. the current date, common topics).
2. Review the last 5-10 turns you find.
3. Extract durable facts, user preferences, and patterns that should persist across sessions.
4. Run \`oc-memory memory --action add --target <memory|user> --content "..."\` to add new entries — "memory" (your observations) or "user" (what you know about the user). Be selective — only things that will actually help next time.
5. If you notice a pattern of tasks that could be reused, use \`skill_save\` to distill it into a reusable skill.
6. IMPORTANT: 重点检查今天是否有超过 3 次工具调用的复杂任务。如果有且没有对应 skill,立即用 skill_save 创建。
7. 如果 MEMORY.md 中有冗长条目,考虑用 \`oc-memory archival-add "..."\` 迁移到归档记忆,然后 \`oc-memory memory --action remove --target memory --needle "..."\` 从 Core 删除。
8. Write a SHORT summary of what you learned today (max 200 words).
9. If you learned nothing significant, reply with exactly "[SILENT]" and nothing else.`,
    }
    const mcpSeed = {
      id: 'daily-reflection', schedule: '17 3 * * *', agent: 'main', enabled: true, deliver: 'local' as const,
      prompt: `You are doing a DAILY REFLECTION pass. It is currently early morning.

1. Call \`session_search\` with query terms that cover yesterday's activity (e.g. the current date, common topics).
2. Review the last 5-10 turns you find.
3. Extract durable facts, user preferences, and patterns that should persist across sessions.
4. Use the \`memory\` tool to \`add\` new entries to either "memory" (your observations) or "user" (what you know about the user). Be selective — only things that will actually help next time.
5. If you notice a pattern of tasks that could be reused, use \`skill_save\` to distill it into a reusable skill.
6. IMPORTANT: 重点检查今天是否有超过 3 次工具调用的复杂任务。如果有且没有对应 skill,立即用 skill_save 创建。
7. 如果 MEMORY.md 中有冗长条目,考虑用 archival_add 迁移到归档记忆,然后从 Core 中 remove。
8. Write a SHORT summary of what you learned today (max 200 words).
9. If you learned nothing significant, reply with exactly "[SILENT]" and nothing else.`,
    }
    assert.equal(isUntouchedDefaultCronJob(cliSeed), true, '80697968 CLI seed must be scrubbed')
    assert.equal(isUntouchedDefaultCronJob(mcpSeed), true, 'pre-806 production seed must be scrubbed')

    const variants = [
      { ...cliSeed, id: 'daily-reflection-user' },
      { ...cliSeed, schedule: '18 3 * * *' },
      { ...cliSeed, agent: 'researcher' },
      { ...cliSeed, prompt: `${cliSeed.prompt}\nuser note` },
      { ...cliSeed, deliver: 'webchat' },
      { ...cliSeed, enabled: false },
      { ...cliSeed, heartbeat: true },
      { ...cliSeed, createdAt: 1 },
      { ...cliSeed, label: '我的复盘' },
      { ...cliSeed, oneshot: true },
      { ...cliSeed, deliverTarget: { channel: 'webchat', peerId: 'mine' } },
      { ...cliSeed, userExtension: 'preserve-me' },
    ]
    for (const variant of variants) {
      assert.equal(isUntouchedDefaultCronJob(variant as any), false)
    }
  })
})

describe('catalogRejectOutcome — retry contract', () => {
  it('only catalog unavailability is retryable; policy/model rejects consume the run', () => {
    assert.deepEqual(catalogRejectOutcome('MODEL_CATALOG_UNAVAILABLE'), {
      kind: 'retryable_failure', code: 'MODEL_CATALOG_UNAVAILABLE',
    })
    assert.deepEqual(catalogRejectOutcome('MODEL_NOT_AVAILABLE'), {
      kind: 'terminal_failure', code: 'MODEL_NOT_AVAILABLE',
    })
  })
})

describe('cron retry occurrence + delivery contract', () => {
  it('only a prepared occurrence is safe to execute again after restart', () => {
    assert.equal(classifyCronOccurrenceRecovery({ state: 'prepared' }), 'rerun')
    assert.equal(
      classifyCronOccurrenceRecovery({ state: 'executing', tapeEvents: 0 }),
      'unknown',
      'an empty tape cannot prove submit performed no side effects',
    )
    assert.equal(
      classifyCronOccurrenceRecovery({ state: 'completed', outputFile: 'done.md' }),
      'deliver_only',
    )
    const safeTape = [
      { kind: 'block', block: { kind: 'tool_use', blockId: 'read-1', toolName: 'Read' } },
      { kind: 'block', block: { kind: 'tool_result', toolUseBlockId: 'read-1', toolName: 'Read' } },
    ]
    assert.equal(cronExecutionTapeIsReplaySafe(safeTape), true)
    assert.equal(
      classifyCronOccurrenceRecovery({ state: 'executing', tapeEvents: 2 }, safeTape),
      'rerun',
    )
    assert.equal(cronExecutionTapeIsReplaySafe([]), false)
    assert.equal(cronExecutionTapeIsReplaySafe([
      { kind: 'block', block: { kind: 'tool_use', blockId: 'write-1', toolName: 'Write' } },
      { kind: 'block', block: { kind: 'tool_result', toolUseBlockId: 'write-1', toolName: 'Write' } },
    ]), false)
  })

  it('binds execution retries to the original due minute and treats consumed execution as stale', () => {
    const now = at(9, 30)
    const retry = {
      dueMinuteKey: mk(at(9, 0)), schedule: '*/5 * * * *', failures: 2,
      nextAttemptAt: now.getTime() - 1, code: 'DELIVERY_TRANSIENT', phase: 'execution' as const,
    }
    assert.equal(
      resolveCronOccurrence(
        { id: 'r', schedule: '*/5 * * * *' }, {}, retry,
        now.getTime(), now, 15,
      ),
      mk(at(9, 0)),
      'the 09:30 occurrence must not replace the still-pending 09:00 delivery',
    )
    assert.equal(
      resolveCronOccurrence(
        { id: 'r', schedule: '*/5 * * * *' }, { r: mk(at(9, 0)) }, retry,
        now.getTime(), now, 15,
      ),
      null,
      'a retry left after last-run persistence is stale and cannot replay',
    )
  })

  it('drains a delivery outbox even though model/tool execution was already consumed', () => {
    const now = at(9, 30)
    const dueMinuteKey = mk(at(9, 0))
    const outbox = {
      dueMinuteKey, schedule: '*/5 * * * *', failures: 0,
      nextAttemptAt: now.getTime() - 1, code: 'DELIVERY_PENDING',
      phase: 'delivery' as const, outputFile: 'reminder.md',
    }
    assert.equal(resolveCronOccurrence(
      { id: 'r', schedule: '*/5 * * * *' }, { r: dueMinuteKey }, outbox,
      now.getTime(), now, 15,
    ), dueMinuteKey)
  })

  it('uses bounded delays and turns the fourth failed attempt into explicit exhaustion', () => {
    const args = { dueMinuteKey: 100, schedule: '0 9 * * *', nowEpoch: 1_000, code: 'EXECUTION_ERROR' }
    const first = planCronRetry(undefined, args)
    assert.equal(first.kind, 'retry')
    if (first.kind !== 'retry') return
    assert.equal(first.entry.failures, 1)
    const second = planCronRetry(first.entry, { ...args, nowEpoch: 61_000 })
    assert.equal(second.kind, 'retry')
    if (second.kind !== 'retry') return
    const third = planCronRetry(second.entry, { ...args, nowEpoch: 181_000 })
    assert.equal(third.kind, 'retry')
    if (third.kind !== 'retry') return
    const exhausted = planCronRetry(third.entry, { ...args, nowEpoch: 481_000 })
    assert.deepEqual(exhausted, { kind: 'exhausted', attempts: CRON_MAX_ATTEMPTS })
    const newer = planCronRetry(third.entry, { ...args, dueMinuteKey: 101 })
    assert.equal(newer.kind, 'retry')
    if (newer.kind === 'retry') assert.equal(newer.entry.failures, 1, 'new occurrence never inherits old failures')
  })

  it('keeps delivery retryable without re-running the Agent after the execution limit', () => {
    const previous = {
      dueMinuteKey: 100, schedule: '0 9 * * *', failures: 20,
      nextAttemptAt: 0, code: 'DELIVERY_TRANSIENT', phase: 'delivery' as const,
      outputFile: 'result.md', deliveryId: cronDeliveryId('r', 100),
    }
    const planned = planCronRetry(previous, {
      dueMinuteKey: 100, schedule: previous.schedule, nowEpoch: 1_000,
      code: 'DELIVERY_TRANSIENT', phase: 'delivery', outputFile: previous.outputFile,
      deliveryId: previous.deliveryId,
    })
    assert.equal(planned.kind, 'retry')
    if (planned.kind === 'retry') assert.equal(planned.entry.failures, 21)
  })

  it('treats unknown delivery exceptions as transient; only explicit stable tags are permanent', () => {
    assert.deepEqual(deliveryFailureOutcome(new Error('socket detail must stay private')), {
      kind: 'retryable_failure', code: 'DELIVERY_TRANSIENT',
    })
    assert.deepEqual(deliveryFailureOutcome({ code: 'TARGET_REJECTED', retryable: false }), {
      kind: 'terminal_failure', code: 'TARGET_REJECTED',
    })
  })

  it('production adapter boundary awaits and propagates sink rejection', async () => {
    let completed = false
    await assert.rejects(
      () => deliverCronViaAdapter({
        send: async () => {
          await Promise.resolve()
          throw new Error('adapter rejected')
        },
      }, { text: 'archived output' }),
      /adapter rejected/,
    )
    assert.equal(completed, false)
  })
})

describe('isUserInitiatedCronJob — proactive wechat eligibility', () => {
  it('user reminders (remind-) and tool-created (ccb-) are user-initiated', () => {
    assert.equal(isUserInitiatedCronJob({ id: 'remind-mqfc31wr-swii' }), true)
    assert.equal(isUserInitiatedCronJob({ id: 'ccb-abc123-def4' }), true)
    assert.equal(isUserInitiatedCronJob({ id: 'some-future-user-entry' }), true)
  })
  it('system reflection/skill/heartbeat jobs are excluded', () => {
    assert.equal(isUserInitiatedCronJob({ id: 'heartbeat', heartbeat: true }), false)
    assert.equal(isUserInitiatedCronJob({ id: 'daily-reflection' }), false)
    assert.equal(isUserInitiatedCronJob({ id: 'weekly-curation' }), false)
    assert.equal(isUserInitiatedCronJob({ id: 'skill-check' }), false)
  })
})

describe('validateCronSchedule — 数值范围/形态校验(matcher 对齐)', () => {
  const cases: Array<[string, boolean]> = [
    // 合法:matcher 真正能命中的形态
    ['0 9 * * *', true],
    ['*/5 0-23/2 1,15 * 0', true],
    ['59 23 31 12 6', true],
    ['30 8 * * 1-5', true],
    // 非法:越界(纯字符正则拦不住的静默失效写法)
    ['60 9 * * *', false], // minute 60
    ['0 25 * * *', false], // hour 25
    ['0 9 32 * *', false], // dom 32
    ['0 9 * 13 *', false], // month 13
    ['0 9 * * 7', false], // dow 7(matcher getDay() 0-6,7 永不命中)
    ['0-60 * * * *', false], // range 端点越界
    ['10-5 * * * *', false], // 倒置区间
    // 非法:形态(matcher 恒 false 或误匹配)
    ['1, 9 * * *', false], // 空 part(Number('')===0 会误匹配 0)
    ['*/0 * * * *', false], // 步长 0 永不命中
    ['5/2 * * * *', false], // 数字底 step,matcher 不支持
    ['0 9 * *', false], // 4 字段
    ['a b c d e', false],
  ]
  for (const [expr, ok] of cases) {
    it(`${JSON.stringify(expr)} → ${ok ? 'valid' : 'invalid'}`, () => {
      const err = validateCronSchedule(expr)
      if (ok) assert.equal(err, null, `expected valid, got: ${err}`)
      else assert.notEqual(err, null, 'expected an error message')
    })
  }

  it('错误信息指明字段与非法值', () => {
    assert.match(validateCronSchedule('60 25 * * *') ?? '', /minute field "60" out of range 0-59/)
    assert.match(validateCronSchedule('0 9 * * 7') ?? '', /use 0 for Sunday/)
  })
})

// ── Bounded catch-up + quotas (cron-master-wake batch) ──────────────────────

/** 构造一个「本地挂钟视图」Date(server 本地 TZ);resolveDueMinute 只看它的日历字段。 */
function at(h: number, m: number): Date {
  return new Date(2026, 6, 7, h, m, 0, 0) // 2026-07-07(月份索引 6 = July)
}
/** 真实 epoch → minuteKey(与 resolveDueMinute 内部同口径)。 */
function mk(d: Date): number {
  return Math.floor(d.getTime() / 60_000)
}

describe('resolveDueMinute — 有界 catch-up', () => {
  it('当前分钟命中优先(不进 catch-up)', () => {
    // 每分钟任务:当前分钟即命中,返回当前 minuteKey 而非任何过去分钟。
    const now = at(9, 3)
    const r = resolveDueMinute({ id: 'j', schedule: '* * * * *' }, {}, now.getTime(), now, 15)
    assert.equal(r, mk(at(9, 3)))
  })

  it('错过的调度分钟在窗口内 → 补跑最近一次', () => {
    // 9:00 的 daily 任务,现在 9:03,窗口 15,未跑过 → 补 9:00。
    const now = at(9, 3)
    const r = resolveDueMinute({ id: 'j', schedule: '0 9 * * *' }, {}, now.getTime(), now, 15)
    assert.equal(r, mk(at(9, 0)))
  })

  it('已补跑过 → 不再补(跨重启幂等,只补一次)', () => {
    const now = at(9, 3)
    const r = resolveDueMinute(
      { id: 'j', schedule: '0 9 * * *' },
      { j: mk(at(9, 0)) }, // lastRun 已记 9:00
      now.getTime(),
      now,
      15,
    )
    assert.equal(r, null)
  })

  it('createdAt 晚于错过分钟 → 不补(虚假错过)', () => {
    const now = at(9, 3)
    // 任务 9:01 创建,晚于 9:00 触发点 → 不该补 9:00。
    const late = resolveDueMinute(
      { id: 'j', schedule: '0 9 * * *', createdAt: at(9, 1).getTime() },
      {},
      now.getTime(),
      now,
      15,
    )
    assert.equal(late, null)
    // 任务 8:58 创建,早于 9:00 → 正常补。
    const early = resolveDueMinute(
      { id: 'j', schedule: '0 9 * * *', createdAt: at(8, 58).getTime() },
      {},
      now.getTime(),
      now,
      15,
    )
    assert.equal(early, mk(at(9, 0)))
  })

  it('错过分钟在窗口之外 → 不补', () => {
    const now = at(9, 3)
    // 窗口只有 2 分钟,9:00 在 3 分钟前 → 扫不到。
    const r = resolveDueMinute({ id: 'j', schedule: '0 9 * * *' }, {}, now.getTime(), now, 2)
    assert.equal(r, null)
  })

  it('catchupMin=0 → 关闭 catch-up(仅当前分钟)', () => {
    const now = at(9, 3)
    const r = resolveDueMinute({ id: 'j', schedule: '0 9 * * *' }, {}, now.getTime(), now, 0)
    assert.equal(r, null)
  })

  it('多次错过只补最近一次(不回填更早的)', () => {
    // schedule 命中 9:00 与 9:02;现在 9:05。最近错过 = 9:02。
    const now = at(9, 5)
    const r = resolveDueMinute({ id: 'j', schedule: '0,2 9 * * *' }, {}, now.getTime(), now, 15)
    assert.equal(r, mk(at(9, 2)), '应补最近的 9:02 而非更早的 9:00')
    // 若 9:02 已补 → 不回退去补 9:00(collapse)。
    const r2 = resolveDueMinute(
      { id: 'j', schedule: '0,2 9 * * *' },
      { j: mk(at(9, 2)) },
      now.getTime(),
      now,
      15,
    )
    assert.equal(r2, null)
  })
})

describe('cron 频率/数量 env 解析器', () => {
  const KEYS = ['OC_CRON_CATCHUP_MIN', 'OC_CRON_MAX_JOBS', 'OC_CRON_MAX_PER_HOUR']
  const saved: Record<string, string | undefined> = {}
  before(() => {
    for (const k of KEYS) saved[k] = process.env[k]
  })
  after(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })
  it('默认值:catchup=15, maxJobs=50, maxPerHour=12', () => {
    for (const k of KEYS) delete process.env[k]
    assert.equal(getCatchupMinutes(), 15)
    assert.equal(getMaxJobs(), 50)
    assert.equal(getMaxPerHour(), 12)
  })
  it('catchup "0" 关闭;非法/负值回退默认', () => {
    assert.equal(getCatchupMinutes({ OC_CRON_CATCHUP_MIN: '0' } as any), 0)
    assert.equal(getCatchupMinutes({ OC_CRON_CATCHUP_MIN: '30' } as any), 30)
    assert.equal(getCatchupMinutes({ OC_CRON_CATCHUP_MIN: 'abc' } as any), 15)
    assert.equal(getCatchupMinutes({ OC_CRON_CATCHUP_MIN: '-5' } as any), 15)
  })
})

describe('countMinuteHitsPerHour + frequencyQuotaError', () => {
  it('每分钟任务 = 60 命中/小时 → 拒', () => {
    assert.equal(countMinuteHitsPerHour('* * * * *'), 60)
    assert.match(frequencyQuotaError('* * * * *') ?? '', /Invalid cron schedule/)
    assert.match(frequencyQuotaError('* * * * *') ?? '', /per hour/)
  })
  it('每 5 分钟 = 12 命中,恰在默认上限内 → 过', () => {
    assert.equal(countMinuteHitsPerHour('*/5 * * * *'), 12)
    assert.equal(frequencyQuotaError('*/5 * * * *'), null)
  })
  it('每 2 分钟 = 30 命中 → 拒', () => {
    assert.equal(countMinuteHitsPerHour('*/2 * * * *'), 30)
    assert.notEqual(frequencyQuotaError('*/2 * * * *'), null)
  })
  it('每天/每小时低频 → 过', () => {
    assert.equal(countMinuteHitsPerHour('0 9 * * *'), 1)
    assert.equal(countMinuteHitsPerHour('0,30 * * * *'), 2)
    assert.equal(frequencyQuotaError('0 9 * * *'), null)
  })
})

describe('CronScheduler.addJob — 配额闸', () => {
  const ORIGINAL_MAX_JOBS = process.env.OC_CRON_MAX_JOBS
  const ORIGINAL_MAX_PER_HOUR = process.env.OC_CRON_MAX_PER_HOUR

  beforeEach(() => {
    // 空 cron.yaml 起步(商业容器口径:不 seed 默认自省 job)。
    delete process.env.OC_CRON_MAX_JOBS
    delete process.env.OC_CRON_MAX_PER_HOUR
    process.env.OC_SEED_DEFAULT_CRON = '0'
    if (existsSync(paths.cronYaml)) unlinkSync(paths.cronYaml)
  })
  after(() => {
    if (ORIGINAL_MAX_JOBS === undefined) delete process.env.OC_CRON_MAX_JOBS
    else process.env.OC_CRON_MAX_JOBS = ORIGINAL_MAX_JOBS
    if (ORIGINAL_MAX_PER_HOUR === undefined) delete process.env.OC_CRON_MAX_PER_HOUR
    else process.env.OC_CRON_MAX_PER_HOUR = ORIGINAL_MAX_PER_HOUR
    delete process.env.OC_SEED_DEFAULT_CRON
    if (existsSync(paths.cronYaml)) unlinkSync(paths.cronYaml)
  })

  // 未写 agents.yaml 时 readAgentsConfig 提供内置 main；保存预检不创建会话。
  function makeScheduler(): InstanceType<typeof CronScheduler> {
    return new CronScheduler({} as any, {} as any, () => {})
  }

  it('第 51 个 job 被拒(默认 OC_CRON_MAX_JOBS=50)', async () => {
    const sched = makeScheduler()
    for (let i = 0; i < 50; i++) {
      await sched.addJob({ id: `r-${i}`, schedule: '0 9 * * *', agent: 'main', prompt: 'p', enabled: true })
    }
    await assert.rejects(
      () => sched.addJob({ id: 'r-50', schedule: '0 9 * * *', agent: 'main', prompt: 'p', enabled: true }),
      /limit reached/,
    )
    // 替换同 id 不算新增(size-neutral),仍应允许。
    await sched.addJob({ id: 'r-0', schedule: '0 10 * * *', agent: 'main', prompt: 'p2', enabled: true })
    const jobs = await sched.listJobs()
    assert.equal(jobs.length, 50)
  })

  it('每分钟 schedule 被拒', async () => {
    const sched = makeScheduler()
    await assert.rejects(
      () => sched.addJob({ id: 'x', schedule: '* * * * *', agent: 'main', prompt: 'p' }),
      /per hour/,
    )
    assert.equal((await sched.listJobs()).length, 0, '被拒的 job 不应落库')
  })

  it('*/5 schedule 通过', async () => {
    const sched = makeScheduler()
    await sched.addJob({ id: 'y', schedule: '*/5 * * * *', agent: 'main', prompt: 'p' })
    assert.ok((await sched.listJobs()).some((j) => j.id === 'y'))
  })
})

describe('deriveCronIndexPayload — 唤醒索引只计用户任务', () => {
  it('系统 seed(daily-reflection/heartbeat/skill-check/weekly-curation)不参与唤醒', () => {
    const seeds = [
      { id: 'daily-reflection', schedule: '17 3 * * *', prompt: 'x', enabled: true },
      { id: 'heartbeat', schedule: '13 */4 * * *', prompt: 'x', enabled: true, heartbeat: true },
      { id: 'skill-check', schedule: '47 */6 * * *', prompt: 'x', enabled: true },
      { id: 'weekly-curation', schedule: '31 4 * * 0', prompt: 'x', enabled: true },
    ] as any[]
    const now = new Date('2026-07-07T10:30:20.000Z')
    assert.deepEqual(deriveCronIndexPayload({ jobs: seeds } as any, now), {
      nextFireAt: null,
      enabledCount: 0,
    })
    const withUser = [...seeds, { id: 'remind-a-b', schedule: '* * * * *', prompt: 'x', enabled: true }]
    const r = deriveCronIndexPayload({ jobs: withUser } as any, now)
    assert.equal(r.enabledCount, 1)
    assert.equal(r.nextFireAt, '2026-07-07T10:31:00.000Z')
  })
})

describe('CronScheduler.runJob — 显式 model/effort 与严禁黑盒静默降级 (OCV5-825)', () => {
  type SubmitCall = { model: unknown; effort: unknown }
  const savedExempt = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  const savedAuthority = process.env.OC_MODEL_AUTHORITY

  beforeEach(() => {
    delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    delete process.env.OC_MODEL_AUTHORITY
    setHostStaticProviderKeys({ opencodego: 'og-key' })
  })
  afterEach(() => {
    setHostStaticProviderKeys(null)
    if (savedExempt === undefined) delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = savedExempt
    if (savedAuthority === undefined) delete process.env.OC_MODEL_AUTHORITY
    else process.env.OC_MODEL_AUTHORITY = savedAuthority
  })

  function makeSchedulerWithSpies(defaultModel: string): {
    sched: InstanceType<typeof CronScheduler>
    getOrCreateOpts: any[]
    submitCalls: SubmitCall[]
    delivered: string[]
  } {
    const getOrCreateOpts: any[] = []
    const submitCalls: SubmitCall[] = []
    const delivered: string[] = []
    const sessions = {
      getOrCreate: async (opts: any) => {
        getOrCreateOpts.push(opts)
        return { sessionKey: opts.sessionKey } as any
      },
      // submit 签名:(session, textOrBlocks, onEvent, effortLevel?, model?, ...)
      submit: async (_s: any, _t: any, _cb: any, effort?: any, model?: any) => {
        submitCalls.push({ model, effort })
      },
      destroySession: async () => {},
    }
    const config = { defaults: { model: defaultModel } } as any
    const sched = new CronScheduler(config, sessions as any, (text: string) => {
      delivered.push(text)
    })
    return { sched, getOrCreateOpts, submitCalls, delivered }
  }

  const heartbeatJob = { id: 'heartbeat', schedule: '13 */4 * * *', prompt: 'ping', enabled: true, heartbeat: true } as any
  const userJob = { id: 'remind-u1', schedule: '13 */4 * * *', prompt: 'ping', enabled: true, label: 'Codex日报' } as any

  it('未豁免且落 codex 默认 → 返回显式可读错误，绝不静默降级为 deepseek-v4-flash', async () => {
    const { sched, getOrCreateOpts, submitCalls, delivered } = makeSchedulerWithSpies('gpt-5.6-sol')
    const outcome = await (sched as any).runJob(userJob, { id: 'main' }, NOOP_CRON_DURABILITY)
    assert.deepEqual(outcome, { kind: 'terminal_failure', code: 'CRON_ENGINE_UNSUPPORTED' })
    assert.equal(getOrCreateOpts.length, 0, '严禁静默降级后偷偷启动 runner')
    assert.equal(submitCalls.length, 0, '严禁静默降级后偷偷提交 turn')
    assert.equal(delivered.length, 1, '用户发起的任务必须收到显式可读错误提示')
    assert.match(delivered[0]!, /gpt-5\.6-sol/)
    assert.match(delivered[0]!, /Codex日报/)
  })

  it('agent 显式 gpt-5.6-sol 且未豁免 → 同样显式报错，绝不偷换模型', async () => {
    const { sched, getOrCreateOpts, submitCalls } = makeSchedulerWithSpies('glm-5.2')
    const outcome = await (sched as any).runJob(heartbeatJob, { id: 'main', model: 'gpt-5.6-sol' }, NOOP_CRON_DURABILITY)
    assert.deepEqual(outcome, { kind: 'terminal_failure', code: 'CRON_ENGINE_UNSUPPORTED' })
    assert.equal(getOrCreateOpts.length, 0)
    assert.equal(submitCalls.length, 0)
  })

  it('selfhost 豁免门开启(OC_SELFHOST_ENGINE_LOCAL_TURNS=1)→ 原样运行显式 Codex 模型与 effort，零降级', async () => {
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    const { sched, getOrCreateOpts, submitCalls } = makeSchedulerWithSpies('glm-5.2')
    const explicitJob = { ...userJob, model: 'gpt-5.6-sol', effort: 'high' }
    const outcome = await (sched as any).runJob(explicitJob, { id: 'main' }, NOOP_CRON_DURABILITY)
    assert.deepEqual(outcome, { kind: 'terminal_failure', code: 'EMPTY_OUTPUT' })
    assert.equal(getOrCreateOpts.length, 1)
    assert.equal(getOrCreateOpts[0].model, 'gpt-5.6-sol')
    assert.equal(submitCalls.length, 1)
    assert.equal(submitCalls[0].model, 'gpt-5.6-sol')
    assert.equal(submitCalls[0].effort, 'high')
  })

  it('显式指定受支持的非 codex model + effort → 覆盖默认并透传到 getOrCreate 与 submit', async () => {
    const { sched, getOrCreateOpts, submitCalls } = makeSchedulerWithSpies('gpt-5.6-sol')
    const explicitJob = { ...userJob, model: 'deepseek-v4-flash', effort: 'medium' }
    const outcome = await (sched as any).runJob(explicitJob, { id: 'main', model: 'gpt-5.6-sol' }, NOOP_CRON_DURABILITY)
    assert.deepEqual(outcome, { kind: 'terminal_failure', code: 'EMPTY_OUTPUT' })
    assert.equal(getOrCreateOpts[0].model, 'deepseek-v4-flash')
    assert.equal(submitCalls[0].model, 'deepseek-v4-flash')
    assert.equal(submitCalls[0].effort, 'medium')
  })

  it('向后兼容旧 job JSON 无 model/effort：非 codex agent(glm-5.2)→ 不覆盖(getOrCreate 不带 model,submit model/effort=undefined)', async () => {
    const { sched, getOrCreateOpts, submitCalls } = makeSchedulerWithSpies('gpt-5.6-sol')
    await (sched as any).runJob(heartbeatJob, { id: 'x', model: 'glm-5.2' }, NOOP_CRON_DURABILITY)
    assert.equal('model' in getOrCreateOpts[0], false, '非 codex 且未显式指定 model 时不应注入 model override')
    assert.equal(submitCalls[0].model, undefined)
    assert.equal(submitCalls[0].effort, undefined)
  })

  it('B4: origin-session 与 model/effort 冲突 → addJob 拒收，已存冲突作业在触发前可见拒跑且不消费执行边界', async () => {
    const { sched, getOrCreateOpts, submitCalls, delivered } = makeSchedulerWithSpies('glm-5.2')
    let originFired = 0
    let consumed = 0
    ;(sched as any).onOriginSessionFire = async () => {
      originFired++
      return { kind: 'injected' }
    }
    const conflictJob = {
      id: 'remind-origin-conflict',
      schedule: '*/10 * * * *',
      agent: 'main',
      prompt: 'follow up',
      enabled: true,
      label: '原会话冲突测试',
      resume: 'origin-session',
      sourceSessionKey: 'agent:main:webchat:dm:sess-1',
      model: 'glm-5.3',
    } as any

    await assert.rejects(
      sched.addJob(conflictJob),
      /origin-session/,
      'addJob 必须拒绝 origin-session 同时携带 model/effort',
    )

    const outcome = await (sched as any).runJob(conflictJob, { id: 'main' }, {
      ...NOOP_CRON_DURABILITY,
      consumeOccurrence: async () => { consumed++ },
    })
    assert.deepEqual(outcome, { kind: 'terminal_failure', code: 'CRON_ORIGIN_MODEL_CONFLICT' })
    assert.equal(originFired, 0, '冲突作业绝不能触发 origin-session 注入')
    assert.equal(consumed, 0, '冲突作业必须在消费 occurrence 之前拒跑')
    assert.equal(getOrCreateOpts.length, 0)
    assert.equal(submitCalls.length, 0)
    assert.equal(delivered.length, 1)
    assert.match(delivered[0]!, /origin-session/)
  })
})

describe('CronScheduler.runJob — 引擎 API 错误熔断(402 站内信轰炸根治)', () => {
  // 线上事故:402 余额不足 × 高频 schedule → 同一段 "API Error: 402…" 被当正常产出
  // 反复送达,离线兜底 35 小时写了 424 条同文站内信。断言三件事:
  //   1. API 错误产出一律不送达(它是失败,不是结果);
  //   2. insufficient_credits 连续 3 次 → job.enabled=false 持久化 + 恰好一条暂停通知;
  //   3. 瞬时错误(429 等)只抑制送达,永不替用户关任务;正常产出清零计数。
  function makeSchedulerWithOutput(): {
    sched: InstanceType<typeof CronScheduler>
    setOutput: (text: string) => void
    delivered: string[]
  } {
    let output = ''
    const delivered: string[] = []
    const sessions = {
      getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }) as any,
      submit: async (_s: any, _t: any, cb: any) => {
        if (output) cb({ kind: 'block', block: { kind: 'text', text: output } })
      },
      destroySession: async () => {},
    }
    const config = { defaults: { model: 'glm-5.2' } } as any
    const sched = new CronScheduler(config, sessions as any, (text: string) => {
      delivered.push(text)
    })
    return { sched, setOutput: (t) => (output = t), delivered }
  }

  const ERR_402 = 'API Error: 402 {"error":{"code":"INSUFFICIENT_CREDITS","message":"insufficient credits: balance=0 required=69"}}'
  const ERR_429 = 'API Error: 429 {"error":{"code":"RATE_LIMITED"}}'
  // 非 codex agent,避开合成模型降级的 provider seam 依赖。
  const AGENT = { id: 'x', model: 'glm-5.2' } as any

  function seedJob(job: any): void {
    // YAML 是 JSON 超集,直接写 JSON 形态即可被 parseYaml 读回。
    writeFileSync(paths.cronYaml, JSON.stringify({ jobs: [job] }))
  }

  beforeEach(() => {
    process.env.OC_SEED_DEFAULT_CRON = '0'
    if (existsSync(paths.cronYaml)) unlinkSync(paths.cronYaml)
  })

  afterEach(() => {
    delete process.env.OC_SEED_DEFAULT_CRON
  })

  it('API 错误产出不送达;连续 3 次 402 → 持久化停用 + 恰好一条暂停通知', async () => {
    const job = { id: 'wd-1', schedule: '*/5 * * * *', agent: 'x', prompt: 'watch', deliver: 'webchat', label: 'Run the watchdog', enabled: true } as any
    seedJob(job)
    const { sched, setOutput, delivered } = makeSchedulerWithOutput()
    setOutput(ERR_402)

    await (sched as any).runJob(job, AGENT, NOOP_CRON_DURABILITY)
    await (sched as any).runJob(job, AGENT, NOOP_CRON_DURABILITY)
    assert.equal(delivered.length, 0, '裸 API 错误绝不能作为任务产出送达')
    assert.equal(job.enabled, true, '未到阈值不停用')

    await (sched as any).runJob(job, AGENT, NOOP_CRON_DURABILITY)
    assert.equal(job.enabled, false, '第 3 次连续 402 必须停用任务')
    assert.equal(delivered.length, 1, '暂停通知恰好一条')
    assert.ok(delivered[0].includes('已自动暂停'), `通知需说明暂停:${delivered[0]}`)
    assert.ok(delivered[0].includes('Run the watchdog'), '通知需带任务名')

    const onDisk = parseYaml(readFileSync(paths.cronYaml, 'utf8')) as any
    assert.equal(onDisk.jobs[0].enabled, false, '停用必须持久化到 cron.yaml')
  })

  it('正常产出清零连击:2 次 402 → 成功 → 2 次 402,不停用', async () => {
    const job = { id: 'wd-2', schedule: '*/5 * * * *', agent: 'x', prompt: 'watch', deliver: 'webchat', enabled: true } as any
    seedJob(job)
    const { sched, setOutput, delivered } = makeSchedulerWithOutput()

    setOutput(ERR_402)
    await (sched as any).runJob(job, AGENT, NOOP_CRON_DURABILITY)
    await (sched as any).runJob(job, AGENT, NOOP_CRON_DURABILITY)
    setOutput('今日一切正常。')
    await (sched as any).runJob(job, AGENT, NOOP_CRON_DURABILITY)
    assert.deepEqual(delivered, ['今日一切正常。'], '正常产出照常送达')
    setOutput(ERR_402)
    await (sched as any).runJob(job, AGENT, NOOP_CRON_DURABILITY)
    await (sched as any).runJob(job, AGENT, NOOP_CRON_DURABILITY)
    assert.equal(job.enabled, true, '成功已清零连击,两次新失败不该停用')
  })

  it('瞬时错误(429)只抑制送达,永不停用', async () => {
    const job = { id: 'wd-3', schedule: '*/5 * * * *', agent: 'x', prompt: 'watch', deliver: 'webchat', enabled: true } as any
    seedJob(job)
    const { sched, setOutput, delivered } = makeSchedulerWithOutput()
    setOutput(ERR_429)
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(await (sched as any).runJob(job, AGENT, NOOP_CRON_DURABILITY), {
        kind: 'terminal_failure', code: 'RATE_LIMITED',
      })
    }
    assert.equal(delivered.length, 0, '瞬时错误不送达')
    assert.equal(job.enabled, true, '瞬时错误永不替用户关任务')
  })
})

describe('CronScheduler execution retry boundary', () => {
  const job = {
    id: 'remind-side-effect-boundary', schedule: '0 9 * * *', agent: 'x',
    prompt: 'perform a side effect', deliver: 'webchat', enabled: true,
  } as any
  const agent = { id: 'x', model: 'glm-5.2' } as any

  it('retries a session-creation failure because submit never started', async () => {
    let submits = 0
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async () => { throw new Error('spawn unavailable') },
        submit: async () => { submits++ },
        destroySession: async () => {},
      } as any,
      async () => {},
    )
    assert.deepEqual(await (sched as any).runJob(job, agent, NOOP_CRON_DURABILITY), {
      kind: 'retryable_failure', code: 'SESSION_CREATE_FAILED',
    })
    assert.equal(submits, 0)
  })

  it('fails closed without replay when the submit-started record precedes a last-run write failure', async t => {
    // This case replaces the entire agent roster with x; do not leak it into save preflight tests.
    t.after(() => rmSync(paths.agentsYaml, { force: true }))
    process.env.OC_SEED_DEFAULT_CRON = '0'
    const retryPath = join(TEST_HOME, 'cron', 'retry-state.json')
    const lastRunPath = join(TEST_HOME, 'cron', 'last-run.json')
    for (const path of [paths.cronYaml, paths.agentsYaml, retryPath, lastRunPath]) {
      if (existsSync(path)) unlinkSync(path)
    }
    const job = {
      id: 'oneshot-last-run-retry', schedule: '* * * * *', agent: 'x',
      prompt: 'do once', deliver: 'local', enabled: true, oneshot: true,
    }
    writeFileSync(paths.cronYaml, stringifyYaml({ jobs: [job] }))
    writeFileSync(paths.agentsYaml, stringifyYaml({
      agents: [{ id: 'x', model: 'glm-5.2' }], routes: [], default: 'x',
    }))
    let submits = 0
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_session: any, _prompt: any, cb: any) => {
          submits++
          cb({ kind: 'block', block: { kind: 'text', text: '[SILENT]' } })
        },
        destroySession: async () => {},
      } as any,
      async () => {},
    )
    const persistLastRun = (sched as any).persistLastRun.bind(sched)
    let failOnce = true
    ;(sched as any).persistLastRun = async (value: Record<string, number>) => {
      if (failOnce) {
        failOnce = false
        throw new Error('simulated last-run disk failure')
      }
      await persistLastRun(value)
    }

    await (sched as any).tick()
    assert.equal(submits, 0, 'submit cannot start before the owned occurrence is durable')
    const disabled = parseYaml(readFileSync(paths.cronYaml, 'utf8')) as any
    assert.equal(disabled.jobs[0].enabled, false)
    const retryState = JSON.parse(readFileSync(retryPath, 'utf8')) as Record<string, any>
    assert.equal(retryState[job.id], undefined)

    await (sched as any).tick()
    assert.equal(submits, 0)
    await (sched as any).tick()
    assert.equal(submits, 0, 'unknown submit boundary cannot be replayed')
  })

  it('never retries after submit began, even when partial output/tool side effects preceded the throw', async () => {
    let destroys = 0
    let deliveries = 0
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_session: any, _prompt: any, cb: any) => {
          cb({ kind: 'block', block: { kind: 'text', text: 'partial after tool write' } })
          throw new Error('upstream failed after side effect')
        },
        destroySession: async () => { destroys++ },
      } as any,
      async () => { deliveries++ },
    )
    assert.deepEqual(await (sched as any).runJob(job, agent, NOOP_CRON_DURABILITY), {
      kind: 'terminal_failure', code: 'EXECUTION_ERROR',
    })
    assert.equal(destroys, 1)
    assert.equal(deliveries, 0, 'partial output after an execution failure must not be delivered')
  })

  it('retries after submit only from a complete read-only tool checkpoint', async () => {
    const events: unknown[] = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_session: any, _prompt: any, cb: any) => {
          cb({ kind: 'block', block: { kind: 'tool_use', blockId: 'read-1', toolName: 'Read' } })
          cb({ kind: 'block', block: { kind: 'tool_result', toolUseBlockId: 'read-1', toolName: 'Read', isError: false } })
          throw new Error('runner disconnected after a read-only checkpoint')
        },
        destroySession: async () => {},
      } as any,
      async () => {},
    )
    const outcome = await (sched as any).runJob(job, agent, {
      consumeOccurrence: async () => {},
      markSubmitStarted: async () => {},
      recordEvent: (event: unknown) => events.push(event),
      stageDelivery: async () => {},
      recoverInterruptedExecution: async () => cronExecutionTapeIsReplaySafe(events),
    })
    assert.deepEqual(outcome, {
      kind: 'retryable_failure', code: 'SAFE_CHECKPOINT_RECOVERY',
    })
  })
})

describe('CronScheduler delivery outbox retry', () => {
  it('consumes before submit and suppresses send/re-execution when outbox persistence fails', async () => {
    const events: string[] = []
    let submits = 0
    let deliveries = 0
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_s: any, _t: any, cb: any) => {
          events.push('submit')
          submits++
          cb({ kind: 'block', block: { kind: 'text', text: 'side effect already happened' } })
        },
        destroySession: async () => {},
      } as any,
      async () => { deliveries++ },
    )
    ;(sched as any).persistRetryState = async () => {
      throw new Error('disk unavailable')
    }
    const job = {
      id: 'remind-outbox-write-failure', schedule: '0 9 * * *', agent: 'x',
      prompt: 'p', deliver: 'webchat', enabled: true,
    } as any
    const outcome = await (sched as any).runJob(
      job,
      { id: 'x', model: 'glm-5.2' },
      {
        consumeOccurrence: async () => { events.push('consume') },
        stageDelivery: async (outputFile: string) => {
          events.push('stage')
          await (sched as any).stageDeliveryOutbox(job, 100, Date.now(), outputFile)
        },
      },
    )
    assert.deepEqual(outcome, {
      kind: 'terminal_failure', code: 'DELIVERY_OUTBOX_WRITE_FAILED',
    })
    assert.deepEqual(events, ['consume', 'submit', 'stage'])
    assert.equal(submits, 1)
    assert.equal(deliveries, 0)
    assert.equal((sched as any).retryState.has(job.id), false)
  })

  it('retries archived delivery without executing the agent a second time', async () => {
    let submits = 0
    let deliveries = 0
    const sessions = {
      getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }) as any,
      submit: async (_s: any, _t: any, cb: any) => {
        submits++
        cb({ kind: 'block', block: { kind: 'text', text: 'durable reminder output' } })
      },
      destroySession: async () => {},
    }
    const deliveryIds: string[] = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      sessions as any,
      async (_text, _job, delivery) => {
        deliveries++
        deliveryIds.push(delivery!.deliveryId)
        if (deliveries === 1) throw new Error('transient channel detail')
      },
    )
    const job = {
      id: 'remind-delivery-outbox', schedule: '0 9 * * *', agent: 'x',
      prompt: 'p', deliver: 'webchat', enabled: true,
    } as any
    const first = await (sched as any).runJob(
      job,
      { id: 'x', model: 'glm-5.2' },
      NOOP_CRON_DURABILITY,
      { dueMinuteKey: 100, deliveryId: cronDeliveryId(job.id, 100) },
    )
    assert.equal(first.kind, 'retryable_failure')
    assert.equal(first.retry?.phase, 'delivery')
    assert.equal(typeof first.retry?.outputFile, 'string')
    const retried = await (sched as any).retryArchivedDelivery(job, {
      dueMinuteKey: 100,
      schedule: job.schedule,
      failures: 1,
      nextAttemptAt: 0,
      code: first.code,
      phase: 'delivery',
      outputFile: first.retry.outputFile,
      deliveryId: cronDeliveryId(job.id, 100),
    })
    assert.deepEqual(retried, { kind: 'completed' })
    assert.equal(submits, 1, 'delivery retry must not re-run model/tool side effects')
    assert.equal(deliveries, 2)
    assert.deepEqual(deliveryIds, [cronDeliveryId(job.id, 100), cronDeliveryId(job.id, 100)])
  })
})

describe('CronScheduler origin-session resume', () => {
  const agent = { id: 'x', model: 'glm-5.2' } as any

  it('injected origin-session skips isolated getOrCreate/submit', async () => {
    const getOrCreateOpts: any[] = []
    let submits = 0
    const fires: string[] = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => {
          getOrCreateOpts.push(opts)
          return { sessionKey: opts.sessionKey } as any
        },
        submit: async () => { submits++ },
        destroySession: async () => {},
      } as any,
      () => {},
      async (job, delivery) => {
        fires.push(`${job.id}:${delivery.deliveryId}`)
        return { kind: 'injected' }
      },
    )
    const job = {
      id: 'remind-origin',
      schedule: '0 9 * * *',
      agent: 'x',
      prompt: 'continue deploy',
      resume: 'origin-session',
      sourceSessionKey: 'agent:main:webchat:dm:sess-1',
      enabled: true,
    } as any
    const outcome = await (sched as any).runJob(job, agent, NOOP_CRON_DURABILITY)
    assert.deepEqual(outcome, { kind: 'completed' })
    assert.equal(getOrCreateOpts.length, 0)
    assert.equal(submits, 0)
    assert.equal(fires.length, 1)
  })

  it('gone origin-session skips isolated execution (no lastActive broadcast)', async () => {
    const getOrCreateOpts: any[] = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => {
          getOrCreateOpts.push(opts)
          return { sessionKey: opts.sessionKey } as any
        },
        submit: async () => {},
        destroySession: async () => {},
      } as any,
      () => {},
      async () => ({ kind: 'fallback' }),
    )
    const job = {
      id: 'remind-origin-fb',
      schedule: '0 9 * * *',
      agent: 'x',
      prompt: 'continue deploy',
      resume: 'origin-session',
      sourceSessionKey: 'agent:main:webchat:dm:sess-1',
      enabled: true,
    } as any
    const outcome = await (sched as any).runJob(job, agent, NOOP_CRON_DURABILITY)
    assert.deepEqual(outcome, { kind: 'silent' })
    assert.equal(getOrCreateOpts.length, 0)
  })

  it('retryable inject failure never consumes submit; next attempt injects for real', async () => {
    const marks: string[] = []
    const durability = {
      consumeOccurrence: async () => { marks.push('consume') },
      markSubmitStarted: async () => { marks.push('submitStarted') },
      markCompleted: async () => { marks.push('completed') },
      markDelivered: async () => { marks.push('delivered') },
    }
    let attempts = 0
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      { getOrCreate: async () => ({}), submit: async () => {}, destroySession: async () => {} } as any,
      () => {},
      async () => {
        attempts++
        // 第一轮:目标会话正忙(session_busy → in_flight);第二轮成功注入。
        return attempts === 1
          ? { kind: 'retryable_failure', code: 'ORIGIN_SESSION_IN_FLIGHT' }
          : { kind: 'injected' }
      },
    )
    const job = {
      id: 'remind-origin-busy',
      schedule: '0 9 * * *',
      agent: 'x',
      prompt: 'continue deploy',
      resume: 'origin-session',
      sourceSessionKey: 'agent:main:webchat:dm:sess-1',
      enabled: true,
    } as any
    const first = await (sched as any).runJob(job, agent, durability)
    assert.deepEqual(first, { kind: 'retryable_failure', code: 'ORIGIN_SESSION_IN_FLIGHT' })
    // 时序契约:注入成功前绝不 markSubmitStarted(否则 lastRun 被消费,重试永不发生)。
    assert.ok(!marks.includes('submitStarted'))
    const second = await (sched as any).runJob(job, agent, durability)
    assert.deepEqual(second, { kind: 'completed' })
    assert.deepEqual(marks, ['consume', 'consume', 'submitStarted', 'completed', 'delivered'])
  })

  it('a planned origin retry stays due until lastRun is consumed (regression: busy dropped the job)', () => {
    const planned = planCronRetry(undefined, {
      dueMinuteKey: 100,
      schedule: '0 9 * * *',
      nowEpoch: 0,
      code: 'ORIGIN_SESSION_IN_FLIGHT',
    })
    assert.equal(planned.kind, 'retry')
    const entry = (planned as any).entry
    const job = { id: 'remind-origin-busy', schedule: '0 9 * * *' }
    const localNow = new Date()
    // lastRun 未消费 → 到点重试同一 occurrence
    assert.equal(resolveCronOccurrence(job, {}, entry, entry.nextAttemptAt, localNow, 30), 100)
    // 旧 bug:注入前就写 lastRun → 重试被当作已消费直接吞掉
    assert.equal(
      resolveCronOccurrence(job, { 'remind-origin-busy': 100 }, entry, entry.nextAttemptAt, localNow, 30),
      null,
    )
  })

  it('origin in_flight retries are bounded by CRON_MAX_ATTEMPTS', () => {
    let entry: any
    for (let failure = 1; failure < CRON_MAX_ATTEMPTS; failure++) {
      const planned = planCronRetry(entry, {
        dueMinuteKey: 100,
        schedule: '0 9 * * *',
        nowEpoch: 0,
        code: 'ORIGIN_SESSION_IN_FLIGHT',
      })
      assert.equal(planned.kind, 'retry')
      entry = (planned as any).entry
    }
    const exhausted = planCronRetry(entry, {
      dueMinuteKey: 100,
      schedule: '0 9 * * *',
      nowEpoch: 0,
      code: 'ORIGIN_SESSION_IN_FLIGHT',
    })
    assert.equal(exhausted.kind, 'exhausted')
  })

  it('gone origin-session leaves a user-visible notice and disables recurring jobs', async () => {
    const delivered: Array<{ text: string; deliver?: string }> = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      { getOrCreate: async () => ({}), submit: async () => {}, destroySession: async () => {} } as any,
      (text: string, j: any) => { delivered.push({ text, deliver: j.deliver }) },
      async () => ({ kind: 'fallback' }),
    )
    const job = {
      id: 'remind-origin-gone',
      schedule: '0 9 * * *',
      agent: 'x',
      prompt: 'continue deploy',
      label: '续跑发布',
      resume: 'origin-session',
      sourceSessionKey: 'agent:main:webchat:dm:sess-1',
      deliver: 'local',
      oneshot: false,
      enabled: true,
    } as any
    const outcome = await (sched as any).runJob(job, agent, NOOP_CRON_DURABILITY)
    assert.deepEqual(outcome, { kind: 'silent' })
    assert.equal(delivered.length, 1)
    assert.match(delivered[0].text, /已跳过/)
    assert.match(delivered[0].text, /已自动停用/)
    // 状态变更通知凌驾 deliver=local
    assert.equal(delivered[0].deliver, 'webchat')
    assert.equal(job.enabled, false)
  })
})

describe('CronScheduler deliver 通道校验与注册表对齐', () => {
  it('rejects unknown adapter names until they are registered', async () => {
    if (existsSync(paths.cronYaml)) unlinkSync(paths.cronYaml)
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      { getOrCreate: async () => ({}), submit: async () => {}, destroySession: async () => {} } as any,
      async () => {},
    )
    const job = {
      id: 'remind-deliver-1',
      schedule: '0 9 * * *',
      agent: 'main',
      prompt: 'p',
      deliver: 'telegram',
      enabled: true,
    } as any
    await assert.rejects(
      () => sched.addJob(job),
      /Invalid deliver "telegram"/,
    )
    sched.getRegisteredDeliverChannels = () => ['telegram']
    await sched.addJob(job)
    await assert.rejects(
      () => sched.updateJob(job.id, { deliver: 'discord' }),
      /Invalid deliver "discord"/,
    )
    await sched.updateJob(job.id, { deliver: 'webchat' })
    const listed = await sched.listJobs()
    assert.equal(listed.find((j) => j.id === job.id)?.deliver, 'webchat')
  })

  it('既有 telegram 任务在 adapter 未注册时,未变更 deliver 仍可改 label', async () => {
    if (existsSync(paths.cronYaml)) unlinkSync(paths.cronYaml)
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      { getOrCreate: async () => ({}), submit: async () => {}, destroySession: async () => {} } as any,
      async () => {},
    )
    sched.getRegisteredDeliverChannels = () => ['telegram']
    await sched.addJob({
      id: 'remind-deliver-legacy',
      schedule: '0 9 * * *',
      agent: 'main',
      prompt: 'p',
      deliver: 'telegram',
      label: '旧标题',
      enabled: true,
    })
    sched.getRegisteredDeliverChannels = () => []
    assert.equal(await sched.updateJob('remind-deliver-legacy', { label: '新标题', deliver: 'telegram' }), true)
    const kept = (await sched.listJobs()).find((j) => j.id === 'remind-deliver-legacy')
    assert.equal(kept?.label, '新标题')
    assert.equal(kept?.deliver, 'telegram')
    await assert.rejects(
      () => sched.updateJob('remind-deliver-legacy', { deliver: 'discord' }),
      /Invalid deliver "discord"/,
    )
    sched.getRegisteredDeliverChannels = () => ['discord']
    assert.equal(await sched.updateJob('remind-deliver-legacy', { deliver: 'discord' }), true)
    assert.equal(
      (await sched.listJobs()).find((j) => j.id === 'remind-deliver-legacy')?.deliver,
      'discord',
    )
  })
})

describe('classifySilentCronOutput — HEARTBEAT_OK 静默判定(OCV5-11)', () => {
  const hb = { heartbeat: true as const }

  it('恰 HEARTBEAT_OK 仍 silent(heartbeat 与否都走基线精确匹配)', () => {
    assert.deepEqual(classifySilentCronOutput('HEARTBEAT_OK'), { silent: true, reason: 'heartbeat_ok' })
    assert.deepEqual(classifySilentCronOutput('  HEARTBEAT_OK\n'), { silent: true, reason: 'heartbeat_ok' })
    assert.deepEqual(classifySilentCronOutput('HEARTBEAT_OK', hb), { silent: true, reason: 'heartbeat_ok' })
  })

  it('开场白+HEARTBEAT_OK 仅 heartbeat 判 silent', () => {
    const sameLine = '心跳检查开始，先读待跟进记忆并检索存量提醒。HEARTBEAT_OK'
    const lastLine = '心跳检查开始，先读待跟进记忆并检索存量提醒。\nHEARTBEAT_OK'
    assert.deepEqual(classifySilentCronOutput(sameLine, hb), { silent: true, reason: 'heartbeat_ok' })
    assert.deepEqual(classifySilentCronOutput(lastLine, hb), { silent: true, reason: 'heartbeat_ok' })
    assert.deepEqual(classifySilentCronOutput(sameLine), { silent: false })
    assert.deepEqual(classifySilentCronOutput(lastLine), { silent: false })
    assert.deepEqual(classifySilentCronOutput('检查已完成。HEARTBEAT_OK'), { silent: false })
    assert.deepEqual(classifySilentCronOutput('检查已完成。HEARTBEAT_OK', hb), { silent: true, reason: 'heartbeat_ok' })
  })

  it('[SILENT] 前缀维持现状', () => {
    assert.deepEqual(classifySilentCronOutput('[SILENT]'), { silent: true, reason: 'silent' })
    assert.deepEqual(classifySilentCronOutput('[SILENT] leftover chatter'), { silent: true, reason: 'silent' })
    assert.deepEqual(classifySilentCronOutput('[SILENT]', hb), { silent: true, reason: 'silent' })
  })

  it('>200 字符末行 OK 的长文本不 silent', () => {
    const longOk = `${'x'.repeat(190)}\nHEARTBEAT_OK`
    assert.ok(longOk.trim().length > HEARTBEAT_OK_SILENT_MAX_CHARS)
    assert.deepEqual(classifySilentCronOutput(longOk, hb), { silent: false })
    const atCap = `${'x'.repeat(HEARTBEAT_OK_SILENT_MAX_CHARS - 1 - 'HEARTBEAT_OK'.length)}\nHEARTBEAT_OK`
    assert.equal(atCap.trim().length, HEARTBEAT_OK_SILENT_MAX_CHARS)
    assert.deepEqual(classifySilentCronOutput(atCap, hb), { silent: true, reason: 'heartbeat_ok' })
    assert.deepEqual(classifySilentCronOutput(atCap), { silent: false })
  })

  it('真实事项文本不 silent', () => {
    assert.deepEqual(classifySilentCronOutput('有一件待办：明天要交稿。'), { silent: false })
    assert.deepEqual(classifySilentCronOutput('有一件待办：明天要交稿。', hb), { silent: false })
    assert.deepEqual(classifySilentCronOutput('HEARTBEAT_OKAY'), { silent: false })
    assert.deepEqual(classifySilentCronOutput('prefixHEARTBEAT_OK'), { silent: false })
  })

  it('OCV5-1012: finalSegment 为 [SILENT] 或 heartbeat HEARTBEAT_OK 时判 silent', () => {
    assert.deepEqual(
      classifySilentCronOutput('我先检查一下最新状态。[SILENT]', { finalSegment: '[SILENT]' }),
      { silent: true, reason: 'silent' },
    )
    assert.deepEqual(
      classifySilentCronOutput('我先检查一下最新状态。\n[SILENT] 无需汇报', {
        finalSegment: '  [SILENT] 无需汇报  ',
      }),
      { silent: true, reason: 'silent' },
    )
    const longPrefix = '过程检查中，'.repeat(45)
    assert.ok(longPrefix.length > HEARTBEAT_OK_SILENT_MAX_CHARS)
    assert.deepEqual(
      classifySilentCronOutput(`${longPrefix}HEARTBEAT_OK`, {
        heartbeat: true,
        finalSegment: 'HEARTBEAT_OK',
      }),
      { silent: true, reason: 'heartbeat_ok' },
    )
    // 非 heartbeat 任务即使 finalSegment 为 HEARTBEAT_OK 也不得静默（守住 OCV5-11 契约）
    assert.deepEqual(
      classifySilentCronOutput('检查已完成。HEARTBEAT_OK', { finalSegment: 'HEARTBEAT_OK' }),
      { silent: false },
    )
  })

  it('OCV5-1012: 末行独立 [SILENT] 判 silent，正文句中提及 [SILENT] 不误吞', () => {
    assert.deepEqual(classifySilentCronOutput('先查询数据库。\n[SILENT]'), {
      silent: true,
      reason: 'silent',
    })
    assert.deepEqual(classifySilentCronOutput('先查询数据库。\n  [SILENT] 无异常  \n'), {
      silent: true,
      reason: 'silent',
    })
    assert.deepEqual(classifySilentCronOutput('检查报告：若无异常请返回 [SILENT] 即可。'), {
      silent: false,
    })
    assert.deepEqual(classifySilentCronOutput('日志：\n[SILENT]token'), { silent: false })
    assert.deepEqual(classifySilentCronOutput('检测到 [SILENT]\n还有 1 项真实告警'), {
      silent: false,
    })
  })
})

describe('CronScheduler.runJob — HEARTBEAT_OK 静默不送达', () => {
  function makeRun(text: string): {
    sched: InstanceType<typeof CronScheduler>
    deliveries: string[]
  } {
    const deliveries: string[] = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_session: any, _prompt: any, cb: any) => {
          cb({ kind: 'block', block: { kind: 'text', text } })
        },
        destroySession: async () => {},
      } as any,
      (delivered: string) => { deliveries.push(delivered) },
    )
    return { sched, deliveries }
  }

  const heartbeatJob = {
    id: 'heartbeat',
    schedule: '13 */4 * * *',
    agent: 'x',
    prompt: 'ping',
    deliver: 'webchat',
    heartbeat: true,
    enabled: true,
  } as any
  const agent = { id: 'x', model: 'glm-5.2' } as any

  it('开场白+HEARTBEAT_OK 不送达', async () => {
    const { sched, deliveries } = makeRun('心跳检查开始，先读待跟进记忆并检索存量提醒。HEARTBEAT_OK')
    assert.deepEqual(await (sched as any).runJob(heartbeatJob, agent, NOOP_CRON_DURABILITY), { kind: 'silent' })
    assert.deepEqual(deliveries, [])
  })

  it('恰 HEARTBEAT_OK 不送达', async () => {
    const { sched, deliveries } = makeRun('HEARTBEAT_OK')
    assert.deepEqual(await (sched as any).runJob(heartbeatJob, agent, NOOP_CRON_DURABILITY), { kind: 'silent' })
    assert.deepEqual(deliveries, [])
  })

  it('>200 字符末行 OK 仍送达', async () => {
    const body = `${'待办事项：'.repeat(40)}\nHEARTBEAT_OK`
    assert.ok(body.trim().length > HEARTBEAT_OK_SILENT_MAX_CHARS)
    const { sched, deliveries } = makeRun(body)
    assert.deepEqual(await (sched as any).runJob(heartbeatJob, agent, NOOP_CRON_DURABILITY), { kind: 'completed' })
    assert.deepEqual(deliveries, [body])
  })

  it('真实事项文本照常送达', async () => {
    const body = '有一件待办：明天要交稿，请确认是否还要跟进。'
    const { sched, deliveries } = makeRun(body)
    assert.deepEqual(await (sched as any).runJob(heartbeatJob, agent, NOOP_CRON_DURABILITY), { kind: 'completed' })
    assert.deepEqual(deliveries, [body])
  })

  it('非 heartbeat 的「检查已完成。HEARTBEAT_OK」照常送达;heartbeat 同文本仍 silent', async () => {
    const body = '检查已完成。HEARTBEAT_OK'
    const remindJob = {
      id: 'remind-hbok-regression',
      schedule: '0 9 * * *',
      agent: 'x',
      prompt: 'ping',
      deliver: 'webchat',
      enabled: true,
    } as any
    const delivered = makeRun(body)
    assert.deepEqual(
      await (delivered.sched as any).runJob(remindJob, agent, NOOP_CRON_DURABILITY),
      { kind: 'completed' },
    )
    assert.deepEqual(delivered.deliveries, [body])
    const silenced = makeRun(body)
    assert.deepEqual(
      await (silenced.sched as any).runJob(heartbeatJob, agent, NOOP_CRON_DURABILITY),
      { kind: 'silent' },
    )
    assert.deepEqual(silenced.deliveries, [])
  })

  it('OCV5-1012: 工具调用前输出过渡语 + 工具调用后末段 [SILENT] 判静默不推送', async () => {
    const remindJob = {
      id: 'remind-silent-after-tool',
      schedule: '*/10 * * * *',
      agent: 'x',
      prompt: 'check inbox',
      deliver: 'webchat',
      enabled: true,
    } as any
    const deliveries: string[] = []
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_session: any, _prompt: any, cb: any) => {
          cb({ kind: 'block', block: { kind: 'text', text: '我先查一下最新状态。', messageId: 'srv-1-s0' } })
          cb({ kind: 'block', block: { kind: 'tool_use', blockId: 'tu-1', toolName: 'Bash' } })
          cb({ kind: 'block', block: { kind: 'tool_result', toolUseBlockId: 'tu-1', toolName: 'Bash', isError: false } })
          cb({ kind: 'block', block: { kind: 'text', text: '[', messageId: 'srv-1-s1' } })
          cb({ kind: 'block', block: { kind: 'text', text: 'SILENT]', messageId: 'srv-1-s1' } })
        },
        destroySession: async () => {},
      } as any,
      (delivered: string) => { deliveries.push(delivered) },
    )
    assert.deepEqual(
      await (sched as any).runJob(remindJob, agent, NOOP_CRON_DURABILITY),
      { kind: 'silent' },
    )
    assert.deepEqual(deliveries, [])
  })

  it('OCV5-1012: messageId 切换或无 messageId 的工具边界末段 [SILENT] 均判静默；正常报告提及 [SILENT] 仍送达', async () => {
    const remindJob = {
      id: 'remind-silent-seg-switch',
      schedule: '*/10 * * * *',
      agent: 'x',
      prompt: 'check inbox',
      deliver: 'webchat',
      enabled: true,
    } as any

    // Case 1: messageId switches s0 -> s1 without explicit tool event
    const d1: string[] = []
    const s1 = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_session: any, _prompt: any, cb: any) => {
          cb({ kind: 'block', block: { kind: 'text', text: '正在检查中…', messageId: 'srv-2-s0' } })
          cb({ kind: 'block', block: { kind: 'text', text: '[SILENT]', messageId: 'srv-2-s1' } })
        },
        destroySession: async () => {},
      } as any,
      (delivered: string) => { d1.push(delivered) },
    )
    assert.deepEqual(await (s1 as any).runJob(remindJob, agent, NOOP_CRON_DURABILITY), { kind: 'silent' })
    assert.deepEqual(d1, [])

    // Case 2: tool boundary without messageId + trailing whitespace chunk
    const d2: string[] = []
    const s2 = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_session: any, _prompt: any, cb: any) => {
          cb({ kind: 'block', block: { kind: 'text', text: '正在查询…' } })
          cb({ kind: 'block', block: { kind: 'tool_use', blockId: 'tu-2', toolName: 'Read' } })
          cb({ kind: 'block', block: { kind: 'tool_result', toolUseBlockId: 'tu-2', toolName: 'Read', isError: false } })
          cb({ kind: 'block', block: { kind: 'text', text: '[SILENT]' } })
          cb({ kind: 'block', block: { kind: 'text', text: '   \n' } })
        },
        destroySession: async () => {},
      } as any,
      (delivered: string) => { d2.push(delivered) },
    )
    assert.deepEqual(await (s2 as any).runJob(remindJob, agent, NOOP_CRON_DURABILITY), { kind: 'silent' })
    assert.deepEqual(d2, [])

    // Case 3: normal non-silent multi-segment report mentioning [SILENT] mid-sentence is still delivered
    const d3: string[] = []
    const s3 = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_session: any, _prompt: any, cb: any) => {
          cb({ kind: 'block', block: { kind: 'text', text: '开始检查。\n', messageId: 'srv-3-s0' } })
          cb({ kind: 'block', block: { kind: 'tool_use', blockId: 'tu-3', toolName: 'Read' } })
          cb({ kind: 'block', block: { kind: 'tool_result', toolUseBlockId: 'tu-3', toolName: 'Read', isError: false } })
          cb({ kind: 'block', block: { kind: 'text', text: '发现 1 条待办，未返回 [SILENT] 标记。', messageId: 'srv-3-s1' } })
        },
        destroySession: async () => {},
      } as any,
      (delivered: string) => { d3.push(delivered) },
    )
    assert.deepEqual(await (s3 as any).runJob(remindJob, agent, NOOP_CRON_DURABILITY), { kind: 'completed' })
    assert.deepEqual(d3, ['开始检查。\n发现 1 条待办，未返回 [SILENT] 标记。'])

    // Case 4: heartbeat job with >200-char pre-tool transition + tool + HEARTBEAT_OK finalSegment -> silent
    const d4: string[] = []
    const s4 = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      {
        getOrCreate: async (opts: any) => ({ sessionKey: opts.sessionKey }),
        submit: async (_session: any, _prompt: any, cb: any) => {
          cb({ kind: 'block', block: { kind: 'text', text: '检查待办项，'.repeat(45), messageId: 'srv-4-s0' } })
          cb({ kind: 'block', block: { kind: 'tool_use', blockId: 'tu-4', toolName: 'Read' } })
          cb({ kind: 'block', block: { kind: 'tool_result', toolUseBlockId: 'tu-4', toolName: 'Read', isError: false } })
          cb({ kind: 'block', block: { kind: 'text', text: 'HEARTBEAT_OK', messageId: 'srv-4-s1' } })
        },
        destroySession: async () => {},
      } as any,
      (delivered: string) => { d4.push(delivered) },
    )
    assert.deepEqual(await (s4 as any).runJob(heartbeatJob, agent, NOOP_CRON_DURABILITY), { kind: 'silent' })
    assert.deepEqual(d4, [])
  })
})

describe('OCV5-858 oneshot lastRun immediate flush & paused unexecuted guard', () => {
  it('preserves manually paused unexecuted oneshot jobs during tick cleanup while still cleaning completed oneshots with lastRun', async t => {
    t.after(() => rmSync(paths.agentsYaml, { force: true }))
    process.env.OC_SEED_DEFAULT_CRON = '0'
    const lastRunPath = join(TEST_HOME, 'cron', 'last-run.json')
    const retryPath = join(TEST_HOME, 'cron', 'retry-state.json')
    for (const p of [paths.cronYaml, paths.agentsYaml, lastRunPath, retryPath]) {
      if (existsSync(p)) unlinkSync(p)
    }
    writeFileSync(
      paths.cronYaml,
      stringifyYaml({
        jobs: [
          {
            id: 'oneshot-paused-unexecuted',
            schedule: '0 2 23 11 *',
            agent: 'x',
            prompt: 'paused before ever firing',
            deliver: 'local',
            enabled: false,
            oneshot: true,
          },
          {
            id: 'oneshot-already-completed',
            schedule: '0 1 23 11 *',
            agent: 'x',
            prompt: 'already fired',
            deliver: 'local',
            enabled: false,
            oneshot: true,
          },
        ],
      }),
    )
    writeFileSync(
      paths.agentsYaml,
      stringifyYaml({ agents: [{ id: 'x', model: 'glm-5.2' }], routes: [], default: 'x' }),
    )
    mkdirSync(join(TEST_HOME, 'cron'), { recursive: true })
    writeFileSync(lastRunPath, JSON.stringify({ 'oneshot-already-completed': 29_900_000 }))

    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      { getOrCreate: async () => ({}), submit: async () => {}, destroySession: async () => {} } as any,
      async () => {},
    )
    await (sched as any).tick()

    const after = parseYaml(readFileSync(paths.cronYaml, 'utf8')) as { jobs: Array<{ id: string }> }
    assert.deepEqual(
      after.jobs.map((j) => j.id),
      ['oneshot-paused-unexecuted'],
      'manually paused unexecuted oneshot must NOT be deleted during cleanup',
    )
  })
})

describe('CronScheduler.runJob — project fail-closed 用户可见通知与防刷屏 (OCV5-1032)', () => {
  const ARCHIVED_BOARD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const MISSING_BOARD = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'

  function makeProjectFailScheduler(opts: { throwOnDeliver?: boolean } = {}) {
    const delivered: Array<{ text: string; deliver?: string; jobId: string }> = []
    let originFired = 0
    let sessionCreates = 0
    const sessions = {
      getOrCreate: async () => {
        sessionCreates++
        return { sessionKey: 'unexpected' } as any
      },
      submit: async () => {},
      destroySession: async () => {},
    }
    const sched = new CronScheduler(
      { defaults: { model: 'glm-5.2' } } as any,
      sessions as any,
      async (text: string, job: any) => {
        if (opts.throwOnDeliver) throw new Error('delivery failed')
        delivered.push({ text, deliver: job.deliver, jobId: job.id })
      },
      async () => {
        originFired++
        return { kind: 'injected' }
      },
      {
        async getBoardProject(id: string) {
          if (id === ARCHIVED_BOARD) return { id, archivedAt: 1700000000000 }
          return null
        },
        async getSessionBoardProject(sessionId: string) {
          if (sessionId === 'webmx8vqvrlexm4up') return ARCHIVED_BOARD
          if (sessionId === 'web-missing-board') return MISSING_BOARD
          return null
        },
      },
    )
    return {
      sched,
      delivered,
      getOriginFired: () => originFired,
      getSessionCreates: () => sessionCreates,
    }
  }

  beforeEach(() => {
    process.env.OC_SEED_DEFAULT_CRON = '0'
    if (existsSync(paths.cronYaml)) unlinkSync(paths.cronYaml)
  })

  afterEach(() => {
    Reflect.deleteProperty(process.env, 'OC_SEED_DEFAULT_CRON')
  })

  it('oneshot origin-session follow_project_archived 不再静默吞掉：推送白话提示并凌驾 deliver=local', async () => {
    const { sched, delivered, getOriginFired, getSessionCreates } = makeProjectFailScheduler()
    let consumed = 0
    const job = {
      id: 'remind-mx90tqce-3vxp',
      schedule: '40 21 * * *',
      agent: 'main',
      prompt: '回到原对话继续检查进度',
      deliver: 'local',
      enabled: true,
      oneshot: true,
      label: '10分钟后继续检查',
      resume: 'origin-session',
      sourceSessionKey: 'agent:main:webchat:dm:webmx8vqvrlexm4up',
      projectMode: 'follow_session',
    } as any

    const outcome = await (sched as any).runJob(job, { id: 'main', model: 'glm-5.2' }, {
      ...NOOP_CRON_DURABILITY,
      consumeOccurrence: async () => {
        consumed++
      },
    })

    assert.deepEqual(outcome, { kind: 'terminal_failure', code: 'FOLLOW_PROJECT_ARCHIVED' })
    assert.equal(getOriginFired(), 0, 'fail-closed 时不得注入原对话')
    assert.equal(getSessionCreates(), 0, 'fail-closed 时不得创建隔离会话')
    assert.equal(consumed, 0, 'fail-closed 必须在消费 occurrence 之前拦下')
    assert.equal(delivered.length, 1, '必须向用户推送一条可见失败提示，绝不静默')
    assert.equal(delivered[0]?.deliver, 'webchat', '状态变更通知须凌驾 deliver=local 落 webchat')
    assert.match(delivered[0]?.text ?? '', /10分钟后继续检查/)
    assert.match(delivered[0]?.text ?? '', /已归档/)
  })

  it('重复任务命中 fixed_project_archived / follow_project_missing → 持久化自动停用 + 发一次清晰提示防刷屏', async () => {
    const fixedJob = {
      id: 'remind-fixed-arch',
      schedule: '*/10 * * * *',
      agent: 'main',
      prompt: '日报',
      deliver: 'webchat',
      enabled: true,
      oneshot: false,
      label: '固定项目日报',
      projectMode: 'fixed',
      boardProjectId: ARCHIVED_BOARD,
    } as any
    const followMissingJob = {
      id: 'remind-follow-miss',
      schedule: '*/15 * * * *',
      agent: 'main',
      prompt: '巡检',
      deliver: 'webchat',
      enabled: true,
      oneshot: false,
      label: '随会话巡检',
      resume: 'origin-session',
      sourceSessionKey: 'agent:main:webchat:dm:web-missing-board',
      projectMode: 'follow_session',
    } as any
    writeFileSync(paths.cronYaml, JSON.stringify({ jobs: [fixedJob, followMissingJob] }))

    const { sched, delivered } = makeProjectFailScheduler()

    const out1 = await (sched as any).runJob(fixedJob, { id: 'main', model: 'glm-5.2' }, NOOP_CRON_DURABILITY)
    assert.deepEqual(out1, { kind: 'terminal_failure', code: 'FIXED_PROJECT_ARCHIVED' })
    assert.equal(fixedJob.enabled, false, '重复任务 fail-closed 须自动停用防止每周期刷屏')

    const out2 = await (sched as any).runJob(followMissingJob, { id: 'main', model: 'glm-5.2' }, NOOP_CRON_DURABILITY)
    assert.deepEqual(out2, { kind: 'terminal_failure', code: 'FOLLOW_PROJECT_MISSING' })
    assert.equal(followMissingJob.enabled, false)

    const onDisk = parseYaml(readFileSync(paths.cronYaml, 'utf8')) as { jobs: Array<{ id: string; enabled: boolean }> }
    assert.equal(onDisk.jobs.find((j) => j.id === 'remind-fixed-arch')?.enabled, false)
    assert.equal(onDisk.jobs.find((j) => j.id === 'remind-follow-miss')?.enabled, false)

    assert.equal(delivered.length, 2)
    assert.match(delivered[0]?.text ?? '', /固定项目日报.*已归档.*已自动停用/)
    assert.match(delivered[1]?.text ?? '', /随会话巡检.*不存在.*已自动停用/)
  })

  it('系统内部任务（非用户发起）不推送用户告警；通知发送异常不覆盖 terminal_failure', async () => {
    const { sched, delivered } = makeProjectFailScheduler()
    const sysJob = {
      id: 'daily-reflection',
      schedule: '0 4 * * *',
      agent: 'main',
      prompt: 'reflect',
      deliver: 'local',
      enabled: true,
      oneshot: false,
      projectMode: 'fixed',
      boardProjectId: MISSING_BOARD,
    } as any

    const sysOut = await (sched as any).runJob(sysJob, { id: 'main', model: 'glm-5.2' }, NOOP_CRON_DURABILITY)
    assert.deepEqual(sysOut, { kind: 'terminal_failure', code: 'FIXED_PROJECT_MISSING' })
    assert.equal(delivered.length, 0, '非用户任务不应向用户推送通知')

    const { sched: throwingSched } = makeProjectFailScheduler({ throwOnDeliver: true })
    const userJob = {
      id: 'remind-deliver-err',
      schedule: '40 21 * * *',
      agent: 'main',
      prompt: 'check',
      deliver: 'webchat',
      enabled: true,
      oneshot: true,
      resume: 'origin-session',
      sourceSessionKey: 'agent:main:webchat:dm:webmx8vqvrlexm4up',
      projectMode: 'follow_session',
    } as any
    const errOut = await (throwingSched as any).runJob(userJob, { id: 'main', model: 'glm-5.2' }, NOOP_CRON_DURABILITY)
    assert.deepEqual(errOut, { kind: 'terminal_failure', code: 'FOLLOW_PROJECT_ARCHIVED' })
  })
})

describe('deriveDefaultCronLabel & POST /api/cron default label derivation', () => {
  it('avoids slicing filesystem paths in half (exact cron.yaml:118 regression)', () => {
    const prompt =
      '[自动续跑-12.5周岁分批转存] 工作目录 /home/agent/.openclaude/workspace/sessions/webmxes9fcuhzrfkb/baidu_to_gdrive：1) 检查进度'
    const label = deriveDefaultCronLabel(prompt)
    assert.equal(label, '[自动续跑-12.5周岁分批转存] 工作目录')
    assert.doesNotMatch(label, /\/home\/agent\/\.openclaude\/wor/)
    assert.ok(label.length <= 50)
  })

  it('compacts long paths/URLs at the start or after a short prefix instead of returning empty or half-paths', () => {
    assert.equal(
      deriveDefaultCronLabel(
        '/home/agent/.openclaude/workspace/sessions/webmxes9fcuhzrfkb/baidu_to_gdrive 每3小时同步一次照片',
      ),
      '…/baidu_to_gdrive 每3小时同步一次照片',
    )
    assert.equal(
      deriveDefaultCronLabel(
        '工作目录 /home/agent/.openclaude/workspace/sessions/webmxes9fcuhzrfkb/baidu_to_gdrive：1) 检查状态',
      ),
      '工作目录 …/baidu_to_gdrive 1) 检查状态',
    )
    assert.equal(
      deriveDefaultCronLabel(
        'https://drive.google.com/drive/folders/1nJyFjM6Uhxupkt0Jgcd7Al7XIn2Fbtaj 检查相册同步进度',
      ),
      'drive.google.com 检查相册同步进度',
    )
    assert.equal(
      deriveDefaultCronLabel(
        'packages/gateway/src/very/deep/nested/directory/cronTaskWebhook.ts 检查定时任务',
      ),
      '…/cronTaskWebhook.ts 检查定时任务',
    )
  })

  it('handles CJK adjacent to paths, CJK path segments, backtick-wrapped paths, and reminder broadcast wrappers', () => {
    assert.equal(
      deriveDefaultCronLabel(
        '[巡检] 检查目录/home/agent/.openclaude/workspace/sessions/webmxes9fcuhzrfkb/baidu_to_gdrive：汇总',
      ),
      '[巡检] 检查目录',
    )
    assert.equal(
      deriveDefaultCronLabel(
        '[巡检任务] 检查 /home/agent/.openclaude/workspace/相册照片合集目录/2026年备份/report.md 状态',
      ),
      '[巡检任务] 检查',
    )
    assert.equal(
      deriveDefaultCronLabel(
        '定期执行巡检脚本 `/home/agent/.openclaude/workspace/butler/bin/butler-light-check.sh` 并检查结果',
      ),
      '定期执行巡检脚本',
    )
    assert.equal(
      deriveDefaultCronLabel(
        '请直接输出以下提醒内容,不要添加任何额外文字:\n\n⏰ 提醒: 查看 /home/agent/.openclaude/workspace/sessions/webmxes9fcuhzrfkb/baidu_to_gdrive 进度',
      ),
      '查看 …/baidu_to_gdrive 进度',
    )
  })

  it('keeps intact short paths, avoids mid-word ASCII cuts, flattens whitespace, and preserves emoji surrogate pairs', () => {
    assert.equal(
      deriveDefaultCronLabel('检查 /home/agent/.openclaude/cron.yaml 并汇报'),
      '检查 /home/agent/.openclaude/cron.yaml 并汇报',
    )
    assert.equal(
      deriveDefaultCronLabel(
        'Check production database replication lag and alert the oncall engineer immediately',
      ),
      'Check production database replication lag and',
    )
    assert.equal(
      deriveDefaultCronLabel('第一行\n\n  第二行\t内容'),
      '第一行 第二行 内容',
    )
    const emojiPrompt = `${'a'.repeat(49)}🚀后续文字内容`
    const emojiLabel = deriveDefaultCronLabel(emojiPrompt)
    assert.ok(emojiLabel.length <= 50)
    // Must not end with an unpaired UTF-16 high surrogate (0xD800..0xDBFF).
    const lastCode = emojiLabel.charCodeAt(emojiLabel.length - 1)
    assert.ok(!(lastCode >= 0xd800 && lastCode <= 0xdbff), 'must not split surrogate pair')
  })

  it('POST /api/cron persists path-safe default label when label is omitted or blank, and preserves explicit label', async () => {
    const { handleCronApi } = await import('../cronTaskWebhook.js')
    const prevSeed = process.env.OC_SEED_DEFAULT_CRON
    process.env.OC_SEED_DEFAULT_CRON = '0'
    if (existsSync(paths.cronYaml)) unlinkSync(paths.cronYaml)
    try {
      const sched = new CronScheduler({} as any, {} as any, () => {})
      const responses: Array<{ status: number; body: any }> = []
      const post = async (payload: Record<string, unknown>) => {
        const host = {
          cron: sched,
          readBody: async () => JSON.stringify(payload),
          stampCronProject: async () => ({ projectMode: 'follow_session' as const, boardProjectId: null }),
          sendJson: (_res: unknown, status: number, body: unknown) => {
            responses.push({ status, body })
          },
          sendError: (_res: unknown, status: number, message: string) => {
            responses.push({ status, body: { error: message } })
          },
        } as any
        await handleCronApi.call(host, { method: 'POST' } as any, {} as any)
        return responses[responses.length - 1]!
      }

      const r1 = await post({
        schedule: '30 */3 * * *',
        prompt:
          '[自动续跑-12.5周岁分批转存] 工作目录 /home/agent/.openclaude/workspace/sessions/webmxes9fcuhzrfkb/baidu_to_gdrive：1) 检查进度',
        oneshot: false,
      })
      assert.equal(r1.status, 201)
      assert.equal(r1.body.job.label, '[自动续跑-12.5周岁分批转存] 工作目录')

      const r2 = await post({
        schedule: '0 9 * * *',
        prompt:
          '请直接输出以下提醒内容,不要添加任何额外文字:\n\n⏰ 提醒: 查看 /home/agent/.openclaude/workspace/sessions/webmxes9fcuhzrfkb/baidu_to_gdrive 进度',
        label: '   ',
      })
      assert.equal(r2.status, 201)
      assert.equal(r2.body.job.label, '查看 …/baidu_to_gdrive 进度')

      const r3 = await post({
        schedule: '0 10 * * *',
        prompt: '任意提示词',
        label: '  自定义标题  ',
      })
      assert.equal(r3.status, 201)
      assert.equal(r3.body.job.label, '自定义标题')

      const onDisk = readFileSync(paths.cronYaml, 'utf8')
      const parsed = parseYaml(onDisk) as { jobs: Array<{ label?: string }> }
      assert.deepEqual(
        parsed.jobs.map((j) => j.label),
        ['[自动续跑-12.5周岁分批转存] 工作目录', '查看 …/baidu_to_gdrive 进度', '自定义标题'],
      )
      assert.doesNotMatch(onDisk, /\/home\/agent\/\.openclaude\/wor(?![A-Za-z0-9._/\-])/)
    } finally {
      if (prevSeed === undefined) Reflect.deleteProperty(process.env, 'OC_SEED_DEFAULT_CRON')
      else process.env.OC_SEED_DEFAULT_CRON = prevSeed
    }
  })
})
