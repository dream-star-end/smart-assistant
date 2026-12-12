import * as assert from 'node:assert/strict'
/**
 * Regression tests for `buildCcbCliArgs` — the pure CLI argv builder used by
 * `SubprocessRunner.start()` to spawn the CCB subprocess.
 *
 * The load-bearing invariant these tests pin down:
 *
 *   `--permission-prompt-tool stdio` MUST be present in EVERY mode.
 *
 * If this regresses for bypassPermissions (OpenClaude's default), CCB's
 * permissions.ts step 1e returns `behavior:'ask'` for bypass-immune
 * interactive tools (AskUserQuestion, ExitPlanMode, …) and without a
 * permission-prompt-tool, that ask falls through `getCanUseToolFn`'s
 * fallback branch and toolExecution.ts surfaces it as a deny with the raw
 * ask-message ("Answer questions?") as the tool error — the exact bug this
 * fix is regression-protecting against.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/subprocessRunnerLaunch.test.ts
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, test } from 'node:test'
import {
  DELEGATE_CONTEXT_TTL_MS,
  hashConsultTurnToken,
  inspectConsultTurnToken,
  resolveConsultTokenReceipt,
  verifyDelegateContextToken,
} from '../delegateContext.js'
import {
  SubprocessRunner,
  appendCrashStderrTail,
  buildCcbSpawnProcessEnv,
  redactCrashStderrTail,
  buildCcbCliArgs,
  buildOfficialClaudeCliArgs,
  CCB_PLATFORM_DISALLOWED_TOOLS,
  OFFICIAL_CC_PLATFORM_DISALLOWED_TOOLS,
  _boxCcOneShotExitSkipsCrashLoop,
  _isExpectedOfficialClaudeAbortExit,
  _isOfficialClaudeAbortResult,
} from '../subprocessRunner.js'

const BASE = {
  runtime: 'bun',
  entry: 'src/entrypoints/cli.tsx',
}

/** Helper: does args contain the two tokens `flag value` adjacent, in order? */
function hasFlagWithValue(args: readonly string[], flag: string, value: string): boolean {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && args[i + 1] === value) return true
  }
  return false
}

