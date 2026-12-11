/**
 * Run: npx tsx --test packages/gateway/src/__tests__/agentEfficiencyGuard.test.ts
 */
import { readSessionManagerSource } from './helpers/sessionManagerSource.js'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { readGatewaySource } from './helpers/gatewaySource.js'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'oc-eff-guard-'))
process.env.OPENCLAUDE_HOME = TEST_HOME
delete process.env.OPENCLAUDE_EFFICIENCY_GUARD
delete process.env.OPENCLAUDE_VERIFICATION_BUDGET_MS

const {
  lintBashCommand,
  suggestAlternative,
  observeToolUse,
  createTurnGuardState,
  classifyUserEfficiencyIntent,
  beginTurnBudget,
  endTurnBudget,
  shouldAskVerificationUpgrade,
  formatGuardNote,
  applyEfficiencyToolObservation,
  prepareEfficiencyTurnNote,
  finalizeEfficiencyTurn,
  readVerificationBudget,
  resolveGuardMode,
  DEFAULT_BASH_COUNT_WARN,
  DEFAULT_TOOL_COUNT_WARN,
  FANOUT_READ_PROBE_THRESHOLD,
} = await import('../agentEfficiencyGuard.js')
type EfficiencySessionState = import('../agentEfficiencyGuard.js').EfficiencySessionState

const ORIG_GUARD = process.env.OPENCLAUDE_EFFICIENCY_GUARD
const ORIG_DOGFOOD = process.env.OC_SELFHOST_DOGFOOD
afterEach(() => {
  if (ORIG_GUARD === undefined) delete process.env.OPENCLAUDE_EFFICIENCY_GUARD
  else process.env.OPENCLAUDE_EFFICIENCY_GUARD = ORIG_GUARD
  if (ORIG_DOGFOOD === undefined) delete process.env.OC_SELFHOST_DOGFOOD
  else process.env.OC_SELFHOST_DOGFOOD = ORIG_DOGFOOD
})

function codes(cmd: string, mode: 'warn' | 'deny' | 'off' = 'warn') {
  return lintBashCommand(cmd, mode).map((h) => h.code)
}

describe('lintBashCommand — hits', () => {
  it('flags sleep >= 60 in seconds, 1m, and 2h', () => {
    assert.deepEqual(codes('sleep 60'), ['sleep_ge_60'])
    assert.deepEqual(codes('sleep 90'), ['sleep_ge_60'])
    assert.deepEqual(codes('sleep 1m'), ['sleep_ge_60'])
    assert.deepEqual(codes('sleep 2 min'), ['sleep_ge_60'])
    assert.deepEqual(codes('sleep 2h'), ['sleep_ge_60'])
    assert.ok(lintBashCommand('do sleep 120').some((h) => h.message.includes('后台')))
  })

  it('flags foreground gh watch pollers', () => {
    assert.deepEqual(codes('gh pr checks 123 --watch'), ['fg_watch'])
    assert.deepEqual(codes('gh pr checks --watch'), ['fg_watch'])
    assert.deepEqual(codes('gh run watch 456'), ['fg_watch'])
  })

  it('flags while-true heartbeat/renew loops', () => {
    assert.deepEqual(
      codes('while true; do oc-lease renew; sleep 5; done'),
      ['heartbeat_loop'],
    )
    assert.deepEqual(
      codes('while :; do echo heartbeat; sleep 10; done'),
      ['heartbeat_loop'],
    )
  })

  it('flags container-local source reads via cat/sed/rg', () => {
    assert.deepEqual(codes('cat /opt/openclaude/packages/gateway/src/promptSlots.ts'), [
      'local_file_via_shell',
    ])
    assert.deepEqual(codes("sed -n '1,20p' ./src/foo.ts"), ['local_file_via_shell'])
    assert.deepEqual(codes('rg efficiency packages/gateway/src/promptSlots.ts'), [
      'local_file_via_shell',
    ])
    assert.deepEqual(codes('head -n 20 /home/agent/.openclaude/workspace/app.ts'), [
      'local_file_via_shell',
    ])
  })

  it('deny mode upgrades action without changing detection', () => {
    const hits = lintBashCommand('sleep 120', 'deny')
    assert.equal(hits[0]?.action, 'deny')
    assert.equal(hits[0]?.code, 'sleep_ge_60')
  })

  it('off mode returns nothing', () => {
    assert.deepEqual(lintBashCommand('sleep 120', 'off'), [])
  })
})

