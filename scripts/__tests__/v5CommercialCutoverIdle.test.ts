import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { type Server, createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { handleCutoverControlRequest } from '../../packages/commercial/src/deploy/cutoverReadiness.js'
import { readDeployV5SourceSync } from '../lib/deployV5Source.js'
import {
  CUTOVER_FENCING_ERROR_CODE,
  createCutoverInFlightTracker,
  rejectIfCutoverFencing,
} from '../../packages/commercial/src/logging/cutoverInFlight.js'
import {
  ACTIVE_BOX_STATES,
  IDLE_COUNTS_SQL,
  IDLE_JOURNAL_SQL,
  createPrivateSlotCutoverFenceClient,
  readIdleSnapshot,
  runCommercialCutoverIdleCli,
  verifyListeners,
  waitForCommercialCutoverIdle,
  waitForIdle,
} from '../lib/commercialCutoverIdle.js'

const zero = { dispatches: 0, muse: 0, media: 0, studio: 0 }
const row = {
  request_id: 'stopped',
  user_id: '4',
  container_id: '1',
  state: 'inflight',
  ctx: { boxState: 'prestart_stopped', boxSessionId: 's', boxTurnKey: 'a'.repeat(64) },
}
function fixture(
  options: {
    counts?: unknown
    rows?: unknown[]
    http?: number
    proof?: unknown
    stats?: unknown
  } = {},
) {
  return {
    pool: {
      query: async (sql: string, values?: unknown[]) => {
        if (sql === IDLE_COUNTS_SQL) return { rows: [options.counts ?? zero] }
        assert.equal(sql, IDLE_JOURNAL_SQL)
        assert.deepEqual(values, [ACTIVE_BOX_STATES])
        return { rows: options.rows ?? [] }
      },
    },
    journal: {
      readIdleProof: async () => options.proof ?? { status: 'failed', requestIds: ['stopped'] },
    },
    stats: async () => options.stats ?? { started_at: 'same', total_current: options.http ?? 0 },
  } as unknown as Parameters<typeof readIdleSnapshot>[0]
}

test('commercial idle blocks each actual work surface and malformed counters', async () => {
  assert.equal((await readIdleSnapshot(fixture())).free, true)
  for (const key of Object.keys(zero)) {
    assert.equal((await readIdleSnapshot(fixture({ counts: { ...zero, [key]: 1 } }))).free, false)
    await assert.rejects(readIdleSnapshot(fixture({ counts: { ...zero, [key]: '0' } })))
  }
  assert.equal((await readIdleSnapshot(fixture({ http: 1 }))).free, false)
  await assert.rejects(readIdleSnapshot(fixture({ stats: {} })))
  const broken = fixture()
  broken.pool.query = async () => {
    throw new Error('unavailable')
  }
  await assert.rejects(readIdleSnapshot(broken))
})

test('settled billing does not make an active Box tool chain idle', async () => {
  for (const state of ['committed', 'aborted', 'inflight']) {
    for (const boxState of ACTIVE_BOX_STATES) {
      assert.equal(
        (
          await readIdleSnapshot(
            fixture({ rows: [{ ...row, state, ctx: { ...row.ctx, boxState } }] }),
          )
        ).free,
        false,
      )
    }
  }
  // The selector has no settlement filter around active Box states.
  assert.match(
    IDLE_JOURNAL_SQL,
    /state IN \('inflight','finalizing'\) OR ctx->>'boxState'=ANY\(\$1::text\[\]\)/,
  )
})

test('only an exact authoritative never-launched failed proof excludes an unsettled row', async () => {
  assert.equal((await readIdleSnapshot(fixture({ rows: [row] }))).neverLaunched, 1)
  for (const proof of [
    { status: 'pending' },
    { status: 'not_found' },
    { status: 'failed', requestIds: ['different'] },
    { status: 'failed', requestIds: ['stopped', 'other'] },
  ]) {
    assert.equal((await readIdleSnapshot(fixture({ rows: [row], proof }))).free, false)
  }
  for (const field of ['boxLaunchPermit', 'boxOwnerRequestId', 'boxResumeRequestId']) {
    assert.equal(
      (await readIdleSnapshot(fixture({ rows: [{ ...row, ctx: { ...row.ctx, [field]: null } }] })))
        .free,
      false,
    )
  }
  assert.equal((await readIdleSnapshot(fixture({ rows: [{ ...row, ctx: {} }] }))).free, false)
})

test('two fresh idle snapshots are required after work that starts during the build', async () => {
  let time = 0
  let reads = 0
  const samples = [false, true, false, true, true]
  await waitForIdle(
    async () => ({ free: samples[reads++]! }),
    async (ms) => {
      time += ms
    },
    () => time,
  )
  assert.equal(reads, 5)
  assert.equal(time, 60_000)
  let activated = false
  time = 0
  await assert.rejects(async () => {
    await waitForIdle(
      async () => ({ free: false }),
      async (ms) => {
        time += ms
      },
      () => time,
    )
    activated = true
  }, /timeout/)
  assert.equal(activated, false)
  await assert.rejects(
    waitForIdle(async () => {
      throw new Error('read failed')
    }),
  )
})

test('waitForCommercialCutoverIdle renews fence during wait, holds fence on success until takeover, and releases on failure', async () => {
  const events: string[] = []
  let time = 0
  await waitForCommercialCutoverIdle({
    fenceTtlMs: 12_000,
    engageCutoverFence: async () => {
      events.push('engage')
    },
    renewCutoverFence: async () => {
      events.push(`renew@${time}`)
    },
    verifyCutoverFence: async () => {
      events.push(`verify@${time}`)
    },
    releaseCutoverFence: async () => {
      events.push('release')
    },
    read: async () => {
      events.push(`read@${time}`)
      return { free: true }
    },
    sleep: async (ms) => {
      time += ms
    },
    now: () => time,
  })
  // Fence MUST stay held after the two idle snapshots pass (no 'release' on success!)
  assert.equal(events.includes('release'), false)
  assert.equal(events[0], 'engage')
  assert.ok(
    events.filter((e) => e.startsWith('renew@')).length >= 4,
    `expected mid-sleep & final renewals, got ${events.join(',')}`,
  )
  assert.equal(events.at(-1), 'verify@15000')

  const failEvents: string[] = []
  await assert.rejects(
    waitForCommercialCutoverIdle({
      engageCutoverFence: async () => {
        failEvents.push('engage')
      },
      releaseCutoverFence: async () => {
        failEvents.push('release')
      },
      read: async () => {
        failEvents.push('read')
        throw new Error('boom')
      },
    }),
    /boom/,
  )
  assert.deepEqual(failEvents, ['engage', 'read', 'release'])
})

test('real private-port cutover fence + CLI/bash chain blocks admissions after final snapshot, protects other owners, and auto-expires on vanished controller', async () => {
  const secret = 'egress-secret-ordinary-cutover-b4'
  let frozenNow: number | undefined
  const tracker = createCutoverInFlightTracker({ now: () => frozenNow ?? Date.now() })
  const verifySecret = (presented: string, expected: string) => {
    const a = Buffer.from(presented, 'utf8')
    const b = Buffer.from(expected, 'utf8')
    return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
  }

  const server: Server = createServer((req, res) => {
    if (
      handleCutoverControlRequest(req, res, {
        slot: 'A',
        secret,
        verifySecret,
        tracker,
        getLeadership: () => ({ state: 'leader', slot: 'A', epoch: 1, generation: 1 }) as never,
        getControlListener: () =>
          ({ status: () => ({ vipBound: true }), isVipOwner: () => true }) as never,
      })
    ) {
      return
    }
    if (req.method === 'POST' && req.url === '/simulated-non-survivable-turn') {
      if (rejectIfCutoverFencing(res, tracker)) {
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: true, admitted: true }))
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const controlBaseUrl = `http://127.0.0.1:${addr.port}`

  try {
    // 1. Real fence client + waitForCommercialCutoverIdle with finite TTL shorter than total drain time
    const ownerId = 'deploy-ordinary-test:gen-7'
    const fenceClient = createPrivateSlotCutoverFenceClient({
      slot: 'A',
      ownerId,
      secret,
      ttlMs: 1_200,
      controlBaseUrl,
    })
    await fenceClient.negotiateCapabilities()

    const samples = [false, true, true]
    let idx = 0
    await waitForCommercialCutoverIdle({
      keepFenceOnSuccess: true,
      fenceTtlMs: fenceClient.ttlMs,
      pollIntervalMs: 750,
      timeoutMs: 10_000,
      engageCutoverFence: () => fenceClient.acquireOrRenew(),
      renewCutoverFence: () => fenceClient.acquireOrRenew(),
      verifyCutoverFence: () => fenceClient.verifyActive(),
      releaseCutoverFence: () => fenceClient.releaseOwned(),
      read: async () => ({ free: samples[idx++] ?? true }),
    })
    // Total wait was 2 * 750ms = 1,500ms > 1,200ms single TTL: auto-renewal kept it alive,
    // AND after the final idle snapshot passed (before new service takeover), fence is STILL ACTIVE!
    assert.equal(tracker.isFencing(), true)
    assert.equal(tracker.getFenceState().ownerId, ownerId)

    const blockedRes = await fetch(`${controlBaseUrl}/simulated-non-survivable-turn`, {
      method: 'POST',
    })
    assert.equal(blockedRes.status, 503)
    const blockedBody = (await blockedRes.json()) as { ok: boolean; error?: string }
    assert.equal(blockedBody.error, CUTOVER_FENCING_ERROR_CODE)

    // 2. Real CLI pre-flip ownership verification & renewal succeeds for our ownerId, rejects wrong owner
    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      OC_EGRESS_SECRET: secret,
      OC_V5_CUTOVER_CONTROL_BASE_URL: controlBaseUrl,
      OC_V5_ORDINARY_CUTOVER_FENCE_TTL_MS: '2000',
    }
    await runCommercialCutoverIdleCli(['--verify-renew-fence', 'A', ownerId, '2000'], cliEnv)
    await assert.rejects(
      runCommercialCutoverIdleCli(
        ['--verify-renew-fence', 'A', 'intruder-owner:gen-8', '2000'],
        cliEnv,
      ),
      /owner lost|conflict/i,
    )
    assert.equal(tracker.isFencing(), true)
    assert.equal(tracker.getFenceState().ownerId, ownerId)

    // 3. Real bash wrapper (`scripts/lib/v5-commercial-cutover-idle.sh`) end-to-end check:
    //    - when the remote idle check exits 0, fence stays active blocking admissions before takeover;
    //    - when the remote idle check fails, wrapper releases ONLY its own ownerId!
    const tmp = mkdtempSync(path.join(tmpdir(), 'ocv5-b4-cutover-sh-'))
    try {
      const envFile = path.join(tmp, 'commercial.env')
      writeFileSync(
        envFile,
        `OC_EGRESS_SECRET=${secret}\nOC_V5_CUTOVER_CONTROL_BASE_URL=${controlBaseUrl}\n`,
        { mode: 0o600 },
      )
      const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
      const fakeRel = path.join(tmp, 'release')
      mkdirSync(path.join(fakeRel, 'scripts/lib'), { recursive: true })
      writeFileSync(path.join(fakeRel, 'package.json'), '{"type":"module"}\n')
      if (
        existsSync(path.join(rootDir, 'node_modules')) &&
        !existsSync(path.join(fakeRel, 'node_modules'))
      ) {
        symlinkSync(path.join(rootDir, 'node_modules'), path.join(fakeRel, 'node_modules'))
      }
      // Fake remote commercialCutoverIdle.ts that uses the REAL createPrivateSlotCutoverFenceClient
      // against our live private-port server so we exercise the exact shell wrapper SSH protocol
      // without requiring a live PostgreSQL server or /proc systemd units.
      const realModulePath = path.join(rootDir, 'scripts/lib/commercialCutoverIdle.ts')
      writeFileSync(
        path.join(fakeRel, 'scripts/lib/commercialCutoverIdle.ts'),
        [
          `import { createPrivateSlotCutoverFenceClient, runCommercialCutoverIdleCli, waitForCommercialCutoverIdle } from ${JSON.stringify(realModulePath)};`,
          'async function runFakeRemote() {',
          '  const args = process.argv.slice(2);',
          "  if (args[0]?.startsWith('--')) {",
          '    await runCommercialCutoverIdleCli(args, process.env);',
          '  } else {',
          '    const ownerId = args[2] || process.env.OC_V5_CUTOVER_FENCE_OWNER_ID!;',
          "    const ttlMs = Number(process.env.OC_V5_ORDINARY_CUTOVER_FENCE_TTL_MS || '8000');",
          "    const client = createPrivateSlotCutoverFenceClient({ slot: 'A', ownerId, secret: process.env.OC_EGRESS_SECRET!, ttlMs });",
          '    await client.negotiateCapabilities();',
          '    await waitForCommercialCutoverIdle({',
          '      keepFenceOnSuccess: true,',
          '      fenceTtlMs: client.ttlMs,',
          '      pollIntervalMs: 50,',
          '      engageCutoverFence: () => client.acquireOrRenew(),',
          '      renewCutoverFence: () => client.acquireOrRenew(),',
          '      verifyCutoverFence: () => client.verifyActive(),',
          '      releaseCutoverFence: () => client.releaseOwned(),',
          '      read: async () => {',
          "        if (process.env.SIMULATE_IDLE_FAIL === '1') throw new Error('simulated snapshot failure');",
          '        return { free: true };',
          '      },',
          '    });',
          '  }',
          '}',
          'runFakeRemote().catch(err => { console.error(err); process.exitCode = 1; });',
        ].join('\n'),
      )
      const binDir = path.join(tmp, 'bin')
      mkdirSync(binDir, { recursive: true })
      const sshStub = path.join(binDir, 'ssh')
      writeFileSync(sshStub, '#!/usr/bin/env bash\nshift # drop host\nexec "$@"\n')
      chmodSync(sshStub, 0o755)
      const nodeStub = path.join(binDir, 'node')
      const hasNativeWsLinks =
        existsSync(path.join(rootDir, 'node_modules/tsx/package.json')) &&
        existsSync(path.join(rootDir, 'node_modules/@openclaude/kernel/package.json'))
      const wsHookPath = path.join(tmp, 'ws-resolve.mjs')
      if (!hasNativeWsLinks) {
        const hookCode = [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "import { pathToFileURL } from 'node:url';",
          `const WT = ${JSON.stringify(rootDir)};`,
          "const OPT_NM = '/opt/openclaude/node_modules';",
          'export async function resolve(specifier, context, nextResolve) {',
          "  if (specifier.startsWith('@openclaude/')) {",
          "    const pkgName = specifier.slice('@openclaude/'.length).split('/')[0];",
          '    const entry = path.join(WT, "packages", pkgName, "src/index.ts");',
          '    if (fs.existsSync(entry)) return nextResolve(pathToFileURL(entry).href, context);',
          '  }',
          '  try { return await nextResolve(specifier, context); } catch (e) {',
          "    if (!specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('node:') && !specifier.startsWith('file:')) {",
          "      return nextResolve(specifier, { ...context, parentURL: pathToFileURL(path.join(OPT_NM, '_anchor_.js')).href });",
          '    }',
          '    throw e;',
          '  }',
          '}',
        ].join('\n')
        writeFileSync(
          wsHookPath,
          [
            "import { register } from 'node:module';",
            "import { pathToFileURL } from 'node:url';",
            `register('data:text/javascript;base64,${Buffer.from(hookCode).toString('base64')}', pathToFileURL(${JSON.stringify(path.join(rootDir, 'package.json'))}));`,
          ].join('\n'),
        )
      }
      writeFileSync(
        nodeStub,
        hasNativeWsLinks
          ? `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} "$@"\n`
          : [
              '#!/usr/bin/env bash',
              'args=()',
              'for a in "$@"; do',
              '  [[ "$a" == "--import" || "$a" == "tsx" ]] && continue',
              '  args+=("$a")',
              'done',
              `exec ${JSON.stringify(process.execPath)} --import /opt/openclaude/node_modules/tsx/dist/loader.mjs --import ${JSON.stringify(wsHookPath)} "\${args[@]}"`,
            ].join('\n'),
      )
      chmodSync(nodeStub, 0o755)

      // First clear previous fence via owner CLI
      await runCommercialCutoverIdleCli(['--release-owned-fence', 'A', ownerId], cliEnv)
      assert.equal(tracker.isFencing(), false)

      const wrapperPath = path.join(rootDir, 'scripts/lib/v5-commercial-cutover-idle.sh')
      const runWrapperScript = (body: string, extraEnv: Record<string, string> = {}) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>(
          (resolve, reject) => {
            const child = spawn(
              'bash',
              [
                '-c',
                [
                  'set -Eeuo pipefail',
                  `source ${JSON.stringify(wrapperPath)}`,
                  'DRY=0',
                  'KL_HOST=local-stub',
                  `BUILT_RELEASE=${JSON.stringify(fakeRel)}`,
                  `V5_ENV=${JSON.stringify(envFile)}`,
                  'ACTIVE_SLOT=A',
                  'MUTATION_DEPLOY_ID=dep-b4-shell',
                  'assert_mutation_lease_alive() { return 0; }',
                  'egress_running_cwd() { echo "/opt/openclaude/openclaude-v5-releases/rel-abcdef0-20261209-120000"; }',
                  body,
                ].join('\n'),
              ],
              {
                env: {
                  ...process.env,
                  PATH: `${binDir}:/opt/openclaude/node_modules/.bin:${process.env.PATH}`,
                  NODE_PATH: `/opt/openclaude/node_modules:${path.join(rootDir, 'node_modules')}`,
                  OC_V5_ORDINARY_CUTOVER_FENCE_TTL_MS: '30000',
                  ...extraEnv,
                },
                stdio: ['ignore', 'pipe', 'pipe'],
              },
            )
            let stdout = ''
            let stderr = ''
            child.stdout.on('data', (chunk) => {
              stdout += String(chunk)
            })
            child.stderr.on('data', (chunk) => {
              stderr += String(chunk)
            })
            child.on('error', reject)
            child.on('close', (status) => resolve({ status, stdout, stderr }))
          },
        )

      // 3a. Normal bash call: after `commercial_wait_for_cutover_idle` succeeds, fence stays ACTIVE!
      const okRun = await runWrapperScript(
        'commercial_wait_for_cutover_idle "/opt/openclaude/openclaude-v5-releases/rel-1234567-20261209-110000"\ncommercial_verify_and_renew_cutover_fence "$ACTIVE_SLOT" "$CUTOVER_FENCE_OWNER_ID"',
      )
      assert.equal(okRun.status, 0, `${okRun.stdout}\n${okRun.stderr}`)
      assert.equal(
        tracker.isFencing(),
        true,
        'fence must remain active after shell wait returns and before takeover',
      )
      assert.equal(tracker.getFenceState().ownerId, 'ordinary-dep-b4-shell:slot-A')
      const stillBlocked = await fetch(`${controlBaseUrl}/simulated-non-survivable-turn`, {
        method: 'POST',
      })
      assert.equal(stillBlocked.status, 503)

      // Release after simulated takeover
      const relRun = await runWrapperScript(
        'CUTOVER_FENCE_OWNER_ID="ordinary-dep-b4-shell:slot-A"\ncommercial_release_owned_cutover_fence A "$CUTOVER_FENCE_OWNER_ID"',
      )
      assert.equal(relRun.status, 0, `${relRun.stdout}\n${relRun.stderr}`)
      assert.equal(tracker.isFencing(), false)

      // 3b. Failed bash call: releases its own ownerId immediately on abort
      const failRun = await runWrapperScript(
        'commercial_wait_for_cutover_idle "/opt/openclaude/openclaude-v5-releases/rel-1234567-20261209-110000"',
        { SIMULATE_IDLE_FAIL: '1' },
      )
      assert.notEqual(failRun.status, 0)
      assert.equal(tracker.isFencing(), false, 'failed cutover wait must release its owned fence')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    // 4. Owner isolation: our releaseOwned NEVER clobbers a fence owned by a newer deploy owner
    tracker.setFencing(true, { ownerId: 'newer-deploy-owner:gen-9', ttlMs: 10_000, force: true })
    const releaseAttempt = await fenceClient.releaseOwned()
    assert.deepEqual(releaseAttempt, { released: false, conflict: true })
    assert.equal(tracker.isFencing(), true)
    assert.equal(tracker.getFenceState().ownerId, 'newer-deploy-owner:gen-9')
    tracker.setFencing(false, { ownerId: 'newer-deploy-owner:gen-9' })

    // 5. Vanished deploy controller: finite TTL auto-expires and unblocks admissions automatically
    frozenNow = Date.now()
    const ephemeralClient = createPrivateSlotCutoverFenceClient({
      slot: 'A',
      ownerId: 'vanished-controller:gen-10',
      secret,
      ttlMs: 1_000,
      controlBaseUrl,
    })
    await ephemeralClient.acquireOrRenew()
    assert.equal(
      (await fetch(`${controlBaseUrl}/simulated-non-survivable-turn`, { method: 'POST' })).status,
      503,
    )
    frozenNow += 999
    assert.equal(tracker.isFencing(), true, 'the full lease must be honored')
    frozenNow += 1
    assert.equal(tracker.isFencing(), false)
    const unblockedRes = await fetch(`${controlBaseUrl}/simulated-non-survivable-turn`, {
      method: 'POST',
    })
    assert.equal(unblockedRes.status, 200)
  } finally {
    tracker.reset()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('official ordinary deploy checks after all builds and before live activation', () => {
  const source = readDeployV5SourceSync(fileURLToPath(new URL('../..', import.meta.url)))
  const deploy = source.match(/^deploy\(\) \{[\s\S]*?^\}/m)?.[0]
  assert.ok(deploy)
  const guard = deploy.indexOf('commercial_wait_for_cutover_idle "$kp_previous_release"')
  for (const build of ['build_release ||', 'build_runtime_release ||', 'sync_assets_to_pool "$BUILT_RELEASE"']) {
    const index = deploy.indexOf(build)
    assert.ok(index >= 0 && index < guard, `missing or misplaced before idle check: ${build}`)
  }
  assert.ok(guard < deploy.indexOf('begin_planned_maintenance deploy'))
  assert.ok(guard < deploy.indexOf('if activate_runtime_tuple'))
  assert.ok(guard < deploy.indexOf('if ! activate_release'))
  const wrapper = readFileSync(
    new URL('../lib/v5-commercial-cutover-idle.sh', import.meta.url),
    'utf8',
  )
  assert.match(wrapper, /assert_mutation_lease_alive 'commercial-idle-before'/)
  assert.match(wrapper, /assert_mutation_lease_alive 'commercial-idle-after'/)
  assert.doesNotMatch(wrapper, /allow-inflight|systemctl|kill /)
})

test('legacy npx egress accepts only its actual listening descendant and exact source', () => {
  const tree = new Map([
    [12, { parent: 1, cwd: '/release' }],
    [13, { parent: 12, cwd: '/release' }],
    [20, { parent: 1, cwd: '/release' }],
    [21, { parent: 12, cwd: '/other' }],
  ])
  const info = (pid: number) => {
    const p = tree.get(pid)
    assert.ok(p)
    return p
  }
  assert.equal(verifyListeners('users:(("node",pid=13,fd=4))', 12, '/release', info), '13')
  assert.equal(verifyListeners('users:(("node",pid=12,fd=4))', 12, '/release', info), '12')
  assert.equal(
    verifyListeners('users:(("node",pid=13,fd=3),("systemd",pid=1,fd=90))', 12, '/release', info),
    '13',
  )
  for (const text of ['', 'no owner', 'pid=20,', 'pid=21,', 'users:(("systemd",pid=1,fd=90))']) {
    assert.throws(() => verifyListeners(text, 12, '/release', info))
  }
})

test('ordinary direct activation rechecks idle after its own asset synchronization', () => {
  const source = readDeployV5SourceSync(fileURLToPath(new URL('../..', import.meta.url)))
  const activate = source.match(/^activate_release\(\) \{[\s\S]*?^\}/m)![0]
  const guard = activate.indexOf('commercial_wait_for_cutover_idle "$prev"')
  assert.ok(guard > activate.indexOf('sync_assets_to_pool "$reldir"'))
  assert.ok(guard < activate.indexOf('prepare_direct_turn_timeline_activation'))
  assert.ok(guard < activate.indexOf('systemctl restart'))
  assert.match(source, /if ! activate_release "\$BUILT_RELEASE" --wait-user-idle; then/)
})

test('B4 lease generation continuity: TTL expiry gap after 2nd snapshot discards stale idle proof and blocks until slipped-in work drains', async () => {
  let clockMs = 1_000_000
  const secret = 'b4-epoch-continuity-secret'
  const tracker = createCutoverInFlightTracker({
    now: () => clockMs,
    defaultFenceTtlMs: 1_000,
    onFenceExpired: () => {},
  })
  let activeDispatches = 0
  let releaseSlippedExternalApi: (() => void) | null = null
  const verifySecret = (presented: string, expected: string) => {
    const a = Buffer.from(presented, 'utf8')
    const b = Buffer.from(expected, 'utf8')
    return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
  }

  const server: Server = createServer((req, res) => {
    if (
      handleCutoverControlRequest(req, res, {
        slot: 'A',
        secret,
        verifySecret,
        tracker,
        getLeadership: () => ({ state: 'leader', slot: 'A', epoch: 1, generation: 1 }) as never,
        getControlListener: () =>
          ({ status: () => ({ vipBound: true }), isVipOwner: () => true }) as never,
      })
    ) {
      return
    }
    if (req.url === '/external-api') {
      if (rejectIfCutoverFencing(res, tracker)) return
      const release = tracker.begin('externalApi')
      releaseSlippedExternalApi = () => {
        release()
        activeDispatches = Math.max(0, activeDispatches - 1)
      }
      activeDispatches += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  const controlBaseUrl = `http://127.0.0.1:${port}`

  try {
    const client = createPrivateSlotCutoverFenceClient({
      slot: 'A',
      ownerId: 'ordinary-cutover:b4-gap-test',
      secret,
      ttlMs: 1_000,
      controlBaseUrl,
      now: () => clockMs,
    })
    await client.negotiateCapabilities()

    let snapshotReads = 0
    let gapInjected = false
    await waitForCommercialCutoverIdle({
      keepFenceOnSuccess: true,
      fenceTtlMs: 1_000,
      pollIntervalMs: 300,
      timeoutMs: 10_000,
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms
        // Once the slipped-in externalApi work finishes after 2 polls under epoch 2, let subsequent polls see free=true
        if (gapInjected && snapshotReads >= 4 && releaseSlippedExternalApi) {
          const rel = releaseSlippedExternalApi
          releaseSlippedExternalApi = null
          rel()
        }
      },
      engageCutoverFence: () => client.acquire(),
      renewCutoverFence: () => client.renew(),
      verifyCutoverFence: (opts) => client.verifyActive(opts),
      releaseCutoverFence: () => client.releaseOwned(),
      read: async () => {
        snapshotReads += 1
        const isFree = activeDispatches === 0
        // Exact B4 R2 counterexample: right after 2nd free snapshot completes, 1,100ms elapses (>1,000ms TTL)
        // and 1 non-survivable externalApi request enters during the unprotected expiry gap!
        if (!gapInjected && snapshotReads === 2) {
          gapInjected = true
          clockMs += 1_100
          const res = await fetch(`${controlBaseUrl}/external-api`, { method: 'POST' })
          assert.equal(res.status, 200, 'expired fence allowed externalApi work into gap')
          assert.equal(tracker.snapshot().nonSurvivableInFlight, 1)
        }
        return { free: isFree }
      },
    })

    // When waitForCommercialCutoverIdle finally resolves:
    // 1) It MUST have rejected epoch 1, re-acquired epoch 2, and waited for slipped-in work to finish + 2 fresh free snapshots!
    assert.ok(
      snapshotReads >= 5,
      `expected stale snapshots to be discarded and re-drained, got ${snapshotReads} reads`,
    )
    assert.equal(tracker.isFencing(), true)
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0)
    assert.equal(client.getHeldEpoch(), 2)
  } finally {
    tracker.reset()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
