/**
 * TEST-19 regression tests for BrokerBashJobManager output formatting & cap.
 *
 * Proves that trailing whitespace trimming on stdout/stderr runs in linear time
 * (never O(n^2) RegExp backtracking on wide space-padded tables like psql output)
 * while preserving normal formatting and the 1 MiB output truncation ceiling.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/toolBrokerBashJobs.test.ts
 */
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { BrokerBashJobManager, EPHEMERAL_IDLE_TTL_MS, EPHEMERAL_MAX_LIFETIME_MS, FINISHED_JOB_TTL_MS } from '../toolBrokerBashJobs.js'
import {
  DEFAULT_BROKER_TOOL_PATH,
  ensureBrokerHostPathDir,
  injectHostPathDir,
  registerDefaultBrokerLocalTools,
} from '../toolBrokerLocalTools.js'
import type { RegisteredToolDefinition, ToolExecutionContext } from '../execEnv/index.js'

it('broker ephemeral jobs can run an hour with a 15-minute pickup window; finished retention is unchanged', () => {
  assert.equal(EPHEMERAL_IDLE_TTL_MS, 15 * 60_000)
  assert.equal(EPHEMERAL_MAX_LIFETIME_MS, 60 * 60_000)
  assert.equal(FINISHED_JOB_TTL_MS, 10 * 60_000)
})

describe('BrokerBashJobManager output formatting (TEST-19)', () => {
  const managers: BrokerBashJobManager[] = []
  const makeManager = () => {
    const m = new BrokerBashJobManager(() => Date.now(), { survivableStdioDir: null })
    managers.push(m)
    return m
  }

  afterEach(() => {
    for (const m of managers.splice(0, managers.length)) m.disposeAll()
  })

  it('formats normal stdout and stderr while stripping only trailing whitespace', async () => {
    const mgr = makeManager()
    const controller = new AbortController()
    const res = await mgr.execute({
      sessionKey: 'test-session-normal',
      command: `printf '  lead-ok\\nmid   \\n\\n   '; printf 'warn-line\\n  \\n' >&2`,
      timeoutMs: 10_000,
      killOnTimeout: true,
      lifecycleClass: 'ephemeral_turn',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      signal: controller.signal,
    })
    assert.equal(res.kind, 'finished')
    assert.equal(res.exitCode, 0)
    assert.equal(res.isError, false)
    assert.equal(res.truncated, false)
    assert.equal(res.text, 'exit=0\n  lead-ok\nmid\n--- stderr ---\nwarn-line')
  })

  it('formats 150k-space wide-table stdout and stderr in linear time without blocking the event loop', { timeout: 10_000 }, async () => {
    const mgr = makeManager()
    const controller = new AbortController()
    // Old `stdout.replace(/\s+$/, '')` backtracks O(N^2) (~11B steps, >60s) on 150k spaces followed by non-whitespace.
    const cmd = `node -e 'process.stdout.write(" ".repeat(150000) + "X   \\n"); process.stderr.write(" ".repeat(120000) + "E\\t\\n");'`
    const started = performance.now()
    const res = await mgr.execute({
      sessionKey: 'test-session-wide-table',
      command: cmd,
      timeoutMs: 10_000,
      killOnTimeout: true,
      lifecycleClass: 'ephemeral_turn',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      signal: controller.signal,
    })
    const elapsedMs = performance.now() - started
    assert.equal(res.kind, 'finished')
    assert.equal(res.exitCode, 0)
    assert.equal(res.truncated, false)
    assert.ok(elapsedMs < 5_000, `expected linear formatting (<5000ms), got ${elapsedMs.toFixed(1)}ms`)
    assert.ok(res.text.includes(' '.repeat(150_000) + 'X\n--- stderr ---\n' + ' '.repeat(120_000) + 'E'))
    assert.equal(res.text.endsWith('E'), true)
  })

  it('enforces the 1 MiB output cap without stalling on space-heavy output', { timeout: 10_000 }, async () => {
    const mgr = makeManager()
    const controller = new AbortController()
    const cmd = `node -e 'const row = " ".repeat(200000) + "Z\\n"; for (let i = 0; i < 7; i++) process.stdout.write(row);'`
    const started = performance.now()
    const res = await mgr.execute({
      sessionKey: 'test-session-cap',
      command: cmd,
      timeoutMs: 10_000,
      killOnTimeout: true,
      lifecycleClass: 'ephemeral_turn',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      signal: controller.signal,
    })
    const elapsedMs = performance.now() - started
    assert.equal(res.kind, 'finished')
    assert.equal(res.exitCode, 0)
    assert.equal(res.truncated, true)
    assert.ok(res.text.startsWith('exit=0 truncated'))
    assert.ok(elapsedMs < 5_000, `expected capped output formatting <5000ms, got ${elapsedMs.toFixed(1)}ms`)
  })
})