describe('lintBashCommand — false positives (must not fire)', () => {
  it('allows sleep under 60s', () => {
    assert.deepEqual(codes('sleep 30'), [])
    assert.deepEqual(codes('sleep 0.5'), [])
    assert.deepEqual(codes('sleep 59'), [])
  })

  it('allows echo of the word sleep / quoted mention', () => {
    assert.deepEqual(codes('echo sleep 60'), [])
  })

  it('allows gh pr checks without --watch', () => {
    assert.deepEqual(codes('gh pr checks 123'), [])
    assert.deepEqual(codes('gh run list --limit 5'), [])
  })

  it('allows while-true that is not a heartbeat/renew loop', () => {
    assert.deepEqual(codes('while true; do read line; break; done'), [])
    assert.deepEqual(codes('echo "while true heartbeat"'), [])
  })

  it('does not treat heredoc / comment / string mentions as a heartbeat loop', () => {
    assert.deepEqual(
      codes("cat <<'EOF'\nwhile true; do echo heartbeat; sleep 5; done\nEOF"),
      [],
    )
    assert.deepEqual(codes('# while true; do oc-lease renew; done\ntrue'), [])
    assert.deepEqual(codes("printf '%s\\n' 'while true; do echo heartbeat; done'"), [])
  })

  it('allows short sleep and host-channel cat even in deny evaluation', async () => {
    const { evaluateShellForHook } = await import('../agentEfficiencyGuard.js')
    assert.equal(evaluateShellForHook('sleep 5', 'deny').decision, 'allow')
    assert.equal(
      evaluateShellForHook("host 'cat /opt/openclaude/openclaude-v5-aurora/README.md'", 'deny')
        .decision,
      'allow',
    )
  })

  it('allows host-channel reads of host files', () => {
    assert.deepEqual(codes("host 'cat /opt/openclaude/openclaude-v5-aurora/README.md'"), [])
    assert.deepEqual(
      codes("export HOME=/home/agent; /home/agent/.local/bin/host 'rg foo /opt/openclaude/x.ts'"),
      [],
    )
  })

  it('allows heredoc writes and redirect cats', () => {
    assert.deepEqual(codes("cat <<'EOF' | host 'cat > /opt/foo'\nhello\nEOF"), [])
    assert.deepEqual(codes('cat > /tmp/out.ts <<EOF\nexport const x = 1\nEOF'), [])
  })

  it('allows tail -f logs and /proc reads', () => {
    assert.deepEqual(codes('tail -f /tmp/build.log'), [])
    assert.deepEqual(codes('cat /proc/cpuinfo'), [])
    assert.deepEqual(codes('head -n 5 /sys/class/net/eth0/address'), [])
  })

  it('allows timeout 60 and non-source cat pipelines', () => {
    assert.deepEqual(codes('timeout 60 npm test'), [])
    assert.deepEqual(codes('cat /etc/os-release'), [])
  })

  it('allows downstream pipe filters (| grep / | rg / | head / | tail) even when matching source paths', () => {
    assert.deepEqual(codes('git diff --name-only | grep packages/gateway/src/server.ts'), [])
    assert.deepEqual(codes('git ls-files |\n  grep packages/gateway/src/server.ts'), [])
    assert.deepEqual(codes('git status -s | rg packages/commercial/src/index.ts'), [])
    assert.deepEqual(codes('npm test 2>&1 | head -n 50'), [])
    assert.deepEqual(codes('ls -la packages/gateway/src | tail -n 20'), [])
  })

  it('exempts rg/grep for Antigravity native run_command (allowNativeSearchCli) and keeps local_file_via_shell advisory-only even in deny mode', async () => {
    const { evaluateShellForHook } = await import('../agentEfficiencyGuard.js')
    const grepCmd =
      'grep -rn "pgSessionsBackend" /home/agent/.openclaude/workspace/wt-b1-cs1/packages/commercial/src/__tests__/ | head -n 60 && rg "HYDRATE_TAPE_ID_CHUNK" packages/commercial/src/ || true'
    assert.equal(
      evaluateShellForHook(grepCmd, 'deny', { engine: 'antigravity', allowNativeSearchCli: true }).decision,
      'allow',
    )
    const catAdvisory = evaluateShellForHook('cat packages/gateway/src/server.ts', 'deny', {
      engine: 'antigravity',
      allowNativeSearchCli: true,
    })
    assert.equal(catAdvisory.decision, 'allow')
    assert.equal(catAdvisory.hits[0]?.code, 'local_file_via_shell')
    assert.equal(catAdvisory.hits[0]?.action, 'warn')
    assert.match(catAdvisory.message ?? '', /read_file/)
    assert.equal((catAdvisory.message ?? '').includes('Read/Grep/Glob'), false)
    assert.equal((catAdvisory.message ?? '').includes('oc_grep'), false)
    // Generic engine cat/grep is also advisory-only in deny mode (no hard block on style hints).
    const ccbCat = evaluateShellForHook('cat packages/gateway/src/server.ts', 'deny')
    assert.equal(ccbCat.decision, 'allow')
    assert.equal(ccbCat.hits[0]?.action, 'warn')
    assert.match(ccbCat.message ?? '', /Read\/Grep\/Glob/)
    // Stall/hang rules remain hard-blocked in deny mode, including mixed commands with cat.
    assert.equal(
      evaluateShellForHook('sleep 120', 'deny', { engine: 'antigravity', allowNativeSearchCli: true }).decision,
      'deny',
    )
    assert.equal(
      evaluateShellForHook('sleep 120 && cat packages/gateway/src/server.ts', 'deny').decision,
      'deny',
    )
    assert.equal(evaluateShellForHook('gh pr checks --watch', 'deny').decision, 'deny')
    assert.equal(evaluateShellForHook('while true; do oc-lease renew; sleep 5; done', 'deny').decision, 'deny')
  })
})