describe('buildCcbCliArgs', () => {
  it('always emits --permission-prompt-tool stdio, even with no permissionMode', () => {
    const args = buildCcbCliArgs({ ...BASE })
    assert.ok(
      hasFlagWithValue(args, '--permission-prompt-tool', 'stdio'),
      'stdio permission prompting must be on in the default/unset mode path',
    )
    // In the default mode path, permission-related CLI surface is minimal:
    // no --permission-mode, no --dangerously-skip-permissions.
    assert.equal(args.includes('--permission-mode'), false)
    assert.equal(args.includes('--dangerously-skip-permissions'), false)
  })

  it('bypassPermissions emits stdio AND --dangerously-skip-permissions together', () => {
    // This is the exact scenario that originally regressed: in the old code
    // the bypassPermissions branch pushed --dangerously-skip-permissions but
    // SKIPPED --permission-prompt-tool stdio via an `else` guard. This test
    // pins the fix in place.
    const args = buildCcbCliArgs({ ...BASE, permissionMode: 'bypassPermissions' })
    assert.ok(
      hasFlagWithValue(args, '--permission-mode', 'bypassPermissions'),
      'bypassPermissions mode should still pass --permission-mode through',
    )
    assert.ok(
      args.includes('--dangerously-skip-permissions'),
      'bypassPermissions mode must also pass --dangerously-skip-permissions',
    )
    assert.ok(
      hasFlagWithValue(args, '--permission-prompt-tool', 'stdio'),
      'stdio prompting must remain on in bypassPermissions — required for AskUserQuestion/ExitPlanMode',
    )
  })

  it('non-bypass permission modes emit stdio without --dangerously-skip-permissions', () => {
    // Every non-bypass mode CCB supports. Each should push the mode flag + stdio,
    // but NEVER --dangerously-skip-permissions (that's bypass-only).
    for (const mode of ['default', 'plan', 'acceptEdits', 'dontAsk', 'auto']) {
      const args = buildCcbCliArgs({ ...BASE, permissionMode: mode })
      assert.ok(
        hasFlagWithValue(args, '--permission-mode', mode),
        `should pass --permission-mode ${mode}`,
      )
      assert.ok(
        hasFlagWithValue(args, '--permission-prompt-tool', 'stdio'),
        `should pass --permission-prompt-tool stdio for mode=${mode}`,
      )
      assert.equal(
        args.includes('--dangerously-skip-permissions'),
        false,
        `mode=${mode} must NOT include --dangerously-skip-permissions`,
      )
    }
  })

  it('emits the expected fixed prefix for a bun runtime', () => {
    const args = buildCcbCliArgs({ ...BASE })
    assert.deepEqual(args.slice(0, 7), [
      'run',
      'src/entrypoints/cli.tsx',
      '-p',
      '--input-format=stream-json',
      '--output-format=stream-json',
      '--include-partial-messages',
      '--verbose',
    ])
  })

  it('uses --experimental-strip-types instead of `run` for non-bun runtimes', () => {
    const args = buildCcbCliArgs({ ...BASE, runtime: 'node' })
    const major = Number(process.versions.node.split('.')[0])
    if (major >= 22) {
      assert.equal(args[0], '--experimental-strip-types')
      assert.equal(args[1], 'src/entrypoints/cli.tsx')
    } else {
      assert.equal(args[0], 'src/entrypoints/cli.tsx')
    }
  })

  it('appends optional flags in the documented order when provided', () => {
    const args = buildCcbCliArgs({
      ...BASE,
      model: 'claude-opus-4-6',
      permissionMode: 'bypassPermissions',
      extraPromptFile: '/tmp/prompt.md',
      mcpConfigFile: '/tmp/mcp.json',
      addDir: '/var/data/agents/main',
      resumeSessionId: 'sess-abc123',
    })
    // Verify each optional pair is present — we don't lock the *absolute*
    // order of optional flags (that's an implementation detail) but we do
    // verify the flag/value pairs stay adjacent.
    assert.ok(hasFlagWithValue(args, '--model', 'claude-opus-4-6'))
    assert.ok(hasFlagWithValue(args, '--permission-mode', 'bypassPermissions'))
    assert.ok(args.includes('--dangerously-skip-permissions'))
    assert.ok(hasFlagWithValue(args, '--permission-prompt-tool', 'stdio'))
    assert.ok(hasFlagWithValue(args, '--append-system-prompt-file', '/tmp/prompt.md'))
    assert.ok(hasFlagWithValue(args, '--mcp-config', '/tmp/mcp.json'))
    assert.ok(hasFlagWithValue(args, '--add-dir', '/var/data/agents/main'))
    assert.ok(hasFlagWithValue(args, '--resume', 'sess-abc123'))
    // Trailing empty placeholder is required — CCB stream-json takes prompt
    // over stdin but Commander requires the positional arg to exist.
    assert.equal(args[args.length - 1], '')
  })

  it('omits --resume when resumeSessionId is null/undefined/empty', () => {
    for (const sid of [null, undefined, '']) {
      const args = buildCcbCliArgs({ ...BASE, resumeSessionId: sid })
      assert.equal(args.includes('--resume'), false, `resumeSessionId=${String(sid)} should not produce --resume`)
    }
  })

  it('omits optional flags entirely when their values are falsy', () => {
    const args = buildCcbCliArgs({ ...BASE })
    for (const flag of [
      '--model',
      '--permission-mode',
      '--dangerously-skip-permissions',
      '--append-system-prompt-file',
      '--mcp-config',
      '--add-dir',
      '--resume',
      '--workload',
    ]) {
      assert.equal(args.includes(flag), false, `${flag} must be omitted when unset`)
    }
  })

  it('emits --setting-sources user when restrictedMemorySources=true', () => {
    // v3 商业版容器 leak fix: CCB 默认会从 cwd 父链扫描 Project/Local CLAUDE.md,
    // 把镜像内 /opt/openclaude/CLAUDE.md (个人版 dev rules) 注入系统提示。
    // 启用后只读 User memory = ${CLAUDE_CONFIG_DIR}/CLAUDE.md = 平台 baseline ro mount。
    const args = buildCcbCliArgs({ ...BASE, restrictedMemorySources: true })
    assert.ok(
      hasFlagWithValue(args, '--setting-sources', 'user'),
      'restrictedMemorySources=true must emit --setting-sources user',
    )
    // placeholder '' 必须仍是最后一个 arg(setting-sources 在它之前)
    assert.equal(args[args.length - 1], '')
  })

  it('omits --setting-sources entirely when restrictedMemorySources is false/undefined', () => {
    for (const v of [false, undefined]) {
      const args = buildCcbCliArgs({ ...BASE, restrictedMemorySources: v })
      assert.equal(
        args.includes('--setting-sources'),
        false,
        `restrictedMemorySources=${String(v)} must NOT emit --setting-sources (个人版/dev 行为不变)`,
      )
    }
  })

  it('passes --workload <tag> when workload is provided (cron path)', () => {
    // cron.ts sets workload:'cron' on getOrCreate so CCB writes
    // `cc_workload=cron;` into the attribution billing-header — the
    // tag Anthropic reads to deprioritize scheduled-job traffic.
    const args = buildCcbCliArgs({ ...BASE, workload: 'cron' })
    assert.ok(
      hasFlagWithValue(args, '--workload', 'cron'),
      '--workload cron must be passed through to CCB',
    )
    // Placeholder still trails — workload sits before the positional.
    assert.equal(args[args.length - 1], '')
  })

  it('hermeticNoTools emits only the explicit bare isolation surface', () => {
    const structuredOutputSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: { summary: { type: 'string' } },
    }
    const args = buildCcbCliArgs({
      ...BASE,
      model: 'deepseek-v4-flash',
      permissionMode: 'bypassPermissions',
      extraPromptFile: '/tmp/persona.md',
      mcpConfigFile: '/tmp/empty-mcp.json',
      settingsFile: '/tmp/api-key-helper.json',
      addDir: '/workspace/private-agent-dir',
      resumeSessionId: 'must-not-resume',
      restrictedMemorySources: true,
      workload: 'auto-dream',
      hermeticNoTools: true,
      structuredOutputSchema,
    })

    assert.ok(args.includes('--bare'))
    assert.ok(hasFlagWithValue(args, '--tools', ''))
    assert.ok(args.includes('--strict-mcp-config'))
    assert.ok(hasFlagWithValue(args, '--settings', '/tmp/api-key-helper.json'))
    assert.ok(hasFlagWithValue(args, '--mcp-config', '/tmp/empty-mcp.json'))
    assert.ok(hasFlagWithValue(args, '--workload', 'auto-dream'))
    assert.ok(
      hasFlagWithValue(args, '--json-schema', JSON.stringify(structuredOutputSchema)),
      'hermetic Auto-Dream must pass its static structured-output contract to CCB',
    )
    for (const forbidden of [
      '--permission-mode',
      '--dangerously-skip-permissions',
      '--permission-prompt-tool',
      '--disallowedTools',
      '--append-system-prompt-file',
      '--add-dir',
      '--resume',
      '--setting-sources',
    ]) {
      assert.equal(args.includes(forbidden), false, `${forbidden} must be absent in hermetic mode`)
    }
    assert.equal(args[args.length - 1], '')
  })

  it('omits --workload entirely when workload is null/undefined/empty', () => {
    for (const w of [null, undefined, '']) {
      const args = buildCcbCliArgs({ ...BASE, workload: w as string | undefined })
      assert.equal(
        args.includes('--workload'),
        false,
        `workload=${String(w)} should not produce --workload`,
      )
    }
  })

  it('non-hermetic sessions deny CCB SendMessage even under bypassPermissions', () => {
    // OCV5-45: platform mailbox is a black hole. CLI deny must survive the
    // default OpenClaude spawn (bypassPermissions + --dangerously-skip-permissions)
    // and must not take Agent/Task/Bash/Read/Write with it.
    const args = buildCcbCliArgs({ ...BASE, permissionMode: 'bypassPermissions' })
    assert.ok(
      hasFlagWithValue(args, '--disallowedTools', 'SendMessage'),
      'non-hermetic CCB argv must include --disallowedTools SendMessage',
    )
    assert.deepEqual([...CCB_PLATFORM_DISALLOWED_TOOLS], ['SendMessage'])
    const denyIdx = args.indexOf('--disallowedTools')
    assert.equal(args[denyIdx + 1], 'SendMessage')
    assert.ok(
      typeof args[denyIdx + 2] === 'string' && args[denyIdx + 2].startsWith('--'),
      'variadic --disallowedTools must be followed by another flag, not the empty prompt',
    )
    assert.equal(args[denyIdx + 2], '--permission-prompt-tool')
    for (const kept of ['Agent', 'Task', 'Bash', 'Read', 'Write']) {
      assert.equal(args.includes(kept), false, `${kept} must not appear as a disallowed tool`)
    }
    assert.ok(args.includes('--dangerously-skip-permissions'))
    assert.equal(args[args.length - 1], '')
  })

  it('default non-hermetic path still denies SendMessage without permissionMode', () => {
    const args = buildCcbCliArgs({ ...BASE })
    assert.ok(hasFlagWithValue(args, '--disallowedTools', 'SendMessage'))
    assert.ok(hasFlagWithValue(args, '--permission-prompt-tool', 'stdio'))
  })

  it('always terminates args with the empty prompt placeholder', () => {
    // Several shapes — the empty string always trails.
    for (const input of [
      { ...BASE },
      { ...BASE, permissionMode: 'bypassPermissions' },
      { ...BASE, resumeSessionId: 'x' },
      { ...BASE, addDir: '/tmp' },
      { ...BASE, restrictedMemorySources: true },
    ]) {
      const args = buildCcbCliArgs(input)
      assert.equal(args[args.length - 1], '', `last arg must be '' for input ${JSON.stringify(input)}`)
    }
  })
})