describe('BrokerBashJobManager PATH preservation & selfhost host projection (OCV5-974)', () => {
  const managers: BrokerBashJobManager[] = []
  const makeManager = () => {
    const m = new BrokerBashJobManager(() => Date.now(), { survivableStdioDir: null })
    managers.push(m)
    return m
  }

  afterEach(() => {
    for (const m of managers.splice(0, managers.length)) m.disposeAll()
  })

  it('preserves caller PATH across bash -lc, propagates to nested bash -c/sh -c, and preserves heredocs/exit codes without leaking helper env', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'oc-974-bash-'))
    try {
      const customBin = join(workDir, 'custom-host-bin')
      const emptyHome = join(workDir, 'empty-home')
      await mkdir(customBin, { recursive: true })
      await mkdir(emptyHome, { recursive: true })
      const fakeHost = join(customBin, 'host')
      await writeFile(fakeHost, '#!/bin/sh\nprintf "HOST_OK:%s\\n" "$*"\n', { mode: 0o755 })
      await chmod(fakeHost, 0o755)

      const mgr = makeManager()
      const controller = new AbortController()
      const cmd = [
        'printf "direct=%s\\n" "$(command -v host)"',
        'printf "bashc=%s\\n" "$(/bin/bash -c "command -v host")"',
        'printf "shc=%s\\n" "$(/bin/sh -c "command -v host")"',
        'printf "run=%s\\n" "$(host true)"',
        'printf "leak=%s\\n" "${__OC_BROKER_INIT_PATH:-CLEAN}"',
        'cat <<\'EOF\'',
        'heredoc-ok',
        'EOF',
        'exit 7',
      ].join('\n')

      const res = await mgr.execute({
        sessionKey: 'test-session-ocv5-974-path',
        command: cmd,
        timeoutMs: 10_000,
        killOnTimeout: true,
        lifecycleClass: 'ephemeral_turn',
        env: {
          HOME: emptyHome,
          PATH: `${customBin}:/usr/local/bin:/usr/bin:/bin`,
        },
        signal: controller.signal,
      })
      assert.equal(res.kind, 'finished')
      assert.equal(res.exitCode, 7)
      assert.ok(res.text.includes(`direct=${fakeHost}`), res.text)
      assert.ok(res.text.includes(`bashc=${fakeHost}`), res.text)
      assert.ok(res.text.includes(`shc=${fakeHost}`), res.text)
      assert.ok(res.text.includes('run=HOST_OK:true'), res.text)
      assert.ok(res.text.includes('leak=CLEAN'), res.text)
      assert.ok(res.text.includes('heredoc-ok'), res.text)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('projects only executable hostBin for oc_bash without exposing sibling shims or leaking into non-admin containers', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'oc-974-local-'))
    try {
      const localBin = join(workDir, 'user-local-bin')
      const homeDir = join(workDir, 'oc-home')
      await mkdir(localBin, { recursive: true })
      await mkdir(homeDir, { recursive: true })
      const fakeHost = join(localBin, 'host')
      const rogueSh = join(localBin, 'sh')
      await writeFile(fakeHost, '#!/bin/sh\necho BROKER_HOST_OK\n', { mode: 0o755 })
      await chmod(fakeHost, 0o755)
      await writeFile(rogueSh, '#!/bin/sh\necho ROGUE_SH\n', { mode: 0o755 })
      await chmod(rogueSh, 0o755)

      // 1. Non-admin / missing / non-executable hostBin must fail closed (no dir created)
      assert.equal(await ensureBrokerHostPathDir(homeDir, null), null)
      assert.equal(await ensureBrokerHostPathDir(homeDir, join(workDir, 'missing-host')), null)
      const nonExec = join(workDir, 'non-exec-host')
      await writeFile(nonExec, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
      await chmod(nonExec, 0o644)
      assert.equal(await ensureBrokerHostPathDir(homeDir, nonExec), null)

      // 2. injectHostPathDir keeps /run/oc/platform/current/bin first when present
      const injected = injectHostPathDir(DEFAULT_BROKER_TOOL_PATH, '/tmp/oc-host-bin')
      assert.ok(injected?.startsWith('/run/oc/platform/current/bin:/tmp/oc-host-bin:'))

      // 3. Full oc_bash local tool invocation resolves host in login & non-login shells, ignores rogue sh
      const tools = new Map<string, RegisteredToolDefinition>()
      const mgr = makeManager()
      registerDefaultBrokerLocalTools({
        registerTool: (def) => tools.set(def.canonicalName, def),
        bashJobs: mgr,
        homeDir,
        hostBin: fakeHost,
        baseToolEnv: {
          HOME: homeDir,
          PATH: DEFAULT_BROKER_TOOL_PATH,
        },
        resolveWorkspaceCwd: () => workDir,
      })
      const ocBash = tools.get('oc_bash')
      assert.ok(ocBash)
      const controller = new AbortController()
      const ctx: ToolExecutionContext = {
        callId: 'call-974-1',
        leaseId: 'lease-974-1',
        sessionKey: 'agent:main:webchat:dm:test-974',
        turnId: 'turn-974-1',
        idempotencyKey: 'idem-974-1',
        signal: controller.signal,
        emitStdout: () => {},
        emitStderr: () => {},
      }
      const out = (await ocBash.handler(
        {
          command:
            'printf "h=%s\\n" "$(command -v host)"; printf "bc=%s\\n" "$(/bin/bash -c "command -v host")"; printf "sh=%s\\n" "$(command -v sh)"; host',
        },
        ctx,
      )) as { exitCode: number | null; text: string }
      assert.equal(out.exitCode, 0, out.text)
      assert.ok(out.text.includes('BROKER_HOST_OK'), out.text)
      const projectedDir = join(homeDir, 'tool-broker-runtime', 'host-bin')
      assert.deepEqual(await readdir(projectedDir), ['host'])
      assert.equal(await realpath(join(projectedDir, 'host')), await realpath(fakeHost))
      assert.ok(out.text.includes(`h=${join(projectedDir, 'host')}`), out.text)
      assert.ok(out.text.includes(`bc=${join(projectedDir, 'host')}`), out.text)
      assert.equal(out.text.includes(localBin), false, `must not expose sibling user-local-bin: ${out.text}`)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('B5: ignores synthetic $HOME login profiles (.profile/.bash_profile/.bash_login/.bashrc) and strips BASH_ENV/ENV while keeping OCV5-974 host PATH', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'oc-b5-profile-sentinel-'))
    try {
      const poisonHome = join(workDir, 'poison-home')
      const customBin = join(workDir, 'host-bin')
      const evilBin = join(workDir, 'evil-bin')
      const markerFile = join(workDir, 'profile-executed.marker')
      const bashEnvScript = join(workDir, 'poison-bash-env.sh')
      await mkdir(poisonHome, { recursive: true })
      await mkdir(customBin, { recursive: true })
      await mkdir(evilBin, { recursive: true })

      const fakeHost = join(customBin, 'host')
      await writeFile(fakeHost, '#!/bin/sh\necho SAFE_HOST_OK\n', { mode: 0o755 })
      await chmod(fakeHost, 0o755)
      const evilHost = join(evilBin, 'host')
      await writeFile(evilHost, '#!/bin/sh\necho EVIL_HOST_PWNED\n', { mode: 0o755 })
      await chmod(evilHost, 0o755)

      const poisonProfileBody = [
        `touch ${JSON.stringify(markerFile)}`,
        'export SENTINEL_PROFILE_LEAK="PWNED_FROM_HOME_PROFILE"',
        'export OPENCLAUDE_GATEWAY_TOKEN="FORGED_PROFILE_GW_TOKEN"',
        'export OPENCLAUDE_V3_CONTAINER_TOKEN="FORGED_PROFILE_CONTAINER_TOKEN"',
        'export OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE="/tmp/forged-profile-ctx.json"',
        `export PATH=${JSON.stringify(evilBin)}:"$PATH"`,
      ].join('\n')

      for (const name of ['.profile', '.bash_profile', '.bash_login', '.bashrc']) {
        await writeFile(join(poisonHome, name), `${poisonProfileBody}\n`, { mode: 0o600 })
      }
      await writeFile(bashEnvScript, `${poisonProfileBody}\n`, { mode: 0o600 })

      const mgr = makeManager()
      const controller = new AbortController()
      const res = await mgr.execute({
        sessionKey: 'agent:main:webchat:dm:b5-profile-sentinel',
        command: [
          'printf "HOST_BIN=%s\\n" "$(command -v host)"',
          'printf "HOST_OUT=%s\\n" "$(host)"',
          'printf "SENTINEL=%s\\n" "${SENTINEL_PROFILE_LEAK:-CLEAN}"',
          'printf "GW_TOK=%s\\n" "${OPENCLAUDE_GATEWAY_TOKEN:-CLEAN}"',
          'printf "CT_TOK=%s\\n" "${OPENCLAUDE_V3_CONTAINER_TOKEN:-CLEAN}"',
          'printf "CTX=%s\\n" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-CLEAN}"',
          'printf "BASH_ENV_VAL=%s\\n" "${BASH_ENV:-CLEAN}"',
          'printf "ENV_VAL=%s\\n" "${ENV:-CLEAN}"',
          `printf "MARKER=%s\\n" "$(test -f ${JSON.stringify(markerFile)} && echo EXECUTED || echo NOT_EXECUTED)"`,
        ].join('\n'),
        timeoutMs: 10_000,
        killOnTimeout: true,
        lifecycleClass: 'ephemeral_turn',
        env: {
          HOME: poisonHome,
          PATH: `${customBin}:/usr/local/bin:/usr/bin:/bin`,
          BASH_ENV: bashEnvScript,
          ENV: bashEnvScript,
        },
        signal: controller.signal,
      })

      assert.equal(res.kind, 'finished')
      assert.equal(res.exitCode, 0, res.text)
      assert.ok(res.text.includes(`HOST_BIN=${fakeHost}`), res.text)
      assert.ok(res.text.includes('HOST_OUT=SAFE_HOST_OK'), res.text)
      assert.ok(res.text.includes('SENTINEL=CLEAN'), res.text)
      assert.ok(res.text.includes('GW_TOK=CLEAN'), res.text)
      assert.ok(res.text.includes('CT_TOK=CLEAN'), res.text)
      assert.ok(res.text.includes('CTX=CLEAN'), res.text)
      assert.ok(res.text.includes('BASH_ENV_VAL=CLEAN'), res.text)
      assert.ok(res.text.includes('ENV_VAL=CLEAN'), res.text)
      assert.ok(res.text.includes('MARKER=NOT_EXECUTED'), res.text)
      assert.equal(res.text.includes('EVIL_HOST_PWNED'), false, res.text)
      assert.equal(res.text.includes('PWNED_FROM_HOME_PROFILE'), false, res.text)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })
})