describe('observeToolUse — fan-out + counters', () => {
  it('suggests delegate_tasks only after FANOUT_READ_PROBE_THRESHOLD (15) consecutive read probes', () => {
    assert.equal(FANOUT_READ_PROBE_THRESHOLD, 15)
    const state = createTurnGuardState()
    const tools = ['Read', 'Grep', 'Glob']
    for (let i = 0; i < FANOUT_READ_PROBE_THRESHOLD - 1; i++) {
      const hits = observeToolUse(state, { name: tools[i % tools.length]!, input: { i } })
      assert.deepEqual(hits, [], `probe ${i + 1} should not trigger fanout`)
    }
    const trigger = observeToolUse(state, { name: 'Read', input: { file_path: '/last.ts' } })
    assert.equal(trigger[0]?.code, 'fanout')
    assert.match(trigger[0]?.message ?? '', /delegate_tasks/)
    assert.equal(state.consecutiveReadProbes, FANOUT_READ_PROBE_THRESHOLD)
  })

  it('does not suggest fan-out after a real delegate', () => {
    const state = createTurnGuardState()
    observeToolUse(state, { name: 'Read', input: {} })
    observeToolUse(state, { name: 'delegate_tasks', input: { tasks: [] } })
    const hits = observeToolUse(state, { name: 'Grep', input: {} })
    assert.equal(hits.some((h) => h.code === 'fanout'), false)
    assert.equal(state.delegatedThisTurn, true)
  })

  it('recognizes delegate through mcp__ names and the CCB ExecuteExtraTool wrapper', () => {
    const viaMcp = createTurnGuardState()
    observeToolUse(viaMcp, { name: 'mcp__openclaude-memory__delegate_task', input: { goal: 'x' } })
    assert.equal(viaMcp.delegatedThisTurn, true)

    const viaWrapper = createTurnGuardState()
    observeToolUse(viaWrapper, {
      name: 'ExecuteExtraTool',
      input: { tool_name: 'mcp__openclaude-memory__delegate_tasks', params: { tasks: [] } },
    })
    assert.equal(viaWrapper.delegatedThisTurn, true)

    const nonDelegate = createTurnGuardState()
    observeToolUse(nonDelegate, {
      name: 'ExecuteExtraTool',
      input: { tool_name: 'mcp__openclaude-memory__skill_save', params: {} },
    })
    assert.equal(nonDelegate.delegatedThisTurn, false)
  })

  it('warns once when bash count hits the threshold', () => {
    const state = createTurnGuardState()
    let last: { code: string }[] = []
    for (let i = 0; i < DEFAULT_BASH_COUNT_WARN; i++) {
      last = observeToolUse(state, { name: 'Bash', input: { command: 'true' } })
    }
    assert.equal(last.some((h) => h.code === 'bash_count'), true)
    const again = observeToolUse(state, { name: 'Bash', input: { command: 'true' } })
    assert.equal(again.some((h) => h.code === 'bash_count'), false)
  })

  it('warns when toolCount reaches 80', () => {
    const state = createTurnGuardState()
    state.toolCount = DEFAULT_TOOL_COUNT_WARN
    const hits = observeToolUse(state, { name: 'Read', input: {} })
    assert.equal(hits.some((h) => h.code === 'tool_count'), true)
  })

  it('never emits retired grok-build / fable_direct_edit reprimands for Opus or Fable models', () => {
    for (const model of ['cursor-fable-5.1-high', 'claude-opus-4-6', 'cursor-opus-5-high']) {
      const state = createTurnGuardState()
      for (let i = 0; i < 6; i++) {
        const hits = observeToolUse(state, { name: i % 2 === 0 ? 'Edit' : 'Write', input: {} }, 'warn', model)
        assert.deepEqual(hits, [], `unexpected hit for ${model} edit #${i + 1}`)
      }
    }
    const session: EfficiencySessionState = { model: 'claude-opus-4-6' }
    for (let i = 1; i <= 5; i++) {
      applyEfficiencyToolObservation(session, { name: 'Edit', input: {} }, i)
    }
    assert.equal(session._efficiencyPendingHits?.length ?? 0, 0)
  })
})