describe('official Claude Code cooperative Stop exit', () => {
  const abortResult = {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    stop_reason: null,
    terminal_reason: 'aborted_streaming',
  }

  it('recognizes only the exact aborted_streaming result and following exit 1', () => {
    assert.equal(_isOfficialClaudeAbortResult(abortResult), true)
    assert.equal(_isOfficialClaudeAbortResult({ ...abortResult, terminal_reason: 'error' }), false)
    assert.equal(_isOfficialClaudeAbortResult({ ...abortResult, is_error: false }), false)

    assert.equal(_isExpectedOfficialClaudeAbortExit({
      harness: 'official-cc', code: 1, signal: null, abortResultObserved: true,
    }), true)
    assert.equal(_isExpectedOfficialClaudeAbortExit({
      harness: 'ccb', code: 1, signal: null, abortResultObserved: true,
    }), false)
    assert.equal(_isExpectedOfficialClaudeAbortExit({
      harness: 'official-cc', code: 2, signal: null, abortResultObserved: true,
    }), false)
    assert.equal(_isExpectedOfficialClaudeAbortExit({
      harness: 'official-cc', code: 1, signal: 'SIGTERM', abortResultObserved: true,
    }), false)
    assert.equal(_isExpectedOfficialClaudeAbortExit({
      harness: 'official-cc', code: 1, signal: null, abortResultObserved: false,
    }), false)
  })
})

