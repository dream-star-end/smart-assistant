/**
 * Infinite-turn (>12h / >24h) credential & token sliding renewal contract for
 * Antigravity (broker hook/MCP tokens, CLI oauth-token file expiry, delegate-context
 * HMAC token) and Codex (`codexTurnExecution.ts` 4h delegate-context refresh).
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/antigravityInfiniteTurn.test.ts
 */
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'

import type { OpenClaudeConfig } from '@openclaude/storage'
import {
  DELEGATE_CONTEXT_TTL_MS,
  inspectConsultTurnToken,
  verifyDelegateContextToken,
} from '../delegateContext.js'
import {
  AntigravityAdapter,
  _internals as agyInternals,
} from '../engine/antigravityAdapter.js'
import {
  registerAntigravityBrokerHookProvider,
  type AntigravityBrokerHookBinding,
} from '../engine/antigravityBrokerHook.js'
import {
  ANTIGRAVITY_CLI_TOKEN_FILE_TTL_MS,
  antigravityCliTokenFileExpiry,
  cleanupAntigravityLaunch,
  projectAntigravityPlatform,
} from '../engine/antigravityPlatform.js'
import {
  createAntigravityTurnCredentialRefresher,
  tickAntigravityTurnCredentialKeepalive,
} from '../engine/antigravityTurnCredentials.js'
import {
  CODEX_DELEGATE_CONTEXT_REFRESH_INTERVAL_MS,
  _setCodexDelegateContextRefreshMsForTests,
  runTurn as runCodexTurn,
  type CodexTurnExecutionHost,
} from '../engine/codexTurnExecution.js'

const ROUTE_TOKEN = 'c'.repeat(64)
const TRACE_ID = 'd'.repeat(32)
const ROUTE = {
  baseUrl: `http://127.0.0.1:18789/internal/v5/antigravity-relay/route/${ROUTE_TOKEN}`,
  routeToken: ROUTE_TOKEN,
  accessToken: 'ya29.limited-placeholder-token',
  accessTokenExpiresAt: '2026-11-28T01:00:00.000Z',
  idToken: 'eyJhbGciOi.placeholder.sig',
}

async function withIsolatedHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(path.join(tmpdir(), 'oc-agy-infinite-'))
  const prevHome = process.env.OPENCLAUDE_HOME
  process.env.OPENCLAUDE_HOME = home
  try {
    await fn(home)
  } finally {
    if (prevHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
    else process.env.OPENCLAUDE_HOME = prevHome
    await rm(home, { recursive: true, force: true })
  }
}

