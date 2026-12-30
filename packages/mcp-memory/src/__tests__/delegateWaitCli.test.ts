/**
 * oc-memory delegate-wait loop: long-poll until all jobs finish or expire.
 * Short constants; fake waitOnce, no real 45s.
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/delegateWaitCli.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { runCursorDelegateFastPath } from '../delegateCursorFastPath.js'
import {
  ANTIGRAVITY_DEFAULT_OC_BASH_BUDGET_MS,
  delegateWaitExitCode,
  isTransientDelegateWaitError,
  resolveDelegateCliForegroundBudgetMs,
  runDelegateWaitLoop,
} from '../delegateWaitCli.js'

function doneBody(jobId: string, output: string): string {
  return JSON.stringify({
    status: 'done',
    jobId,
    httpStatus: 200,
    ok: true,
    output,
  })
}

describe('runDelegateWaitLoop', () => {
  it('OCV5-1355: a 15-minute remote delegate crosses the host deadline without a second start', async () => {
    let now = 0
    let starts = 0
    const jobId = 'dlgjob-long'
    const running = { statusCode: 200, body: JSON.stringify({ status: 'running', jobId }) }
    const wait = async (id: string, ms: number) => {
      assert.equal(id, jobId)
      now = Math.min(now + ms, 911_000)
      return now < 911_000 ? running : { statusCode: 200, body: doneBody(jobId, 'original result') }
    }
    const first = await runCursorDelegateFastPath({
      label: 'main', now: () => now, fastWaitMs: 45_000, deadlineAtMs: 645_000,
      transport: { start: async () => { starts++; return running }, wait },
    })
    assert.equal(first.kind, 'running')
    assert.ok(now < 660_000)
    assert.match(first.text, /oc-memory delegate-wait dlgjob-long/)
    const resumed = await runDelegateWaitLoop({
      now: () => now, jobIds: [jobId], pollWaitMs: 30_000, waitOnce: wait,
      foregroundBudgetMs: resolveDelegateCliForegroundBudgetMs({ OC_BASH_TIMEOUT_MS: '600000' }),
    })
    assert.equal(starts, 1)
    assert.equal(resumed.exitCode, 0)
    assert.match(resumed.stdout, /original result/)
  })

  it('waits through a running poll then prints the final result', async () => {
    const calls: string[] = []
    let n = 0
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-1'],
      pollWaitMs: 20,
      waitOnce: async (jobId) => {
        calls.push(jobId)
        n++
        if (n === 1) {
          return { statusCode: 200, body: JSON.stringify({ status: 'running', jobId }) }
        }
        return { statusCode: 200, body: doneBody(jobId, '修好了') }
      },
    })
    assert.equal(r.exitCode, 0, r.stderr)
    assert.match(r.stdout, /修好了/)
    assert.equal(calls.length, 2)
  })

  it('waits multiple jobIds in one command and aggregates', async () => {
    const remaining = new Set(['dlgjob-a', 'dlgjob-b'])
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-a', 'dlgjob-b'],
      pollWaitMs: 20,
      waitOnce: async (jobId) => {
        remaining.delete(jobId)
        return { statusCode: 200, body: doneBody(jobId, `out-${jobId}`) }
      },
    })
    assert.equal(r.exitCode, 0, r.stderr)
    assert.match(r.stdout, /2 成功 \/ 0 失败/)
    assert.match(r.stdout, /out-dlgjob-a/)
    assert.match(r.stdout, /out-dlgjob-b/)
    assert.equal(remaining.size, 0)
  })

  it('five long results use the shared 30000 budget, not five full bodies', async () => {
    const ids = ['j1', 'j2', 'j3', 'j4', 'j5']
    const sentinel = 'SHOULD_NOT_APPEAR'
    const output = 'H'.repeat(3500) + sentinel + 'M'.repeat(4000) + 'T'.repeat(3500)
    const r = await runDelegateWaitLoop({
      jobIds: ids,
      pollWaitMs: 20,
      waitOnce: async (jobId) => ({ statusCode: 200, body: doneBody(jobId, output) }),
    })
    assert.equal(r.exitCode, 0, r.stderr)
    assert.equal(r.stdout.includes(sentinel), false)
    // floor(30000/5)=6000 kept. Body is 11017 chars (sentinel is 17), so 5017 are omitted.
    assert.match(r.stdout, /中间省略 5017 字/)
    assert.match(r.stdout, /委派等待 5 个作业: 5 成功 \/ 0 失败/)
  })

  it('TTL expired → exit 2 with readable error', async () => {
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-gone'],
      pollWaitMs: 20,
      waitOnce: async (jobId) => ({
        statusCode: 404,
        body: JSON.stringify({
          status: 'expired',
          jobId,
          error: 'delegate job not found or expired',
        }),
      }),
    })
    assert.equal(r.exitCode, 2)
    assert.match(r.stdout, /expired/)
  })

  it('keeps waiting through repeated running views until the job completes', async () => {
    let waitCalls = 0
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-slow'],
      pollWaitMs: 30,
      sleep: async () => {},
      waitOnce: async (jobId) => {
        waitCalls++
        if (waitCalls === 4) {
          return { statusCode: 200, body: doneBody(jobId, '长任务完成') }
        }
        return { statusCode: 200, body: JSON.stringify({ status: 'running', jobId }) }
      },
    })
    assert.equal(r.exitCode, 0, r.stderr)
    assert.match(r.stdout, /长任务完成/)
    assert.equal(waitCalls, 4)
  })

  it('one long-poll transport timeout → keep waiting, do not fail the CLI', async () => {
    assert.equal(
      isTransientDelegateWaitError(
        Object.assign(new Error('delegate client timeout after 45s'), { code: 'ETIMEDOUT' }),
      ),
      true,
    )
    let n = 0
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-blip'],
      pollWaitMs: 20,
      waitOnce: async (jobId) => {
        n++
        if (n === 1) {
          const err: Error & { code?: string } = new Error('delegate client timeout after 45s')
          err.code = 'ETIMEDOUT'
          throw err
        }
        return { statusCode: 200, body: doneBody(jobId, '仍在，已完成') }
      },
    })
    assert.equal(r.exitCode, 0, r.stderr)
    assert.match(r.stdout, /仍在，已完成/)
    assert.equal(n, 2)
  })

  it('missing jobIds → exit 1', async () => {
    const r = await runDelegateWaitLoop({
      jobIds: ['  '],
      pollWaitMs: 20,
      waitOnce: async () => ({ statusCode: 500, body: '{}' }),
    })
    assert.equal(r.exitCode, 1)
    assert.match(r.stderr, /requires at least one/)
  })

  it('foreground budget expires before Cursor background handoff and returns a resumable jobId', async () => {
    let now = 0
    let calls = 0
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-long'],
      pollWaitMs: 20,
      foregroundBudgetMs: 50,
      now: () => now,
      sleep: async () => {},
      waitOnce: async (jobId, waitMs) => {
        calls++
        now += waitMs
        return { statusCode: 200, body: JSON.stringify({ status: 'running', jobId }) }
      },
    })
    assert.equal(r.exitCode, 0)
    assert.equal(calls, 0, 'sub-250ms budget exits before a server round that would overshoot')
    assert.match(r.stdout, /status=running jobId=dlgjob-long/)
    assert.match(r.stdout, /oc-memory delegate-wait dlgjob-long/)
    assert.match(r.stdout, /TaskOutput/)
  })

  it('foreground budget keeps completed fanout results and resumes only pending jobs', async () => {
    let now = 0
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-done', 'dlgjob-pending'],
      pollWaitMs: 250,
      foregroundBudgetMs: 250,
      now: () => now,
      sleep: async () => {},
      waitOnce: async (jobId, waitMs) => {
        now = Math.max(now, waitMs)
        return jobId === 'dlgjob-done'
          ? { statusCode: 200, body: doneBody(jobId, '已完成结果') }
          : { statusCode: 200, body: JSON.stringify({ status: 'running', jobId }) }
      },
    })
    assert.equal(r.exitCode, 0)
    assert.match(r.stdout, /已完成结果/)
    assert.match(r.stdout, /oc-memory delegate-wait dlgjob-pending/)
    assert.doesNotMatch(r.stdout, /delegate-wait dlgjob-done/)
  })

  it('foreground budget env is clamped below Cursor 60-minute handoff and inside Antigravity oc_bash windows', () => {
    assert.equal(resolveDelegateCliForegroundBudgetMs({}), 50 * 60_000)
    assert.equal(
      resolveDelegateCliForegroundBudgetMs({
        OPENCLAUDE_DELEGATE_CLI_FOREGROUND_BUDGET_MS: '999999999',
      }),
      55 * 60_000,
    )
    assert.equal(resolveDelegateCliForegroundBudgetMs({ OC_BASH_TIMEOUT_MS: '60000' }), 55_000)
    assert.equal(resolveDelegateCliForegroundBudgetMs({ OC_BASH_TIMEOUT_MS: '600000' }), 595_000)
    assert.equal(resolveDelegateCliForegroundBudgetMs({ OC_BASH_TIMEOUT_MS: '2000' }), 1_600)
    assert.equal(
      resolveDelegateCliForegroundBudgetMs({ OPENCLAUDE_ENGINE: 'antigravity' }),
      ANTIGRAVITY_DEFAULT_OC_BASH_BUDGET_MS,
    )
  })

  it('caps native ToolHost Bash waits without widening shorter shell or operator budgets', () => {
    const remote = { OC_CC5_TOOL_CALL_TIMEOUT_MS: '660000', BASH_DEFAULT_TIMEOUT_MS: '600000' }
    const budget = (env: NodeJS.ProcessEnv) => resolveDelegateCliForegroundBudgetMs({ ...remote, ...env })
    assert.equal(budget({}), 525_000)
    assert.equal(budget({ BASH_DEFAULT_TIMEOUT_MS: '900000' }), 585_000)
    assert.equal(budget({ BASH_DEFAULT_TIMEOUT_MS: '45000' }), 22_500)
    assert.equal(budget({ OPENCLAUDE_DELEGATE_CLI_FOREGROUND_BUDGET_MS: '90000' }), 90_000)
    assert.equal(budget({ OPENCLAUDE_ENGINE: 'antigravity' }), 55_000)
    assert.equal(budget({ OC_BASH_TIMEOUT_MS: '60000' }), 55_000)
    assert.equal(resolveDelegateCliForegroundBudgetMs({ BASH_DEFAULT_TIMEOUT_MS: '600000' }), 50 * 60_000)
  })

  it('exit != 0 only when no job is still running', () => {
    assert.equal(
      delegateWaitExitCode({ pendingCount: 1, results: [{ kind: 'error', text: 'x' }] }),
      0,
    )
    assert.equal(
      delegateWaitExitCode({ pendingCount: 0, results: [{ kind: 'error', text: 'x' }] }),
      2,
    )
    assert.equal(delegateWaitExitCode({ pendingCount: 0, results: [{ kind: 'ok', text: 'x' }] }), 0)
  })

  it('queued wait is still-running, not a failed exit', async () => {
    let n = 0
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-q'],
      pollWaitMs: 20,
      waitOnce: async (jobId) => {
        n++
        if (n === 1) {
          return { statusCode: 200, body: JSON.stringify({ status: 'queued', jobId }) }
        }
        return { statusCode: 200, body: doneBody(jobId, '放行后完成') }
      },
    })
    assert.equal(r.exitCode, 0, r.stderr)
    assert.match(r.stdout, /放行后完成/)
  })

  it('capacity 429 failed is a terminal error only when no sibling is running', async () => {
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-dead'],
      pollWaitMs: 20,
      waitOnce: async (jobId) => ({
        statusCode: 429,
        body: JSON.stringify({
          status: 'failed',
          jobId,
          httpStatus: 429,
          error:
            'too many concurrent delegations (max 4 non-review; in-use 4/4); 已等待 90s 资源仍紧张,请稍后重试',
          failure_class: 'capacity_timeout',
        }),
      }),
    })
    assert.equal(r.exitCode, 2)
    assert.match(r.stdout, /委派失败/)
    assert.match(r.stdout, /max 4 non-review/)
    assert.doesNotMatch(r.stdout, /仍在运行/)
  })

  it('fanout: one capacity fail + one still running → exit 0 and resume the live job', async () => {
    let now = 0
    const r = await runDelegateWaitLoop({
      jobIds: ['dlgjob-dead', 'dlgjob-live'],
      pollWaitMs: 250,
      foregroundBudgetMs: 250,
      now: () => now,
      sleep: async () => {},
      waitOnce: async (jobId, waitMs) => {
        now = Math.max(now, waitMs)
        if (jobId === 'dlgjob-dead') {
          return {
            statusCode: 429,
            body: JSON.stringify({
              status: 'failed',
              jobId,
              httpStatus: 429,
              error: 'too many concurrent delegations (max 4 non-review; in-use 4/4)',
              failure_class: 'capacity_timeout',
            }),
          }
        }
        return { statusCode: 200, body: JSON.stringify({ status: 'running', jobId }) }
      },
    })
    assert.equal(r.exitCode, 0, 'live sibling forbids a failed exit')
    assert.match(r.stdout, /委派失败|too many concurrent/)
    assert.match(r.stdout, /status=running jobId=dlgjob-live/)
    assert.match(r.stdout, /oc-memory delegate-wait dlgjob-live/)
    assert.doesNotMatch(r.stdout, /delegate-wait dlgjob-dead/)
  })
})