describe('box resident claude one-shot exit', () => {
  it('does not count a clean exit 0 toward the crash loop', () => {
    assert.equal(_boxCcOneShotExitSkipsCrashLoop({ boxResidentCc: true, code: 0, signal: null }), true)
    assert.equal(_boxCcOneShotExitSkipsCrashLoop({ boxResidentCc: true, code: 1, signal: null }), false)
    assert.equal(_boxCcOneShotExitSkipsCrashLoop({ boxResidentCc: true, code: 0, signal: 'SIGTERM' }), false)
    assert.equal(_boxCcOneShotExitSkipsCrashLoop({ boxResidentCc: false, code: 0, signal: null }), false)
    assert.equal(_boxCcOneShotExitSkipsCrashLoop({ boxResidentCc: true, code: null, signal: null }), false)
  })
})

  it('non-hermetic settingsFile emits --settings for PreToolUse hooks', () => {
    const args = buildCcbCliArgs({
      ...BASE,
      settingsFile: '/tmp/efficiency-hooks.json',
    })
    assert.ok(hasFlagWithValue(args, '--settings', '/tmp/efficiency-hooks.json'))
    assert.equal(args.includes('--bare'), false)
  })

describe('buildOfficialClaudeCliArgs', () => {
  it('uses only stock Claude Code flags and has no CCB positional placeholder', () => {
    const args = buildOfficialClaudeCliArgs({
      model: 'cursor-fable-5.1-high',
      permissionMode: 'bypassPermissions',
      extraPromptFile: '/tmp/persona.md',
      mcpConfigFile: '/tmp/mcp.json',
      settingsFile: '/tmp/settings.json',
      resumeSessionId: '463989eb-daba-4a13-a32d-4ef00261ea08',
      restrictedMemorySources: true,
      addDir: '/workspace/project',
    })

    assert.deepEqual(args.slice(0, 5), [
      '-p',
      '--input-format=stream-json',
      '--output-format=stream-json',
      '--include-partial-messages',
      '--verbose',
    ])
    for (const ccbOnly of ['run', '--workload', '--bare', '--json-schema', '']) {
      assert.equal(args.includes(ccbOnly), false, `CCB-only token ${JSON.stringify(ccbOnly)} must be absent`)
    }
    assert.ok(hasFlagWithValue(args, '--model', 'cursor-fable-5.1-high'))
    assert.ok(hasFlagWithValue(args, '--resume', '463989eb-daba-4a13-a32d-4ef00261ea08'))
    assert.ok(hasFlagWithValue(args, '--permission-prompt-tool', 'stdio'))
    assert.ok(hasFlagWithValue(args, '--settings', '/tmp/settings.json'))
    assert.ok(hasFlagWithValue(args, '--append-system-prompt-file', '/tmp/persona.md'))
    assert.ok(hasFlagWithValue(args, '--mcp-config', '/tmp/mcp.json'))
    assert.ok(hasFlagWithValue(args, '--setting-sources', 'user'))
    assert.ok(args.includes('--dangerously-skip-permissions'))
    assert.deepEqual([...OFFICIAL_CC_PLATFORM_DISALLOWED_TOOLS], [
      'SendMessage', 'CronList', 'CronCreate', 'CronDelete', 'ScheduleWakeup',
    ])
    const denyIdx = args.indexOf('--disallowedTools')
    assert.deepEqual(
      args.slice(denyIdx + 1, denyIdx + 1 + OFFICIAL_CC_PLATFORM_DISALLOWED_TOOLS.length),
      [...OFFICIAL_CC_PLATFORM_DISALLOWED_TOOLS],
    )
    assert.deepEqual(args.slice(-2), ['--add-dir', '/workspace/project'])
  })

  it('omits optional stock flags when values are absent', () => {
    const args = buildOfficialClaudeCliArgs({})
    for (const flag of [
      '--model', '--permission-mode', '--dangerously-skip-permissions', '--settings',
      '--append-system-prompt-file', '--mcp-config', '--resume', '--setting-sources', '--add-dir',
    ]) assert.equal(args.includes(flag), false, `${flag} must be absent`)
    assert.ok(hasFlagWithValue(args, '--permission-prompt-tool', 'stdio'))
  })

  it('passes through catalog CCB model ids the same way as Cursor Sand ids', () => {
    const args = buildOfficialClaudeCliArgs({ model: 'glm-5.3-zai' })
    assert.ok(hasFlagWithValue(args, '--model', 'glm-5.3-zai'))
  })
})