describe('verification budget', () => {
  it('classifies waiver / verify-only / upgrade / tiers', () => {
    assert.deepEqual(classifyUserEfficiencyIntent('上线就行,本次不用你验证'), {
      tier: 'unknown',
      waived: true,
      verifyOnly: false,
      upgradeConfirmed: false,
    })
    assert.equal(classifyUserEfficiencyIntent('你实际去验下').verifyOnly, true)
    assert.equal(classifyUserEfficiencyIntent('走完整列车').upgradeConfirmed, true)
    assert.equal(classifyUserEfficiencyIntent('改一下 catalog').tier, 'T0')
    assert.equal(classifyUserEfficiencyIntent('修一下 packages/gateway 这个包').tier, 'T1')
    assert.equal(classifyUserEfficiencyIntent('跨包协议变更').tier, 'T2')
  })

  it('gates 15-minute T0/T1 dogfood upgrade prompt behind OC_SELFHOST_DOGFOOD=1', () => {
    const t0 = Date.now()
    let budget = beginTurnBudget(null, '改一下 catalog', t0)
    budget = endTurnBudget(budget, t0 + 15 * 60_000)

    // External/commercial default: never emits internal T0/T1 dogfood upgrade alert
    delete process.env.OC_SELFHOST_DOGFOOD
    assert.equal(shouldAskVerificationUpgrade(budget), false)
    assert.equal(shouldAskVerificationUpgrade(budget, undefined, {}), false)

    // Selfhost dogfood opt-in: still asks after 15m unless waived
    assert.equal(shouldAskVerificationUpgrade(budget, undefined, { OC_SELFHOST_DOGFOOD: '1' }), true)

    let waived = beginTurnBudget(null, '上线就行,本次不用你验证', t0)
    waived = endTurnBudget(waived, t0 + 15 * 60_000)
    assert.equal(shouldAskVerificationUpgrade(waived, undefined, { OC_SELFHOST_DOGFOOD: '1' }), false)
  })

  it('T2 and explicit upgrade skip the 15-minute ask even in dogfood mode', () => {
    const t0 = Date.now()
    let budget = beginTurnBudget(null, '跨包协议变更', t0)
    budget = endTurnBudget(budget, t0 + 20 * 60_000)
    assert.equal(shouldAskVerificationUpgrade(budget, undefined, { OC_SELFHOST_DOGFOOD: '1' }), false)

    let upgraded = beginTurnBudget(null, '升级到全量门', t0)
    upgraded = endTurnBudget(upgraded, t0 + 20 * 60_000)
    assert.equal(shouldAskVerificationUpgrade(upgraded, undefined, { OC_SELFHOST_DOGFOOD: '1' }), false)
  })

  it('persists budget across prepare/finalize and only injects T0/T1 15m note when OC_SELFHOST_DOGFOOD=1', async () => {
    delete process.env.OC_SELFHOST_DOGFOOD
    const session = { sessionKey: 'agent:main:webchat:dm:sess-budget-1' }
    const note = await prepareEfficiencyTurnNote(session, '改一下 catalog', 1_000)
    assert.equal(note, null)
    await finalizeEfficiencyTurn(session, 1_000 + 16 * 60_000)
    const stored = await readVerificationBudget(session.sessionKey)
    assert.ok(stored)
    assert.equal(stored?.tier, 'T0')
    assert.ok((stored?.accumulatedMs ?? 0) >= 15 * 60_000)

    const nonDogfood = await prepareEfficiencyTurnNote(session, '继续', 1_000 + 16 * 60_000)
    assert.equal(nonDogfood, null)

    process.env.OC_SELFHOST_DOGFOOD = '1'
    const dogfood = await prepareEfficiencyTurnNote(session, '继续', 1_000 + 16 * 60_000)
    assert.match(dogfood ?? '', /超过 15 分钟/)
    assert.match(dogfood ?? '', /不用验证\/直接上/)
  })

  it('verify-only applies only to the current turn and resets to false on subsequent edit turns', async () => {
    const session: EfficiencySessionState & { sessionKey: string } = {
      sessionKey: 'agent:main:webchat:dm:sess-verify-only',
    }
    const turn1 = await prepareEfficiencyTurnNote(session, '先验证一下这个改动', 2_000)
    assert.match(turn1 ?? '', /只验不修/)
    assert.equal(session._efficiencyBudget?.verifyOnly, true)

    // Subsequent turn requesting an edit MUST clear verifyOnly instead of locking the session forever
    const turn2 = await prepareEfficiencyTurnNote(session, '好，现在帮我修掉这个 bug', 3_000)
    assert.equal(turn2, null)
    assert.equal(session._efficiencyBudget?.verifyOnly, false)

    // Verify pure beginTurnBudget also resets verifyOnly across turns
    const b1 = beginTurnBudget(null, '你实际去验下', 1000)
    assert.equal(b1.verifyOnly, true)
    const b2 = beginTurnBudget(b1, '现在把这段逻辑改掉', 2000)
    assert.equal(b2.verifyOnly, false)
  })
})