describe('Antigravity infinite-turn credential refresher', () => {
  test('renews registered broker tokens, slides oauth-token expiry past 24h, and rotates delegate-context past 12h05m with 0600 atomic writes', async () => {
    await withIsolatedHome(async (home) => {
      const t0 = Date.parse('2026-11-28T00:00:00.000Z')
      let renewCount = 0
      let revokeCount = 0
      const unregister = registerAntigravityBrokerHookProvider((req) => ({
        brokerUrl: `http://127.0.0.1:${req.gatewayPort}`,
        hookToken: 'octh1.test-hook-token',
        mcpToken: 'octm1.test-mcp-token',
        leaseId: 'lease-inf-1',
        turnId: 'turn-inf-1',
        credDir: path.join(home, 'tool-broker-runtime', 'turn-creds'),
        renew: () => {
          renewCount += 1
          return true
        },
        revoke: () => {
          revokeCount += 1
        },
      }))

      try {
        const projection = projectAntigravityPlatform({
          credential: {
            accessToken: ROUTE.accessToken,
            accessTokenExpiresAt: ROUTE.accessTokenExpiresAt,
            idToken: ROUTE.idToken,
          },
          agentId: 'main',
          sessionKey: 'agent:main:webchat:dm:infinite-turn',
          traceId: TRACE_ID,
          gatewayPort: 18789,
          gatewayToken: 'gw-secret-token',
          delegationDepth: 1,
          hostBin: null,
        })

        const cliDir = path.join(projection.launchHome, '.gemini', 'antigravity-cli')
        const oauthPath = path.join(cliDir, 'antigravity-oauth-token')
        assert.ok(projection.delegateContextFile)
        assert.ok(projection.refreshTurnCredentials)

        const initialDelegateRaw = readFileSync(projection.delegateContextFile, 'utf8').trim()
        assert.ok(verifyDelegateContextToken(initialDelegateRaw, Date.now() + 60_000))
        assert.equal(
          verifyDelegateContextToken(initialDelegateRaw, Date.now() + DELEGATE_CONTEXT_TTL_MS + 60_000),
          null,
          'unrefreshed delegate-context expires after 12h05m',
        )

        // Advance to +13h (past 12h05m delegate-context TTL) and +30h (past 24h CLI oauth-token TTL).
        const t13h = t0 + 13 * 60 * 60_000
        await projection.refreshTurnCredentials(t13h)
        assert.equal(renewCount, 1, 'installAntigravityTurnHooks must wire registered brokerHook.renew')

        const delegateAt13h = readFileSync(projection.delegateContextFile, 'utf8').trim()
        assert.notEqual(delegateAt13h, initialDelegateRaw)
        const claims13h = verifyDelegateContextToken(delegateAt13h, t13h + 60 * 60_000)
        assert.ok(claims13h, 'refreshed delegate-context must verify cleanly past 13h')
        assert.equal(claims13h.agentId, 'main')
        assert.equal(claims13h.sessionKey, 'agent:main:webchat:dm:infinite-turn')
        assert.equal(claims13h.depth, 1)
        assert.equal(claims13h.traceId, TRACE_ID)

        const t30h = t0 + 30 * 60 * 60_000
        // Exercise the actual timer entry point without a route. The broker renews
        // synchronously, but a completed tick must include BOTH file rotations.
        await tickAntigravityTurnCredentialKeepalive(
          { interrupted: false, procClosed: false, credRenewAt: t13h, projection }, 60_000, t30h,
        )
        assert.equal(renewCount, 2)
        const expectedExpiry = antigravityCliTokenFileExpiry(ROUTE.accessTokenExpiresAt, t30h)
        assert.equal(projection.cliTokenFileExpiry, expectedExpiry)

        const oauthStat = lstatSync(oauthPath)
        assert.equal(oauthStat.isFile() && !oauthStat.isSymbolicLink(), true)
        assert.equal(oauthStat.mode & 0o777, 0o600, 'oauth token file must remain 0600')
        const delegateStat = lstatSync(projection.delegateContextFile)
        assert.equal(delegateStat.isFile() && !delegateStat.isSymbolicLink(), true)
        assert.equal(delegateStat.mode & 0o777, 0o600, 'delegate-context file must remain 0600')

        // No leftover temp files from atomic writes.
        assert.equal(readdirSync(cliDir).some((n) => n.includes('.tmp')), false)
        assert.equal(readdirSync(projection.launchHome).some((n) => n.includes('.tmp')), false)

        assert.equal(expectedExpiry, new Date(t30h + ANTIGRAVITY_CLI_TOKEN_FILE_TTL_MS).toISOString())
        const parsedOauth = JSON.parse(readFileSync(oauthPath, 'utf8')) as {
          token: { access_token: string; expiry: string; refresh_token: string }
          id_token?: string
        }
        assert.equal(parsedOauth.token.access_token, ROUTE.accessToken)
        assert.equal(parsedOauth.token.refresh_token, '')
        assert.equal(parsedOauth.token.expiry, expectedExpiry)
        assert.equal(parsedOauth.id_token, ROUTE.idToken)

        const delegateAt30h = readFileSync(projection.delegateContextFile, 'utf8').trim()
        assert.ok(verifyDelegateContextToken(delegateAt30h, t30h + 11 * 60 * 60_000))

        // Cleanup revokes tokens and deletes launchHome; post-cleanup refresh is a safe no-op and never recreates dirs.
        cleanupAntigravityLaunch(projection)
        assert.equal(revokeCount >= 1, true)
        assert.equal(existsSync(projection.launchHome), false)

        await projection.refreshTurnCredentials(t30h + 60 * 60_000)
        assert.equal(renewCount, 2, 'must not renew broker tokens after launch lease cleanup')
        assert.equal(existsSync(projection.launchHome), false, 'must never recreate cleaned launchHome')
      } finally {
        unregister()
      }
    })
  })

  test('supports advisor consultTurn v2 delegate tokens and ignores ENOENT if launchHome was removed externally', async () => {
    await withIsolatedHome(async (home) => {
      let explicitRenewCalls = 0
      const explicitHook: AntigravityBrokerHookBinding = {
        brokerUrl: 'http://127.0.0.1:18789',
        hookToken: 'octh1.explicit',
        mcpToken: 'octm1.explicit',
        credDir: path.join(home, 'creds'),
        renew: () => {
          explicitRenewCalls += 1
          return true
        },
      }
      const projection = projectAntigravityPlatform({
        credential: { accessToken: ROUTE.accessToken, accessTokenExpiresAt: ROUTE.accessTokenExpiresAt },
        agentId: 'advisor-parent',
        sessionKey: 'agent:advisor-parent:webchat:dm:adv',
        traceId: TRACE_ID,
        gatewayPort: 18789,
        gatewayToken: 'gw-tok',
        delegationDepth: 0,
        consultTurn: { turnKey: 'tk-42', turnIndex: 3, configVersion: 'cfg-v1' },
        hostBin: null,
        brokerHook: explicitHook,
      })
      try {
        const futureMs = Date.now() + 26 * 60 * 60_000
        await projection.refreshTurnCredentials?.(futureMs)
        assert.equal(explicitRenewCalls, 1)
        const inspected = inspectConsultTurnToken(
          readFileSync(projection.delegateContextFile!, 'utf8').trim(),
          futureMs + 60_000,
        )
        assert.ok(inspected?.hmacOk)
        assert.equal(inspected?.claims.turnKey, 'tk-42')
        assert.equal(inspected?.claims.turnIndex, 3)

        // Direct refresher against already-deleted directory ignores ENOENT and never recreates it.
        const ghostHome = path.join(home, 'removed-launch')
        const directRefresher = createAntigravityTurnCredentialRefresher({
          launchHome: ghostHome,
          cliDir: path.join(ghostHome, '.gemini', 'antigravity-cli'),
          credential: { accessToken: 'tok', accessTokenExpiresAt: ROUTE.accessTokenExpiresAt },
          delegateContextFile: path.join(ghostHome, 'delegate-context'),
          issueDelegateToken: () => 'should-not-write',
        })
        await directRefresher(futureMs)
        assert.equal(existsSync(ghostHome), false)
      } finally {
        cleanupAntigravityLaunch(projection)
      }
    })
  })

  test('AntigravityAdapter keepalive refreshes turn credentials across >24h simulated runtime (with and without routeToken)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-keepalive-inf-'))
    const streamFile = path.join(dir, 'stream.ndjson')
    const homeCaptureFile = path.join(dir, 'launch-home.txt')
    await writeFile(streamFile, '')
    const fakeCli = path.join(dir, 'fake-agy.cjs')
    await writeFile(
      fakeCli,
      `#!${process.execPath}
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(homeCaptureFile)}, process.env.HOME)
let offset = 0
const timer = setInterval(() => {
  const text = fs.readFileSync(${JSON.stringify(streamFile)}, 'utf8')
  if (text.length > offset) {
    const chunk = text.slice(offset)
    offset = text.length
    process.stdout.write(chunk)
  }
}, 10)
process.stdin.resume()
process.stdin.on('end', () => { clearInterval(timer); process.exit(0) })
`,
    )
    await chmod(fakeCli, 0o755)

    const realNow = Date.now
    let simulatedNow = Date.parse('2026-11-28T00:00:00.000Z')
    Date.now = () => simulatedNow

    const savedEnv = {
      OC_ANTIGRAVITY_CLI_BIN: process.env.OC_ANTIGRAVITY_CLI_BIN,
      OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME,
    }
    process.env.OC_ANTIGRAVITY_CLI_BIN = fakeCli
    process.env.OPENCLAUDE_HOME = path.join(dir, 'oc-home')

    let brokerRenewCount = 0
    const unregister = registerAntigravityBrokerHookProvider((req) => ({
      brokerUrl: `http://127.0.0.1:${req.gatewayPort}`,
      hookToken: 'octh1.live-keepalive',
      mcpToken: 'octm1.live-keepalive',
      credDir: path.join(dir, 'oc-home', 'tool-broker-runtime', 'turn-creds'),
      renew: () => {
        brokerRenewCount += 1
        return true
      },
    }))

    const refreshes = new EventEmitter()
    agyInternals.setTimingTestHooks({
      keepaliveMs: 15,
      onCredentialRefreshComplete: (tickAt) => { refreshes.emit('complete', tickAt) },
      routeRenewMs: 20,
      renewRoute: async () => 'ok',
      resultSettleMs: 10,
    })

    const adapter = new AntigravityAdapter({
      sessionKey: 'agent:main:webchat:dm:keepalive-inf',
      agentId: 'main',
      agentBaseDir: dir,
      config: {
        version: 1,
        gateway: { bind: '127.0.0.1', port: 18789, accessToken: 'gw-live-tok' },
        auth: { mode: 'subscription', claudeCodePath: '' },
        sessions: { dbPath: '' },
        defaults: { model: 'antigravity-gemini-3.8-flash' },
      } as unknown as OpenClaudeConfig,
      model: 'antigravity-gemini-3.8-flash',
      effortLevel: 'high',
    })
    adapter.setAntigravityRoute(ROUTE)

    try {
      const run = adapter.submitTurn({
        input: 'long running swarm turn',
        requestId: 'e'.repeat(32),
        traceId: TRACE_ID,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run.submitted

      for (let i = 0; i < 100 && !existsSync(homeCaptureFile); i++) {
        await new Promise((r) => setTimeout(r, 10))
      }
      const launchHome = readFileSync(homeCaptureFile, 'utf8').trim()
      assert.ok(launchHome)

      // Wait for this silent turn's actual tick, not a guessed disk latency or
      // the earlier OAuth rename. A missing tick must still fail the test.
      const delegatePath = path.join(launchHome, 'delegate-context')
      const initialDelegate = readFileSync(delegatePath, 'utf8').trim()
      const completed = once(refreshes, 'complete', { signal: AbortSignal.timeout(5_000) })
      simulatedNow += 26 * 60 * 60_000
      const [tickAt] = await completed
      assert.equal(tickAt, simulatedNow)

      assert.ok(brokerRenewCount >= 1, 'keepalive must renew broker tokens')
      const oauthRaw = JSON.parse(
        readFileSync(path.join(launchHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'),
      ) as { token: { expiry: string } }
      assert.ok(
        Date.parse(oauthRaw.token.expiry) >= simulatedNow + 23 * 60 * 60_000,
        `expected slid oauth expiry >= +23h from simulatedNow, got ${oauthRaw.token.expiry}`,
      )
      const checkAt = simulatedNow + 60 * 60_000
      assert.equal(verifyDelegateContextToken(initialDelegate, checkAt), null)
      const delegateRaw = readFileSync(delegatePath, 'utf8').trim()
      const renewed = verifyDelegateContextToken(delegateRaw, checkAt)
      assert.ok(renewed, 'keepalive must rotate the expired delegate-context')
      assert.equal(renewed.iat, tickAt)
      assert.equal(renewed.agentId, 'main')
      assert.equal(renewed.sessionKey, 'agent:main:webchat:dm:keepalive-inf')
      assert.equal(renewed.traceId, TRACE_ID)
      assert.equal(renewed.depth, 0)

      // Finish turn cleanly.
      await appendFile(
        streamFile,
        `${[
          { event: 'init', conversation_id: '11111111-2222-4333-8444-555555555555' },
          { event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE', step_index: 0 } },
          { event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', step_index: 1, text_delta: 'done' } },
          { event: 'result', result: { status: 'SUCCESS', response: 'done', conversation_id: '11111111-2222-4333-8444-555555555555' } },
        ].map((x) => JSON.stringify(x)).join('\n')}\n`,
      )
      const summary = await run.summary
      run.end()
      await adapter.waitForOutputDrain()
      assert.equal(summary?.isError, false)

      // Also verify routeToken-less state still refreshes via tickAntigravityTurnCredentialKeepalive.
      let noRouteRefreshes = 0
      const noRouteState = {
        interrupted: false,
        procClosed: false,
        credRenewAt: 1_000,
        projection: {
          refreshTurnCredentials: () => {
            noRouteRefreshes += 1
          },
        },
      }
      tickAntigravityTurnCredentialKeepalive(noRouteState, 60_000, 30_000)
      assert.equal(noRouteRefreshes, 0)
      tickAntigravityTurnCredentialKeepalive(noRouteState, 60_000, 61_000)
      assert.equal(noRouteRefreshes, 1)
    } finally {
      Date.now = realNow
      agyInternals.setTimingTestHooks(null)
      unregister()
      await adapter.shutdown()
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) Reflect.deleteProperty(process.env, k)
        else process.env[k] = v
      }
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Codex infinite-turn periodic delegate-context refresh', () => {
  test('refreshes delegateContext every 4h during an active runTurn and clears timer in finally', async () => {
    assert.equal(CODEX_DELEGATE_CONTEXT_REFRESH_INTERVAL_MS, 4 * 60 * 60_000)
    _setCodexDelegateContextRefreshMsForTests(15)
    try {
      const refreshTraces: Array<string | undefined> = []
      let resolveTurnCompleted!: (val: { status: string; durationMs: number }) => void
      const emitter = new EventEmitter()

      const host = Object.assign(emitter, {
        opts: { sessionKey: 'agent:codex:test', model: 'gpt-6.1-sol', traceId: TRACE_ID },
        proc: { pid: 4242, killed: false },
        threadId: 'thread-1',
        effortLevel: 'high',
        attached: true,
        initialized: true,
        initializedPayload: {},
        shuttingDown: false,
        staleProcGeneration: false,
        pendingStartInterrupt: false,
        activeTurnId: null,
        activeRequestId: undefined,
        forcedShutdownResultEmitted: false,
        currentTurnCompleter: null as CodexTurnExecutionHost['currentTurnCompleter'],
        currentAssistantBuf: 'ok',
        hasCurrentStructuredOutput: false,
        currentStructuredOutput: undefined,
        currentPlanDraft: '',
        conversationMode: 'default',
        priorTurnTotal: null,
        activeTurnTotal: null,
        currentTurnUsage: null,
        attemptHadObservableOutput: false,
        attemptHadToolOrPermission: false,
        attemptEmittedTerminal: false,
        pendingRetryAbort: null,
        retryBackoffProcGone: false,
        inflightItemHandlers: new Set<Promise<void>>(),
        emittedToolUseIds: new Set<string>(),
        reasoningItemState: new Map(),
        collabReceiverToSpawnId: new Map(),
        collabSpawnReceivers: new Map(),
        completedCollabSpawnResults: new Set<string>(),
        currentCollabAgentPolicy: undefined,
        pendingUserInputs: new Map(),
        queue: [],
        cachedOverrides: null,
        spawnedProviderSignature: null,
        remoteInstructions: null,
        _boundRepoBinding: null,
        _serviceTier: null,
        advisorReadOnly: false,
        spawnedAdvisorReadOnly: false,
        advisorReadOnlyConfig: undefined,
        nativeContext: {
          beginTurn: () => {},
          compactIfNeeded: async () => {},
        },
        outputDrainPromise: Promise.resolve(),
        recycleInflight: null,
        pendingConsultRespawn: false,
        syncedPlatformGoalSignature: null,
        syncedPlatformGoal: null,
        _preheatPromise: null,
        _preheatGeneration: 0,
        _unannouncedPreheatThread: false,
        _preheatedSignature: null,
        shutdown: async () => {},
        interrupt: () => false,
        ensureSpawned: async () => {},
        sendRequest: async (method: string) => {
          if (method === 'turn/start') {
            queueMicrotask(() => {
              resolveTurnCompleted = (val) => host.currentTurnCompleter?.resolve(val)
            })
            return { turn: { id: 'turn-1' } }
          }
          return {}
        },
        syncPlatformGoal: async () => {},
        refreshDelegateContext: (traceId?: string) => {
          refreshTraces.push(traceId)
        },
        settleAllPendingUserInputs: () => {},
        resetCallUsageAttribution: () => {},
        codexRouteSignature: () => 'null',
        preheatSignature: () => 'sig',
        _currentRepoSnapshot: () => null,
        _applyRepoBindingFromSnapshot: () => '/tmp',
        remoteResumeParams: () => ({}),
        _startNewThread: async () => {},
        resetAttemptState: () => {},
        verifyTurnServiceTier: async () => {},
        buildTurnStartParams: () => ({}),
        shouldRetryTurnStart: () => false,
        computeRetryDelayMs: () => 10,
        abortableDelay: async () => false,
        consumeActiveTurnUsage: () => null,
        activeAttemptUsageIsZero: () => true,
        _isZeroBreakdown: () => true,
        _consumeRateLimitsForEmit: () => undefined,
        emitResult: () => {},
        emitTurnStatus: () => {},
        emitRetryingStatus: () => {},
        classifyErrorClass: () => undefined,
        recycleProcKeepQueue: async () => {},
        classifyRunErrorCode: () => 'unknown' as const,
        runWithTurnTrace: async (_tid: string | null, _tr: string | undefined, fn: () => Promise<unknown>) => fn(),
        recycleAfterUserCancelled: async () => {},
      }) as unknown as CodexTurnExecutionHost

      const turnPromise = runCodexTurn.call(host, 'long codex turn', 'f'.repeat(32), undefined, undefined, TRACE_ID)
      const pollDeadline1 = Date.now() + 1500
      while (refreshTraces.length < 3 && Date.now() < pollDeadline1) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(
        refreshTraces.length >= 3,
        `expected initial + periodic refreshDelegateContext calls while active, got ${refreshTraces.length}`,
      )
      assert.ok(refreshTraces.every((t) => t === TRACE_ID))

      resolveTurnCompleted({ status: 'completed', durationMs: 55 })
      await turnPromise

      const countAtFinish = refreshTraces.length
      await new Promise((r) => setTimeout(r, 45))
      assert.equal(
        refreshTraces.length,
        countAtFinish,
        'runTurn finally block must clearInterval the periodic delegateContext timer',
      )
    } finally {
      _setCodexDelegateContextRefreshMsForTests(null)
    }
  })

  test('P1-4 & P1-3: writeCodexDelegateContext writes 0600 atomically preserving prior file on errors, and runTurn interval catches sync/async refresh errors without crashing', async () => {
    const { readdir, readFile } = await import('node:fs/promises')
    const { writeCodexDelegateContext } = await import('../engine/codexDelegateContext.js')
    const { hashConsultTurnToken } = await import('../delegateContext.js')
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-codex-atomic-dc-'))
    const ctxFile = path.join(dir, 'delegate-context')

    try {
      // 1. Initial consult v2 write + rotated consult v2 write preserve initial receipt!
      const tok0 = await writeCodexDelegateContext({
        file: ctxFile,
        agentId: 'main',
        sessionKey: 'agent:main:webchat:dm:codex-p14',
        depth: 0,
        traceId: TRACE_ID,
        consultTurn: { turnKey: 'tk-codex-1', turnIndex: 1, configVersion: 'cv-1' },
      })
      assert.ok(tok0)
      const receipt0 = hashConsultTurnToken(tok0)
      const tok1 = await writeCodexDelegateContext({
        file: ctxFile,
        agentId: 'main',
        sessionKey: 'agent:main:webchat:dm:codex-p14',
        depth: 0,
        traceId: TRACE_ID,
        consultTurn: { turnKey: 'tk-codex-1', turnIndex: 1, configVersion: 'cv-1', receipt: receipt0 },
      })
      assert.ok(tok1)
      assert.equal(inspectConsultTurnToken(tok1)?.claims.receipt, receipt0)
      const savedDiskContent = await readFile(ctxFile, 'utf8')
      assert.equal(savedDiskContent, `${tok1}\n`)

      // 2. Simulate disk/permission failure (`0o500` dir on non-root, or target replaced by subdir -> EISDIR on rename):
      //    previous file or directory state must not leave `.tmp` files behind.
      const subTarget = path.join(dir, 'dir-collision')
      await mkdir(subTarget, { recursive: true })
      await assert.rejects(
        writeCodexDelegateContext({
          file: subTarget,
          agentId: 'main',
          sessionKey: 'agent:main:webchat:dm:codex-p14',
          depth: 0,
        }),
      )
      await chmod(dir, 0o500)
      const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
      if (!isRoot) {
        await assert.rejects(
          writeCodexDelegateContext({
            file: ctxFile,
            agentId: 'main',
            sessionKey: 'agent:main:webchat:dm:codex-p14',
            depth: 0,
          }),
        )
        assert.equal(await readFile(ctxFile, 'utf8'), savedDiskContent, 'failed atomic write must preserve prior valid delegate-context')
      }
      await chmod(dir, 0o700)
      const leftovers = (await readdir(dir)).filter((n) => n.endsWith('.tmp'))
      assert.deepEqual(leftovers, [], 'failed atomic write must clean up temp files')

      // Missing parent directory rejects cleanly without recreating parent dir
      const missingFile = path.join(dir, 'gone-subdir', 'delegate-context')
      await assert.rejects(
        writeCodexDelegateContext({
          file: missingFile,
          agentId: 'main',
          sessionKey: 'agent:main:webchat:dm:codex-p14',
          depth: 0,
        }),
        /parent directory unavailable/,
      )

      // 3. Periodic interval inside `runTurn` swallows both sync throws & async rejections without uncaughtException!
      _setCodexDelegateContextRefreshMsForTests(15)
      let callCount = 0
      let resolveTurnCompleted!: (val: { status: string; durationMs: number }) => void
      const host = Object.assign(new EventEmitter(), {
        opts: { sessionKey: 'agent:codex:p14', model: 'gpt-6.1-sol', traceId: TRACE_ID, remote: false },
        proc: { pid: 4343, killed: false },
        initialized: true,
        staleProcGeneration: false,
        attached: true,
        threadId: 'thread-p14',
        activeTurnId: null as string | null,
        activeRequestId: undefined as string | undefined,
        advisorReadOnly: false,
        spawnedAdvisorReadOnly: false,
        spawnedProviderSignature: 'null',
        currentCollabAgentPolicy: undefined,
        currentTurnCompleter: null as { resolve: (v: unknown) => void; reject: (e: Error) => void } | null,
        forcedShutdownResultEmitted: false,
        attemptHadObservableOutput: false,
        attemptHadToolOrPermission: false,
        attemptEmittedTerminal: false,
        currentAssistantBuf: 'ok',
        hasCurrentStructuredOutput: false,
        currentStructuredOutput: undefined,
        currentPlanDraft: '',
        conversationMode: 'default',
        priorTurnTotal: null,
        activeTurnTotal: null,
        currentTurnUsage: null,
        pendingRetryAbort: null,
        retryBackoffProcGone: false,
        inflightItemHandlers: new Set<Promise<void>>(),
        emittedToolUseIds: new Set<string>(),
        reasoningItemState: new Map(),
        collabReceiverToSpawnId: new Map(),
        collabSpawnReceivers: new Map(),
        completedCollabSpawnResults: new Set<string>(),
        nativeContext: {
          beginTurn: () => {},
          compactIfNeeded: async () => {},
        },
        pendingUserInputs: new Map(),
        queue: [],
        shuttingDown: false,
        cachedOverrides: null,
        _serviceTier: null,
        _boundRepoBinding: null,
        outputDrainPromise: Promise.resolve(),
        recycleInflight: null,
        pendingConsultRespawn: false,
        syncedPlatformGoalSignature: null,
        syncedPlatformGoal: null,
        _preheatPromise: null,
        _preheatGeneration: 0,
        _unannouncedPreheatThread: false,
        _preheatedSignature: null,
        shutdown: async () => {},
        interrupt: () => false,
        ensureSpawned: async () => {},
        sendRequest: async (method: string) => {
          if (method === 'turn/start') {
            queueMicrotask(() => {
              resolveTurnCompleted = (val) => host.currentTurnCompleter?.resolve(val)
            })
            return { turn: { id: 'turn-p14' } }
          }
          return {}
        },
        syncPlatformGoal: async () => {},
        refreshDelegateContext: async () => {
          callCount += 1
          if (callCount % 2 === 0) throw new Error('ENOSPC: no space left on device')
        },
        settleAllPendingUserInputs: () => {},
        resetCallUsageAttribution: () => {},
        codexRouteSignature: () => 'null',
        preheatSignature: () => 'sig',
        _currentRepoSnapshot: () => null,
        _applyRepoBindingFromSnapshot: () => '/tmp',
        remoteResumeParams: () => ({}),
        _startNewThread: async () => {},
        resetAttemptState: () => {},
        verifyTurnServiceTier: async () => {},
        buildTurnStartParams: () => ({}),
        shouldRetryTurnStart: () => false,
        computeRetryDelayMs: () => 10,
        abortableDelay: async () => false,
        consumeActiveTurnUsage: () => null,
        activeAttemptUsageIsZero: () => true,
        _isZeroBreakdown: () => true,
        _consumeRateLimitsForEmit: () => undefined,
        emitResult: () => {},
        emitTurnStatus: () => {},
        emitRetryingStatus: () => {},
        classifyErrorClass: () => undefined,
        recycleProcKeepQueue: async () => {},
        classifyRunErrorCode: () => 'unknown' as const,
        runWithTurnTrace: async (_tid: string | null, _tr: string | undefined, fn: () => Promise<unknown>) => fn(),
        recycleAfterUserCancelled: async () => {},
      }) as unknown as CodexTurnExecutionHost

      const turnPromise = runCodexTurn.call(host, 'resilient codex turn', 'e'.repeat(32), undefined, undefined, TRACE_ID)
      const pollDeadline2 = Date.now() + 1500
      while (callCount < 3 && Date.now() < pollDeadline2) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(callCount >= 3, `expected interval to keep firing past ENOSPC errors, got ${callCount}`)
      resolveTurnCompleted({ status: 'completed', durationMs: 55 })
      await turnPromise

      // 4. Initial write failure MUST fail closed before `turn/start` (never launch with stale previous turn's delegate-context)!
      let turnStartCalledOnInitFail = false
      const initFailResults: Array<{ ok: boolean; error?: string }> = []
      const failInitHost = Object.assign(new EventEmitter(), {
        ...host,
        sendRequest: async (method: string) => {
          if (method === 'turn/start') turnStartCalledOnInitFail = true
          return {}
        },
        refreshDelegateContext: async () => {
          throw new Error('ENOSPC on initial turn delegate-context write')
        },
        emitResult: (res: { ok: boolean; error?: string }) => {
          initFailResults.push(res)
        },
      }) as unknown as CodexTurnExecutionHost
      await runCodexTurn.call(failInitHost, 'must fail closed', 'd'.repeat(32), undefined, undefined, TRACE_ID)
      assert.equal(turnStartCalledOnInitFail, false, 'turn/start must NEVER execute when initial delegate-context write fails')
      assert.equal(initFailResults.length, 1)
      assert.equal(initFailResults[0]?.ok, false)

      // 5. `await stop()` drains in-flight periodic refresh and `isActive` prevents late write from clobbering Turn 2's file!
      const { startTurnDelegateContextRefresh } = await import('../engine/codexTurnExecution.js')
      const keepLoopRef = setInterval(() => {}, 1000)
      try {
        let releaseSlowPeriodic!: () => void
        let periodicEntered = false
        const slowGate = new Promise<void>((r) => { releaseSlowPeriodic = r })
        let refreshSeq = 0
        const stopRefresh = await startTurnDelegateContextRefresh(
          {
            refreshDelegateContext: async (tr?: string, isActive?: () => boolean) => {
              const seq = ++refreshSeq
              if (seq >= 2) {
                periodicEntered = true
                await slowGate
              }
              await writeCodexDelegateContext({
                file: ctxFile,
                agentId: 'main',
                sessionKey: 'agent:main:webchat:dm:codex-p14',
                depth: 0,
                traceId: tr,
                isActive,
              })
            },
          },
          '1'.repeat(32),
        )
        const waitEnterDeadline = Date.now() + 1500
        while (!periodicEntered && Date.now() < waitEnterDeadline) {
          await new Promise((r) => setTimeout(r, 10))
        }
        assert.equal(periodicEntered, true, 'expected periodic refresh callback to enter')

        // Stop Turn 1 while its periodic refresh is paused at slowGate, write Turn 2's fresh token, then release slowGate:
        let stopSettled = false
        const stopPromise = stopRefresh().then(() => { stopSettled = true })
        await new Promise((r) => setTimeout(r, 15))
        assert.equal(stopSettled, false, 'stop() must await in-flight periodic refresh before resolving')

        const turn2Token = await writeCodexDelegateContext({
          file: ctxFile,
          agentId: 'main',
          sessionKey: 'agent:main:webchat:dm:codex-p14',
          depth: 0,
          traceId: '2'.repeat(32),
        })
        assert.ok(turn2Token)
        releaseSlowPeriodic()
        await stopPromise
        assert.equal(stopSettled, true)
        const finalOnDisk = (await readFile(ctxFile, 'utf8')).trim()
        assert.equal(
          verifyDelegateContextToken(finalOnDisk)?.traceId,
          '2'.repeat(32),
          'drained Turn 1 periodic write must check isActive() before rename and NEVER overwrite Turn 2 delegate-context',
        )
      } finally {
        clearInterval(keepLoopRef)
      }
    } finally {
      _setCodexDelegateContextRefreshMsForTests(null)
      await chmod(dir, 0o700).catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  })
})