describe('advisor no-write CLI surface', () => {
  for (const harness of ['ccb', 'official-cc'] as const) {
    it(`${harness} removes mutation, shell and delegation tools before dispatch`, () => {
      const args = harness === 'ccb'
        ? buildCcbCliArgs({ ...BASE, permissionMode: 'bypassPermissions', readOnly: true } as any)
        : buildOfficialClaudeCliArgs({ permissionMode: 'bypassPermissions', readOnly: true } as any)
      assert.equal(args.includes('--strict-mcp-config'), true)
      const tools = args[args.indexOf('--tools') + 1]?.split(',') ?? []
      assert.ok(tools.includes('Read'))
      assert.ok(tools.includes('Grep'))
      for (const attempted of ['Write', 'Edit', 'Bash', 'NotebookEdit', 'Agent', 'Task', 'Skill']) {
        assert.equal(tools.includes(attempted), false, `${attempted} must be absent before dispatch`)
      }
    })
    it(`${harness} restores normal tools on the next unrestricted turn`, () => {
      const build = (readOnly: boolean) => harness === 'ccb'
        ? buildCcbCliArgs({ ...BASE, readOnly } as any)
        : buildOfficialClaudeCliArgs({ readOnly } as any)
      build(true)
      assert.equal(build(false).includes('--tools'), false)
      assert.equal(build(false).includes('--strict-mcp-config'), false)
    })
  }
})