describe('session hook helpers + format', () => {
  it('applyEfficiencyToolObservation stashes hits on the session', () => {
    const session: EfficiencySessionState = {}
    applyEfficiencyToolObservation(
      session,
      { name: 'Bash', input: { command: 'sleep 120' } },
      1,
    )
    assert.equal(session._efficiencyPendingHits?.[0]?.code, 'sleep_ge_60')
  })

  it('formatGuardNote wraps hits and marks deny wording', () => {
    const note = formatGuardNote(
      [{ code: 'sleep_ge_60', action: 'deny', message: '禁止 sleep 120' }],
      { mode: 'deny' },
    )
    assert.match(note ?? '', /<oc-efficiency-guard>/)
    assert.match(note ?? '', /拒绝建议/)
    assert.equal(formatGuardNote([]), null)
  })

  it('resolveGuardMode reads env', () => {
    process.env.OPENCLAUDE_EFFICIENCY_GUARD = 'off'
    assert.equal(resolveGuardMode(), 'off')
    process.env.OPENCLAUDE_EFFICIENCY_GUARD = 'deny'
    assert.equal(resolveGuardMode(), 'deny')
    delete process.env.OPENCLAUDE_EFFICIENCY_GUARD
    assert.equal(resolveGuardMode(), 'warn')
  })
})