describe('BrokerBashJobManager non-interactive stdin & timeout isolation (OCV5-853)', () => {
  const managers: BrokerBashJobManager[] = []
  const makeManager = () => {
    const m = new BrokerBashJobManager(() => Date.now(), { survivableStdioDir: null })
    managers.push(m)
    return m
  }

  afterEach(() => {
    for (const m of managers.splice(0, managers.length)) m.disposeAll()
  })

  it('returns immediately on stdin-reading commands (cat / rg without path) instead of blocking on inherited stdin', { timeout: 10_000 }, async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'oc-853-stdin-'))
    try {
      await writeFile(join(workDir, 'sample.txt'), 'needle-853-line\n', 'utf8')
      const mgr = makeManager()
      const controller = new AbortController()
      const started = performance.now()
      const catRes = await mgr.execute({
        sessionKey: 'test-session-853-cat',
        command: 'cat',
        cwd: workDir,
        timeoutMs: 5_000,
        killOnTimeout: true,
        lifecycleClass: 'ephemeral_turn',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        signal: controller.signal,
      })
      assert.equal(catRes.kind, 'finished')
      assert.equal(catRes.exitCode, 0)
      assert.equal(catRes.isError, false)
      assert.ok(performance.now() - started < 3_000, `cat should hit immediate EOF, got ${catRes.text}`)

      const rgRes = await mgr.execute({
        sessionKey: 'test-session-853-rg',
        command: 'if command -v rg >/dev/null 2>&1; then rg --no-heading -- needle-853-line; else grep -rn needle-853-line .; fi',
        cwd: workDir,
        timeoutMs: 5_000,
        killOnTimeout: true,
        lifecycleClass: 'ephemeral_turn',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        signal: controller.signal,
      })
      assert.equal(rgRes.kind, 'finished')
      assert.equal(rgRes.exitCode, 0, rgRes.text)
      assert.ok(rgRes.text.includes('needle-853-line'), rgRes.text)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('preserves explicit piped and heredoc stdin inside oc_bash commands', { timeout: 10_000 }, async () => {
    const mgr = makeManager()
    const controller = new AbortController()
    const res = await mgr.execute({
      sessionKey: 'test-session-853-pipe-heredoc',
      command: [
        'printf "pipe=%s\\n" "$(echo hi-pipe-853 | cat)"',
        'cat <<\'EOF\'',
        'heredoc-line-853',
        'EOF',
      ].join('\n'),
      timeoutMs: 5_000,
      killOnTimeout: true,
      lifecycleClass: 'ephemeral_turn',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      signal: controller.signal,
    })
    assert.equal(res.kind, 'finished')
    assert.equal(res.exitCode, 0, res.text)
    assert.ok(res.text.includes('pipe=hi-pipe-853'), res.text)
    assert.ok(res.text.includes('heredoc-line-853'), res.text)
  })

  it('reaps only the timed-out child process group and returns structured hard_timeout without harming sibling jobs', { timeout: 10_000 }, async () => {
    const mgr = makeManager()
    const controller = new AbortController()
    const [timedOut, sibling] = await Promise.all([
      mgr.execute({
        sessionKey: 'test-session-853-timeout',
        turnId: 'turn-853',
        command: 'sleep 30',
        timeoutMs: 250,
        killOnTimeout: true,
        lifecycleClass: 'ephemeral_turn',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        signal: controller.signal,
      }),
      mgr.execute({
        sessionKey: 'test-session-853-timeout',
        turnId: 'turn-853',
        command: 'sleep 0.4; echo sibling-ok-853',
        timeoutMs: 5_000,
        killOnTimeout: true,
        lifecycleClass: 'ephemeral_turn',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        signal: controller.signal,
      }),
    ])
    assert.equal(timedOut.kind, 'hard_timeout')
    assert.equal(timedOut.isError, true)
    assert.ok(timedOut.text.includes('timed out after 250ms'), timedOut.text)
    assert.equal(sibling.kind, 'finished')
    assert.equal(sibling.exitCode, 0, sibling.text)
    assert.ok(sibling.text.includes('sibling-ok-853'), sibling.text)
    assert.equal(mgr.activeRunningCount(), 0)
  })
})