describe('buildCcbSpawnProcessEnv', () => {
  it('strips platform-only controls without changing ordinary inherited env', () => {
    const got = buildCcbSpawnProcessEnv({
      HOME: '/home/agent',
      OPENCLAUDE_CCB_HTTPS_PROXY: '',
      OPENCLAUDE_CCB_NO_PROXY: '',
      OPENCLAUDE_CCB_TZ: '',
    })
    assert.equal(got.HOME, '/home/agent')
    assert.equal('OPENCLAUDE_CCB_HTTPS_PROXY' in got, false)
    assert.equal('OPENCLAUDE_CCB_NO_PROXY' in got, false)
    assert.equal('OPENCLAUDE_CCB_TZ' in got, false)
  })

  it('routes external HTTPS through the stable proxy while pinning internal HTTP to NO_PROXY', () => {
    const got = buildCcbSpawnProcessEnv({
      ANTHROPIC_BASE_URL: 'http://172.31.0.1:18892',
      OPENCLAUDE_CCB_HTTPS_PROXY: 'http://172.31.0.1:18991',
      OPENCLAUDE_CCB_NO_PROXY: 'localhost,127.0.0.1,::1,172.31.0.1',
      OPENCLAUDE_CCB_TZ: 'Asia/Tokyo',
      HTTP_PROXY: 'http://legacy-http:8080',
      ALL_PROXY: 'socks5://legacy-all:1080',
    })
    assert.equal(got.HTTPS_PROXY, 'http://172.31.0.1:18991')
    assert.equal(got.https_proxy, 'http://172.31.0.1:18991')
    assert.equal(got.NO_PROXY, 'localhost,127.0.0.1,::1,172.31.0.1')
    assert.equal(got.no_proxy, got.NO_PROXY)
    assert.equal(got.HTTP_PROXY, undefined)
    assert.equal(got.ALL_PROXY, undefined)
    assert.equal(got.TZ, undefined)
    assert.equal('OPENCLAUDE_CCB_TZ' in got, false)
  })

  // OCV5-754: 不再注入 Asia/Tokyo 到子进程 TZ;OC_USER_TZ 原样透传、OPENCLAUDE_CCB_TZ 被剥离。
  it('strips OPENCLAUDE_CCB_TZ without mutating TZ and preserves OC_USER_TZ', () => {
    const got = buildCcbSpawnProcessEnv({
      ANTHROPIC_BASE_URL: 'http://172.31.0.1:18892',
      OPENCLAUDE_CCB_TZ: 'Asia/Tokyo',
      OC_USER_TZ: 'America/New_York',
    })
    assert.equal(got.TZ, undefined)
    assert.equal('OPENCLAUDE_CCB_TZ' in got, false)
    assert.equal(got.OC_USER_TZ, 'America/New_York')
  })

  it('fails closed if proxy credentials or internal bypass are invalid', () => {
    const base = {
      ANTHROPIC_BASE_URL: 'http://172.31.0.1:18892',
      OPENCLAUDE_CCB_NO_PROXY: 'localhost,127.0.0.1',
    }
    assert.throws(
      () =>
        buildCcbSpawnProcessEnv({
          ...base,
          OPENCLAUDE_CCB_HTTPS_PROXY: 'http://user:pass@172.31.0.1:18991',
        }),
      /credential-free/,
    )
    assert.throws(
      () =>
        buildCcbSpawnProcessEnv({
          ...base,
          OPENCLAUDE_CCB_HTTPS_PROXY: 'http://172.31.0.1:18991',
        }),
      /must include the ANTHROPIC_BASE_URL host/,
    )
  })
})