describe('antigravity local-file wording', () => {
  const sample = 'rg efficiency packages/gateway/src/promptSlots.ts'

  it('points shell reads at oc_grep / oc_glob / oc_bash', () => {
    const hits = lintBashCommand(sample, 'warn', 'antigravity')
    const hit = hits.find((h) => h.code === 'local_file_via_shell')
    assert.ok(hit)
    assert.match(hit.message, /oc_grep/)
    assert.match(hit.message, /oc_glob/)
    assert.match(hit.message, /oc_bash/)
    assert.match(suggestAlternative(hit, 'antigravity'), /oc_bash/)
  })

  it('keeps the native Read/Grep/Glob wording when engine is absent', () => {
    const hits = lintBashCommand(sample)
    const hit = hits.find((h) => h.code === 'local_file_via_shell')
    assert.ok(hit)
    assert.match(hit.message, /原生 Read\/Grep\/Glob/)
    assert.equal(hit.message.includes('oc_grep'), false)
  })

  it('applyEfficiencyToolObservation follows providerTag', () => {
    const agy: EfficiencySessionState = { providerTag: 'antigravity' }
    applyEfficiencyToolObservation(agy, { name: 'Bash', input: { command: sample } }, 1)
    assert.match(agy._efficiencyPendingHits?.[0]?.message ?? '', /oc_grep/)
    const plain: EfficiencySessionState = {}
    applyEfficiencyToolObservation(plain, { name: 'Bash', input: { command: sample } }, 1)
    assert.match(plain._efficiencyPendingHits?.[0]?.message ?? '', /原生 Read\/Grep\/Glob/)
    assert.equal((plain._efficiencyPendingHits?.[0]?.message ?? '').includes('oc_grep'), false)
  })
})

describe('sessionManager mount contract', () => {
  it('hooks the existing tool_use_detected / submit / turn-end path', () => {
    // sessionManager.ts + split-out modules (FINDINGS §7.6 M1–M3)
    const src = readSessionManagerSource()
    assert.match(src, /applyEfficiencyToolObservation/)
    assert.match(src, /prepareEfficiencyTurnNote/)
    assert.match(src, /finalizeEfficiencyTurn/)
    assert.match(src, /tool_use_detected/)
  })

  it('does not tighten delegate limits without usage evidence', () => {
    // Cap literals live only in delegateCapacity.ts. Same protection as the old
    // server.ts `/MAX_CONCURRENT_DELEGATIONS = 5/` source match: bumping the
    // number without evidence fails this test. Gate + reject copy both call
    // delegateConcurrencyCap, so a second assignment in server.ts is also a fail.
    // OCV5-895 commercial real-run evidence (oc-v5-u4 3.4h 11-round scientific deep audit):
    //   - MAX_FANOUT_TASKS=4 deadlocked against per-parent=3 (4th task timed out 90s);
    //     raised global cap 5→6 (non-review 5, review 6) & per-parent default 3→4.
    //   - R1+R2 two-round cross-family audit exhausted member limit=8; raised 8→16.
    const capSrc = readFileSync(new URL('../delegateCapacity.ts', import.meta.url), 'utf8')
    assert.match(capSrc, /export const DELEGATE_MAX_CONCURRENT_DELEGATIONS = 6/)
    assert.match(capSrc, /export const DELEGATE_REVIEW_RESERVED_SLOTS = 1/)
    assert.match(capSrc, /export const DELEGATE_MAX_PER_PARENT_DEFAULT = 4/)
    // Gateway source set (server.ts + split-out modules, FINDINGS §7/§10): the per-turn member default
    // and the cap call moved to delegatePolicy.ts / delegateGuard.ts (OCV5-533).
    const src = readGatewaySource()
    assert.match(src, /MEMBER_DELEGATIONS_PER_TURN_DEFAULT = 16/)
    assert.match(src, /delegateConcurrencyCap\(/)
    assert.doesNotMatch(src, /MAX_CONCURRENT_DELEGATIONS\s*=\s*\d+/)
    assert.doesNotMatch(src, /DELEGATE_REVIEW_RESERVED_SLOTS\s*=\s*\d+/)
  })
})