describe('SubprocessRunner: delegate and advisor lease renewal', () => {
  test('successful same-turn lease renewal rolls the caller token beyond 24h without changing identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-lease-caller-'))
    const originalNow = Date.now
    let now = 1_780_000_000_000
    Date.now = () => now
    try {
      const runner = new SubprocessRunner({
        sessionKey: 'agent:main:webchat:dm:lease-context', agentId: 'main', agentBaseDir: dir,
        harness: 'official-cc', boxResidentCc: true, config: {} as never,
      } as never)
      const internals = runner as unknown as {
        delegateContextFile: string; delegateContextTraceId: string
      }
      internals.delegateContextFile = join(dir, 'delegate-context')
      internals.delegateContextTraceId = 'a'.repeat(32)
      await runner.updateTurnLease('first')
      const firstToken = readFileSync(internals.delegateContextFile, 'utf8').trim()
      const first = verifyDelegateContextToken(firstToken, now)!
      assert.equal(first.v, 1)
      now += 24 * 60 * 60_000
      assert.equal(verifyDelegateContextToken(firstToken, now), null)
      await runner.updateTurnLease('renewed')
      const renewed = verifyDelegateContextToken(readFileSync(internals.delegateContextFile, 'utf8').trim(), now)!
      assert.equal(renewed.exp, now + DELEGATE_CONTEXT_TTL_MS)
      assert.equal(renewed.agentId, first.agentId)
      assert.equal(renewed.sessionKey, first.sessionKey)
      assert.equal(renewed.traceId, first.traceId)
      assert.equal(renewed.v, 1)
    } finally {
      Date.now = originalNow
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rolling lease renewal rolls v2 advisor token past 24h while preserving immutable turn receipt and traceId', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-lease-advisor-'))
    const originalNow = Date.now
    let now = 1_780_000_000_000
    Date.now = () => now
    try {
      const runner = new SubprocessRunner({
        sessionKey: 'agent:main:webchat:dm:lease-advisor', agentId: 'main', agentBaseDir: dir,
        harness: 'official-cc', boxResidentCc: true, config: {} as never,
      } as never)
      const internals = runner as unknown as {
        delegateContextFile: string; refreshDelegateContext(traceId: string): void
      }
      internals.delegateContextFile = join(dir, 'delegate-context')
      runner.setConsultTurn({ turnKey: 'b'.repeat(64), turnIndex: 7, configVersion: 'config-v1' })
      internals.refreshDelegateContext('a'.repeat(32))
      const original = readFileSync(internals.delegateContextFile, 'utf8').trim()
      const originalReceipt = hashConsultTurnToken(original)
      now += 24 * 60 * 60_000
      assert.equal(verifyDelegateContextToken(original, now), null)
      await runner.updateTurnLease('renewed')
      const renewedRaw = readFileSync(internals.delegateContextFile, 'utf8').trim()
      const inspected = inspectConsultTurnToken(renewedRaw, now)!
      assert.equal(inspected.hmacOk, true)
      assert.equal(inspected.claims.v, 2)
      assert.equal(inspected.claims.exp, now + DELEGATE_CONTEXT_TTL_MS)
      assert.equal(inspected.claims.traceId, 'a'.repeat(32))
      assert.equal(inspected.claims.turnKey, 'b'.repeat(64))
      assert.equal(resolveConsultTokenReceipt(renewedRaw, inspected), originalReceipt)
    } finally {
      Date.now = originalNow
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// OCV5-392: a CCB crash log carries a scrubbed stderr tail.
describe('redactCrashStderrTail', () => {
  it('keeps the error text and file paths', () => {
    const out = redactCrashStderrTail(
      'Error: --json-schema is invalid\n    at /opt/openclaude/claude-code-best/dist/cli.js:12:3\n',
    )
    assert.match(out, /--json-schema is invalid/)
    assert.match(out, /\/opt\/openclaude\/claude-code-best\/dist\/cli\.js:12:3/)
  })

  it('scrubs credential-shaped values', () => {
    const out = redactCrashStderrTail(
      [
        'Authorization: Bearer abcdefghijklmnop',
        'ANTHROPIC_AUTH_TOKEN=supersecretvalue123',
        'key sk-ant-api03-abcdefghijklmnop',
        'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIzIn0.c2lnbmF0dXJl',
        `digest ${'a1'.repeat(32)}`,
      ].join('\n'),
    )
    for (const leaked of ['abcdefghijklmnop', 'supersecretvalue123', 'sk-ant', 'eyJhbGci', 'a1a1a1a1a1a1']) {
      assert.ok(!out.includes(leaked), leaked)
    }
  })

  it('keeps only the tail', () => {
    const out = redactCrashStderrTail(`${'x '.repeat(5000)}LAST LINE`)
    assert.ok(out.length <= 2000)
    assert.ok(out.endsWith('LAST LINE'))
  })
})

describe('appendCrashStderrTail', () => {
  it('never keeps a credential value without its marker', () => {
    let tail = appendCrashStderrTail('', 'TOKEN=shortsecret123456')
    tail = appendCrashStderrTail(tail, '\n'.repeat(1983))
    tail = appendCrashStderrTail(tail, 'x\n'.repeat(4000))
    assert.ok(!tail.includes('shortsecret123456'))
    assert.ok(!redactCrashStderrTail(tail).includes('shortsecret123456'))
  })

  it('drops a cut line rather than keeping half of it', () => {
    const tail = appendCrashStderrTail('', `ANTHROPIC_AUTH_TOKEN=${'s'.repeat(7990)}secret\nlast\n`)
    assert.equal(tail, 'last\n')
  })

  it('redacts a marker and value on one line even near the start of the tail', () => {
    const tail = appendCrashStderrTail(`${'y'.repeat(7000)}\n`, `TOKEN=shortsecret123456\n${'z\n'.repeat(1000)}`)
    const out = redactCrashStderrTail(tail)
    assert.ok(!out.includes('shortsecret123456'))
    assert.ok(out.length <= 2000)
  })
})
