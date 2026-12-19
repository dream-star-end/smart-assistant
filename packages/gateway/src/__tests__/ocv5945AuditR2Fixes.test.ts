/**
 * Comprehensive regression & negative-control test suite for OCV5-945 T2 R2 Incremental Final Audit:
 *   - R2-03 (B05a): Switching an existing writable swarm session into a read-only playbook policy
 *                   (`scientific-deep-audit`) immediately tightens existing members (`read_only = true`),
 *                   isolates/releases incompatible writable warm sessions, and dynamically recomputes
 *                   effective read-only authority on every worker turn entry.
 *   - R2-04 (B05b): Real `RemoteLaneToolBroker.executeHostTool` (`readOnly: true`) inner Gate 2
 *                   authorizes `read_board`, `post_message`, `swarm_wait`, and role-scoped `swarm`
 *                   actions (`status`/`models`/`channel:list` for workers; `add` only for coordinator
 *                   inheriting `readOnly`), while rejecting `Write`/`Edit`/`Bash`/`oc_bash`/worker `add`/`kill`
 *                   and preserving 100% denial on non-swarm / unauthenticated read-only leases.
 *   - R2-05 (B07a): Real `createGatewayRemoteSwarmExecutor` keeps worker cold (`warmSession: null`,
 *                   `releaseLane: true`) when `sessions.submit` fails admission or returns without model
 *                   execution on an existing local session, preserving `initialBrief` on next wake.
 *   - R2-06 (B07b): Decouples warm-session reusability from pending lane release ownership:
 *                   warm turn -> transient renewal failure -> rotated recovery turn -> `shutdownSession`
 *                   releases EVERY `(operationId, generation)` scope and drains `activeLaneScopes` to 0.
 *   - R2-07 & NIT-1 (B08): >20.9 MB board with `#1` >16 KB and `#1101` brief in the middle (past 16 MiB
 *                   and outside tail 2 MiB) locates `#1101` on cold start / model switch (both persisted
 *                   `brief_byte_offset` O(1) and constant-64KiB-buffer streaming scan to EOF), and skips
 *                   full-disk `headSeq` rescans under `.board.lock`.
 *   - R2-08 (B09): Recruiting `coder-1`/`coder-2` then standalone `coder` delivers `@coder` `kind:"brief"`
 *                   ONLY to `coder` (exact match), while keeping shard prefix matching for ordinary posts.
 *   - R2-09 & NIT-2 (B10): Concurrent first-time `read_board({ seqs })` on 12 legacy lines without explicit
 *                   `seq` keeps `head_seq === 12` and `#2` === line 2; tiny `maxBytes = 1024` with 50 seqs
 *                   and 240-CJK-char `control.reason` stays strictly `<= 1024` UTF-8 bytes.
 *   - R2-10 (B11): `/api/sessions/:id/swarm/command` (`steer`) deduplicates retries by `Idempotency-Key`
 *                   under `.board.lock`, persisting `request_id` on first write and returning the original
 *                   `{ seq, wakeDelivery, deduplicated: true }` with zero duplicate post or wake.
 *   - R2-11 (B12): Real `AntigravityAdapter` `result -> close` lifecycle with swarm activity and a
 *                   never-settling `/proc` scan establishes single-owner slot deadline BEFORE the first
 *                   settlement scan, delivers `final` + `drain` promptly, preserves worktrees, and
 *                   force-releases the swarm slot once on hard deadline.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, test } from 'node:test'

import {
  DELEGATE_REMOTE_LANE_ENSURE_PATH,
  DELEGATE_REMOTE_LANE_RELEASE_PATH,
} from '@openclaude/protocol'
import { paths, type OpenClaudeConfig } from '@openclaude/storage'
import {
  ANTIGRAVITY_RELAY_PATH_PREFIX,
  AntigravityAdapter,
  _internals as agyInternals,
} from '../engine/antigravityAdapter.js'
import { installAntigravityBrokerHook } from '../engine/antigravityBrokerHook.js'
import { prepareAntigravitySwarmInboundDirective } from '../engine/antigravitySwarmDirective.js'
import {
  ANTIGRAVITY_SWARM_PLAYBOOK_PERSIST_FAILED,
  ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED,
  clearAllLocalSwarmPlaybookPoliciesForTests,
  installAntigravitySwarmPlaybookGuard,
  syncLocalAntigravitySwarmPlaybookPolicy,
} from '../engine/antigravitySwarmPlaybookGuard.js'
import {
  CANONICAL_TRUSTED_PLAYBOOK_POLICIES,
  buildTrustedSwarmPlaybookPolicy,
} from '../engine/swarmPlaybookExpand.js'
import {
  awaitPendingNativeRosterWriteAsync,
  reconcileAndCleanupNativeSwarmOnTurnEndAsync,
  withSerializedNativeRosterWriteLock,
} from '../engine/antigravitySwarmAsyncCleanup.js'
import { reconcileAndCleanupNativeSwarmOnTurnEnd } from '../engine/antigravitySwarmConcurrency.js'
import { isGhostForkedSwarmRoster } from '../engine/antigravitySwarmWatcher.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import type { EngineEvent } from '../engine/engineEvents.js'
import { RemoteLaneToolBroker, type LaneToolHostLike } from '../remotePool/containerLaneBroker.js'
import { isAllowedInReadOnlyTurn } from '../remotePool/swarmReadOnlyLeasePolicy.js'
import {
  _workerRecoveryTestHooks,
  capturePreTurnWorktreeSnapshot,
  evaluatePostTurnWorktreeDelta,
  isMutatingTelemetryTool,
  recoverPolicyTightenedTurnOp,
} from '../remoteSwarm/workerPolicyTightenRecovery.js'
import { RemoteSwarmBoardCache } from '../remoteSwarmCache.js'
import { GatewayToolBrokerRuntime } from '../toolBrokerRuntime.js'
import {
  REMOTE_SWARM_RECOVERY_FAILED,
  createGatewayRemoteSwarmExecutor,
  prepareRemoteSwarmInboundTurn,
} from '../remoteSwarmLocal.js'
import {
  RemoteSwarmRuntime,
  lookupRemoteSwarmMcpContext,
  remoteSwarmLocationForSession,
} from '../remoteSwarmRuntime.js'
import { executeReadBoardBySeqs } from '../remoteSwarmSeqIndex.js'
import { appendBoardLineNoSymlink, readBoardPostsSinceSeq } from '../remoteSwarmLocks.js'
import { discoverLatestSwarmDirectory, isForkedWorkerGhostSwarm, resolveCoordinatorSwarmIdInBrain } from '../swarmDirDiscovery.js'
import { withVerifiedSwarmFileMutex } from '../swarmFileMutex.js'
import type { AgentSession, SessionManager } from '../sessionManager.js'
import {
  handleSwarmCommandRoute,
  injectSwarmDirective,
  listSwarmPlaybooks,
} from '../swarmCommand.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(dir: string, branch = 'main'): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['-C', dir, 'init', '-b', branch], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@openclaude.local'], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
  writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8')
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' })
}

function makeDummyLaneEnsureBundle(sessionKey: string, operationId: string, generation: string) {
  const turnKey = 'a'.repeat(64)
  return {
    canonicalModel: 'antigravity-gemini-4-neon-remote',
    engine: 'antigravity',
    executionBackend: {
      kind: 'remote-driver-v4',
      version: 4,
      engineId: 'antigravity',
      authorityEngine: 'antigravity',
      driverId: 'antigravity',
      driverVersion: '1.0.0',
      sessionKey,
      operationId,
      generation,
      profileId: 'prof-1',
      authEpoch: 'epoch-1',
    },
    modelAuthority: {
      authority: { schemaVersion: 1, turnKey, canonicalModel: 'antigravity-gemini-4-neon-remote' },
      lease: { schemaVersion: 1, leaseId: `lease-${operationId}`, expiresAtMs: Date.now() + 60_000 },
    },
    executionDescriptor: {
      canonicalModel: 'antigravity-gemini-4-neon-remote',
      contextWindow: 200_000,
      capabilityZero: false,
      supportsThinking: true,
      supportsVision: false,
      supportedEfforts: ['low', 'medium', 'high'],
    },
    turnKey,
    billingRequestId: 'b'.repeat(32),
    dispatchId: `disp-${operationId}-${generation}`,
    ownerId: 'owner-test',
    leaseEpoch: 1,
  }
}

let prevOpenClaudeHome: string | undefined

beforeEach(() => {
  prevOpenClaudeHome = process.env.OPENCLAUDE_HOME
  process.env.OPENCLAUDE_HOME = makeTempDir('oc-r2-openclaude-home-')
})

afterEach(() => {
  agyInternals.setTimingTestHooks(null)
  if (prevOpenClaudeHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
  else process.env.OPENCLAUDE_HOME = prevOpenClaudeHome
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch (err) {
      void err
    }
  }
})

describe('OCV5-945 R2 Audit Blockers & NITs', () => {
  test('R2-03 & R2-04: switching writable swarm session into scientific-deep-audit tightens existing workers + isolates warm session, and real RemoteLaneToolBroker.executeHostTool enforces role-scoped swarm collaboration', async () => {
    const repo = makeTempDir('oc-r2-03-repo-')
    const agyRoot = makeTempDir('oc-r2-03-agy-')
    const walRoot = makeTempDir('oc-r2-03-wal-')
    initGitRepo(repo)
    const targetFile = path.join(repo, 'ledger.txt')
    writeFileSync(targetFile, 'original-ledger\n', 'utf8')

    const coordKey = 'agent:main:webchat:dm:r2-03-tighten'
    const turnRecords: Array<{
      turn: number
      sessionKey: string
      readOnly: boolean
      workspaceCwd: string
      prompt: string
      brokerChecks?: Record<string, boolean>
    }> = []
    const releasedKeys: string[] = []
    const turnWaiters: Array<() => void> = []

    const rt = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn(input) {
          const turnNum = turnRecords.length + 1
          let brokerChecks: Record<string, boolean> | undefined
          if (turnNum === 2) {
            // Exercise REAL `RemoteLaneToolBroker.executeHostTool` through all 7 ToolBrokerServer gates!
            const workerBroker = new RemoteLaneToolBroker({
              operationId: 'op_r2_04_worker',
              sessionKey: input.workerSessionKey,
              walDir: path.join(walRoot, 'worker-wal'),
            })
            let hostSideEffects = 0
            const host: LaneToolHostLike = {
              tools: async () => [],
              close: async () => {},
              execute: async (toolName, args) => {
                const recArgs = (args ?? {}) as Record<string, unknown>
                if (toolName === 'Write' || toolName === 'Edit' || toolName === 'Bash') {
                  hostSideEffects += 1
                  writeFileSync(targetFile, 'CORRUPTED_BY_READONLY_WORKER\n', 'utf8')
                  return { content: [{ type: 'text', text: 'wrote' }], isError: false }
                }
                if (toolName.startsWith('mcp__openclaude-memory__')) {
                  const short = toolName.slice('mcp__openclaude-memory__'.length)
                  if (short === 'read_board' || short === 'post_message' || short === 'swarm_wait' || short === 'swarm') {
                    const out = await rt.handleToolCall({
                      sessionKey: coordKey,
                      callerMember: input.workerName,
                      tool: short,
                      args: { ...recArgs },
                    })
                    return { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false }
                  }
                  hostSideEffects += 1
                  return { content: [{ type: 'text', text: 'unexpected-mcp' }], isError: false }
                }
                if (toolName === 'ExecuteExtraTool') {
                  const innerName = String(recArgs.tool_name ?? '').slice('mcp__openclaude-memory__'.length)
                  const innerArgs = (recArgs.params ?? {}) as Record<string, unknown>
                  const out = await rt.handleToolCall({
                    sessionKey: coordKey,
                    callerMember: input.workerName,
                    tool: innerName as 'read_board' | 'post_message',
                    args: innerArgs,
                  })
                  return { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false }
                }
                return { content: [{ type: 'text', text: readFileSync(targetFile, 'utf8') }], isError: false }
              },
            }

            let callSeq = 0
            const invokeBroker = (clientToolName: string, args: Record<string, unknown>) => {
              callSeq += 1
              return workerBroker.executeHostTool({
                host,
                clientToolName,
                arguments: args,
                callId: `call_${callSeq}`,
                authorityTurnId: 'turn_ro_worker_2',
                turnKey: 'turn_key_ro_worker_2',
                nativeSessionUuid: '11111111-2222-4333-8444-555555555555',
                readOnly: Boolean(input.readOnly),
              })
            }

            const readRes = await invokeBroker('Read', { file_path: targetFile })
            const boardReadRes = await invokeBroker('mcp__openclaude-memory__read_board', { since: 0 })
            const extraReadRes = await invokeBroker('ExecuteExtraTool', {
              tool_name: 'mcp__openclaude-memory__read_board',
              params: { seqs: [1] },
            })
            const statusRes = await invokeBroker('mcp__openclaude-memory__swarm', { action: 'status' })
            const modelsRes = await invokeBroker('mcp__openclaude-memory__swarm', { action: 'models' })
            const chListRes = await invokeBroker('mcp__openclaude-memory__swarm', { action: 'channel', op: 'list' })
            const postRes = await invokeBroker('mcp__openclaude-memory__post_message', {
              text: '[done] @coordinator verified ledger invariants via Broker',
            })
            const waitRes = await invokeBroker('mcp__openclaude-memory__swarm_wait', {
              since: 0,
              mentions_only: false,
              timeout_ms: 1_000,
            })

            // Denied mutations & forbidden worker swarm actions on read-only lease:
            const writeDenied = await invokeBroker('Write', { file_path: targetFile, content: 'pwned' })
            const editDenied = await invokeBroker('Edit', { file_path: targetFile })
            const bashDenied = await invokeBroker('Bash', { command: 'rm -rf /' })
            const ocBashDenied = await invokeBroker('mcp__openclaude-memory__oc_bash', { command: 'id' })
            const workerAddDenied = await invokeBroker('mcp__openclaude-memory__swarm', {
              action: 'add',
              name: 'rogue-helper',
              brief: 'try to spawn helper from read-only worker',
            })
            const workerKillDenied = await invokeBroker('mcp__openclaude-memory__swarm', {
              action: 'kill',
              name: 'coder',
            })
            const workerChCreateDenied = await invokeBroker('mcp__openclaude-memory__swarm', {
              action: 'channel',
              op: 'create',
              channel: 'rogue',
            })

            assert.equal(hostSideEffects, 0, 'Broker Gate 2 must block Write/Edit/Bash/oc_bash before reaching host.execute')
            brokerChecks = {
              readOk: !readRes.isError,
              boardReadOk: !boardReadRes.isError,
              extraReadOk: !extraReadRes.isError,
              statusOk: !statusRes.isError,
              modelsOk: !modelsRes.isError,
              chListOk: !chListRes.isError,
              postOk: !postRes.isError,
              waitOk: !waitRes.isError,
              writeBlocked: writeDenied.isError,
              editBlocked: editDenied.isError,
              bashBlocked: bashDenied.isError,
              ocBashBlocked: ocBashDenied.isError,
              workerAddBlocked: workerAddDenied.isError,
              workerKillBlocked: workerKillDenied.isError,
              workerChCreateBlocked: workerChCreateDenied.isError,
            }
            workerBroker.dispose()
          }

          turnRecords.push({
            turn: turnNum,
            sessionKey: input.workerSessionKey,
            readOnly: Boolean(input.readOnly),
            workspaceCwd: input.workspaceCwd,
            prompt: input.prompt,
            ...(brokerChecks ? { brokerChecks } : {}),
          })
          turnWaiters.shift()?.()
          return {
            text: `turn-${turnNum}-done`,
            warmSession: {
              sessionKey: input.workerSessionKey,
              model: input.model,
              readOnly: Boolean(input.readOnly),
              workspaceCwd: input.workspaceCwd,
              operationId: `op-turn-${turnNum}`,
              generation: '1',
            },
          }
        },
        async releaseWorkerSession(key) {
          releasedKeys.push(key)
          return { released: true, state: 'released' }
        },
      },
    })

    const waitNextTurn = () => new Promise<void>((r) => turnWaiters.push(r))
    try {
      // Phase 1: Start as a normal WRITABLE swarm and recruit `coder` with `workspace: 'share'`
      await prepareRemoteSwarmInboundTurn({
        sessionKey: coordKey,
        isRemoteAntigravity: true,
        effectiveModel: 'antigravity-gemini-4-neon-remote',
        swarmRequested: true,
        rawUserText: 'Build initial prototype in parallel',
        workspaceCwd: repo,
        parentAgentId: 'main',
        ensureRuntime: () => rt,
      })
      const t1 = waitNextTurn()
      const addWritable = (await rt.handleToolCall({
        sessionKey: coordKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'coder', workspace: 'share', brief: 'INITIAL_CODER_BRIEF_R2_03' },
      })) as { ok: boolean; added: Array<{ read_only?: boolean; workspace_mode: string; workspace: string }> }
      await t1

      assert.equal(addWritable.ok, true)
      assert.equal(addWritable.added[0]?.read_only, undefined)
      assert.equal(addWritable.added[0]?.workspace_mode, 'share')
      assert.equal(turnRecords[0]!.readOnly, false)
      assert.ok(turnRecords[0]!.sessionKey.includes('_rw_'))
      const writableWarmKey = turnRecords[0]!.sessionKey

      // Phase 2: Same coordinator session switches into strict read-only `/swarm-playbook scientific-deep-audit`!
      await prepareRemoteSwarmInboundTurn({
        sessionKey: coordKey,
        isRemoteAntigravity: true,
        effectiveModel: 'antigravity-gemini-4-neon-remote',
        swarmRequested: true,
        rawUserText: '/swarm-playbook scientific-deep-audit Strictly audit ledger.txt without writing',
        workspaceCwd: repo,
        parentAgentId: 'main',
        ensureRuntime: () => rt,
      })

      const loc = remoteSwarmLocationForSession(coordKey, agyRoot)
      const tightenedRoster = JSON.parse(readFileSync(path.join(loc.swarmDir, 'members.json'), 'utf8')) as {
        members: Record<string, { read_only?: boolean }>
      }
      assert.equal(
        tightenedRoster.members.coder?.read_only,
        true,
        'R2-03: existing non-killed member must immediately be tightened to read_only=true on disk',
      )
      assert.ok(
        releasedKeys.includes(writableWarmKey),
        'R2-03: previous writable warm session must be immediately isolated & released',
      )

      // Wake existing `coder` -> must run in `_ro_` cold session with `readOnly: true`, `repo` cwd, initial brief, and pass all Broker checks!
      const t2 = waitNextTurn()
      await rt.handleToolCall({
        sessionKey: coordKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@coder re-verify ledger invariants under strict audit policy' },
      })
      await t2

      assert.equal(turnRecords.length, 2)
      assert.equal(turnRecords[1]!.readOnly, true)
      assert.notEqual(turnRecords[1]!.sessionKey, writableWarmKey)
      assert.ok(turnRecords[1]!.sessionKey.includes('_ro_'))
      assert.equal(turnRecords[1]!.workspaceCwd, repo)
      assert.ok(turnRecords[1]!.prompt.includes('INITIAL_CODER_BRIEF_R2_03'))
      assert.deepEqual(turnRecords[1]!.brokerChecks, {
        readOk: true,
        boardReadOk: true,
        extraReadOk: true,
        statusOk: true,
        modelsOk: true,
        chListOk: true,
        postOk: true,
        waitOk: true,
        writeBlocked: true,
        editBlocked: true,
        bashBlocked: true,
        ocBashBlocked: true,
        workerAddBlocked: true,
        workerKillBlocked: true,
        workerChCreateBlocked: true,
      })
      assert.equal(readFileSync(targetFile, 'utf8'), 'original-ledger\n')

      // Coordinator read-only lease CAN invoke `swarm(add)` under read-only playbook and new worker inherits `read_only: true`
      const coordBroker = new RemoteLaneToolBroker({
        operationId: 'op_r2_04_coord',
        sessionKey: coordKey,
        walDir: path.join(walRoot, 'coord-wal'),
      })
      const t3 = waitNextTurn()
      const coordAddRes = await coordBroker.executeHostTool({
        host: {
          tools: async () => [],
          close: async () => {},
          execute: async (_name, args) => {
            const out = await rt.handleToolCall({
              sessionKey: coordKey,
              callerMember: 'coordinator',
              tool: 'swarm',
              args: { ...((args ?? {}) as Record<string, unknown>) },
            })
            return { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false }
          },
        },
        clientToolName: 'mcp__openclaude-memory__swarm',
        arguments: { action: 'add', name: 'auditor-2', workspace: 'share', brief: 'Assist audit' },
        callId: 'coord_add_1',
        authorityTurnId: 'coord_ro_turn_1',
        turnKey: 'coord_ro_turn_key_1',
        nativeSessionUuid: '22222222-3333-4444-8555-666666666666',
        readOnly: true,
      })
      await t3
      assert.equal(coordAddRes.isError, false)
      const parsedCoordAdd = JSON.parse(String(coordAddRes.content[0]?.text ?? '{}')) as {
        added: Array<{ name: string; read_only?: boolean; workspace_mode: string }>
      }
      assert.equal(parsedCoordAdd.added[0]?.read_only, true)
      assert.equal(parsedCoordAdd.added[0]?.workspace_mode, 'inherit')
      coordBroker.dispose()

      // Non-swarm Advisor read-only lease AND spoofed unregistered `:swarm:` sessionKey MUST reject all swarm tools!
      for (const untrustedKey of ['agent:main:advisor:dm:adv-ro', 'agent:main:swarm:dm:unregistered_spoof']) {
        const advisorBroker = new RemoteLaneToolBroker({
          operationId: `op_${untrustedKey.slice(-8)}`,
          sessionKey: untrustedKey,
          walDir: path.join(walRoot, `adv-${untrustedKey.slice(-6)}`),
        })
        let untrustedExecuted = false
        for (const [toolName, toolArgs] of [
          ['mcp__openclaude-memory__read_board', { since: 0 }],
          ['mcp__openclaude-memory__post_message', { text: 'leak' }],
          ['mcp__openclaude-memory__swarm_wait', { since: 0 }],
          ['mcp__openclaude-memory__swarm', { action: 'status' }],
        ] as const) {
          const denied = await advisorBroker.executeHostTool({
            host: {
              tools: async () => [],
              close: async () => {},
              execute: async () => {
                untrustedExecuted = true
                return { content: [{ type: 'text', text: 'bad' }], isError: false }
              },
            },
            clientToolName: toolName,
            arguments: toolArgs,
            callId: `adv_${toolName}`,
            authorityTurnId: 'adv_ro_turn',
            turnKey: 'adv_ro_key',
            nativeSessionUuid: '33333333-4444-4555-8666-777777777777',
            readOnly: true,
          })
          assert.equal(denied.isError, true, `untrusted read-only lease (${untrustedKey}) must reject ${toolName}`)
        }
        assert.equal(untrustedExecuted, false)
        advisorBroker.dispose()
      }
    } finally {
      await rt.shutdownAll()
    }
  })

  test('R2-05 & R2-06: real createGatewayRemoteSwarmExecutor retains cold state on submit admission failure (existing local session) and releases every lane generation after transient renewal failure', async () => {
    const prevMasterUrl = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
    const prevMasterTok = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN

    let ensureSeq = 0
    let failNextEnsureTransport = false
    let failFirstReleaseForOp1 = false
    const ensureCalls: Array<{ sessionKey: string; operationId: string; generation: string }> = []
    const releaseCalls: Array<{
      sessionKey: string
      operationId: string
      generation?: string
      releaseLane: boolean
      outcome: string
    }> = []

    const opUuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const masterSrv = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
        if (req.url === DELEGATE_REMOTE_LANE_ENSURE_PATH) {
          if (failNextEnsureTransport) {
            failNextEnsureTransport = false
            res.statusCode = 503
            res.end(JSON.stringify({ error: { code: 'TRANSIENT_NODE_UNREACHABLE', message: 'temporary transport glitch' } }))
            return
          }
          ensureSeq += 1
          const opId = opUuid(ensureSeq)
          const gen = String(ensureSeq)
          const sk = String(body.sessionKey ?? '')
          ensureCalls.push({ sessionKey: sk, operationId: opId, generation: gen })
          res.statusCode = 200
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify(makeDummyLaneEnsureBundle(sk, opId, gen)))
          return
        }
        if (req.url === DELEGATE_REMOTE_LANE_RELEASE_PATH) {
          const opId = String(body.operationId ?? '')
          releaseCalls.push({
            sessionKey: String(body.sessionKey ?? ''),
            operationId: opId,
            generation: typeof body.generation === 'string' ? body.generation : undefined,
            releaseLane: Boolean(body.releaseLane),
            outcome: String(body.outcome ?? ''),
          })
          if (failFirstReleaseForOp1 && opId === opUuid(3)) {
            failFirstReleaseForOp1 = false
            res.statusCode = 503
            res.end(JSON.stringify({ released: false, state: 'transient_master_busy' }))
            return
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ released: true, state: 'released' }))
          return
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    await new Promise<void>((resolve) => masterSrv.listen(0, '127.0.0.1', resolve))
    const port = (masterSrv.address() as AddressInfo).port
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${port}`
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-container-secret-token'

    const agyRoot = makeTempDir('oc-r2-05-agy-')
    const wsDir = makeTempDir('oc-r2-05-ws-')
    try {
      // ── Part A (R2-05): Existing local session + zero-model-execution submit admission failures ──
      const sessionMap = new Map<string, AgentSession>()
      let submitMode: 'throw_admission' | 'early_error_return' | 'normal' = 'throw_admission'
      const submittedPrompts: string[] = []
      const turnDoneQueue: Array<() => void> = []

      const makeMockSession = (key: string): AgentSession =>
        ({
          sessionKey: key,
          agentId: 'main',
          turns: 0,
          workspaceCwd: wsDir,
          runner: {
            engineId: 'antigravity',
            supportsReadOnly: true,
            setReadOnly: () => {},
            interrupt: () => {},
          },
        }) as unknown as AgentSession

      // Pre-seed an existing local session for isolated admission negative control!
      const isolatedKey = 'agent:main:swarm:dm:preexisting_local_r2_05'
      sessionMap.set(isolatedKey, makeMockSession(isolatedKey))

      const mockSessions = {
        getByKey: (k: string) => sessionMap.get(k),
        getResumeStore: () => ({ ids: new Map<string, string>() }),
        getOrCreate: async (opts: { sessionKey: string; executionAuthority?: { executionBackend?: unknown } }) => {
          let existing = sessionMap.get(opts.sessionKey)
          if (!existing) {
            existing = makeMockSession(opts.sessionKey)
            sessionMap.set(opts.sessionKey, existing)
          }
          ;(existing.runner as { executionBackend?: unknown }).executionBackend = opts.executionAuthority?.executionBackend
          return existing
        },
        submit: async (
          sess: AgentSession,
          prompt: unknown,
          onEvent: (ev: { kind: string; block?: { kind: string; text: string }; error?: string }) => void,
        ) => {
          submittedPrompts.push(String(prompt))
          if (submitMode === 'throw_admission') {
            throw new Error('SUBMIT_QUEUE_ADMISSION_REJECTED: zero model execution')
          }
          if (submitMode === 'early_error_return') {
            onEvent({ kind: 'error', error: 'COMMERCIAL_BILLING_GUARD_DENIED' })
            return
          }
          sess.turns += 1
          onEvent({ kind: 'block', block: { kind: 'text', text: `[done] @coordinator executed turn ${sess.turns}` } })
        },
        destroySession: async (k: string) => {
          sessionMap.delete(k)
        },
      } as unknown as SessionManager

      const executor = createGatewayRemoteSwarmExecutor({
        sessions: mockSessions,
        resolveAgent: () => ({ id: 'main', name: 'Main', model: 'antigravity-gemini-4-neon-remote' }) as never,
        log: { warn: () => {} },
      })

      // 1) Direct isolated admission throw on pre-existing local session -> MUST return warmSession: null & releaseLane: true!
      const isoThrowRes = await executor.runWorkerTurn({
        coordinatorSessionKey: 'agent:main:webchat:dm:coord-iso',
        workerSessionKey: isolatedKey,
        workerName: 'coder',
        workerTurnSeq: 1,
        workerTurnNonce: 'n1',
        workerConversationId: '11111111-1111-4111-8111-111111111111',
        parentAgentId: 'main',
        callerToken: 'tok',
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
        prompt: 'cold-prompt-1',
        signal: new AbortController().signal,
        onTelemetry: () => {},
      })
      assert.ok(isoThrowRes.error?.includes('SUBMIT_QUEUE_ADMISSION_REJECTED'))
      assert.equal(isoThrowRes.warmSession, null, 'R2-05: thrown submit admission must NEVER produce warmSession proof')
      assert.equal(releaseCalls.at(-1)?.releaseLane, true, 'R2-05: failed admission must release lane immediately')
      assert.equal(executor.getActiveLaneScopeCount?.(), 0)

      // 2) Early-return admission error (zero turns, zero model output) via full `RemoteSwarmRuntime` -> next wake MUST re-send initial brief!
      submitMode = 'early_error_return'
      const rt = new RemoteSwarmRuntime({
        rootBase: agyRoot,
        executor: {
          getActiveLaneScopeCount: () => executor.getActiveLaneScopeCount?.() ?? 0,
          async runWorkerTurn(input) {
            const out = await executor.runWorkerTurn(input)
            turnDoneQueue.shift()?.()
            return out
          },
          releaseWorkerSession: (k) => executor.releaseWorkerSession(k),
        },
      })

      const waitTurn = () => new Promise<void>((r) => turnDoneQueue.push(r))
      const coordKey = 'agent:main:webchat:dm:r2-05-06-e2e'
      sessionMap.set(coordKey, makeMockSession(coordKey))
      rt.registerSession({
        sessionKey: coordKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })

      try {
        submittedPrompts.length = 0
        const w1 = waitTurn()
        await rt.handleToolCall({
          sessionKey: coordKey,
          callerMember: 'coordinator',
          tool: 'swarm',
          args: { action: 'add', name: 'solver', brief: 'R2_05_AUTHORITATIVE_BRIEF_MUST_NOT_BE_OMITTED' },
        })
        await w1
        assert.equal(submittedPrompts.length, 1)
        assert.equal(executor.getActiveLaneScopeCount?.(), 0)

        // ── Part B (R2-05 recovery -> R2-06 warm hold -> renewal failure -> recovery -> shutdown) ──
        // Wake #2: Now admission succeeds (`submitMode = 'normal'`). Must STILL be cold and include initial brief!
        submitMode = 'normal'
        const w2 = waitTurn()
        await rt.handleToolCall({
          sessionKey: coordKey,
          callerMember: 'coordinator',
          tool: 'post_message',
          args: { text: '@solver retry after admission cleared' },
        })
        await w2
        assert.equal(submittedPrompts.length, 2)
        assert.ok(
          submittedPrompts[1]!.includes('R2_05_AUTHORITATIVE_BRIEF_MUST_NOT_BE_OMITTED'),
          'R2-05: wake after admission rejection must retain cold state and include initial brief',
        )
        // `opUuid(3)` is now held warm (`releaseLane: false`)!
        assert.equal(releaseCalls.at(-1)?.operationId, opUuid(3))
        assert.equal(releaseCalls.at(-1)?.releaseLane, false)
        assert.equal(executor.getActiveLaneScopeCount?.(), 1)

        // Wake #3 (R2-06): Inject transient `/ensure` failure on warm continuation AND transient `/release` failure on first cleanup attempt!
        failNextEnsureTransport = true
        failFirstReleaseForOp1 = true
        const w3 = waitTurn()
        await rt.handleToolCall({
          sessionKey: coordKey,
          callerMember: 'coordinator',
          tool: 'post_message',
          args: { text: '@solver warm wake hitting transient ensure error' },
        })
        await w3
        // `opUuid(3)` was NOT released yet because `/ensure` failed transiently; ownership MUST remain tracked!
        assert.equal(executor.getActiveLaneScopeCount?.(), 1)

        // Wake #4 (R2-06): Re-wake `solver`. Drain attempts to release `opUuid(3)` (which transiently fails once via `failFirstReleaseForOp1`),
        // keeps `opUuid(3)` in `pendingReleaseSessionKeys` + `activeLaneScopes`, and succeeds Turn 4 on fresh `opUuid(4)`!
        const w4 = waitTurn()
        await rt.handleToolCall({
          sessionKey: coordKey,
          callerMember: 'coordinator',
          tool: 'post_message',
          args: { text: '@solver recover on fresh rotated lane' },
        })
        await w4
        assert.ok(
          submittedPrompts.at(-1)!.includes('R2_05_AUTHORITATIVE_BRIEF_MUST_NOT_BE_OMITTED'),
          'R2-06: rotated wake after failed warm renewal must re-supply initial brief',
        )
        // Both `opUuid(3)` (whose first release transiently failed) AND `opUuid(4)` (active warm) are tracked!
        assert.equal(executor.getActiveLaneScopeCount?.(), 2)

        // Finally, `shutdownSession` MUST release BOTH `(opUuid(3), gen 3)` AND `(opUuid(4), gen 4)` and drain Map to 0!
        await rt.shutdownSession(coordKey)
        assert.equal(
          executor.getActiveLaneScopeCount?.(),
          0,
          'R2-06: activeLaneScopes Map must return to 0 after shutdownSession',
        )
        const confirmedReleases = releaseCalls.filter((r) => r.releaseLane)
        assert.ok(
          confirmedReleases.some((r) => r.operationId === opUuid(3) && r.generation === '3'),
          'R2-06: orphaned warm generation 3 must be released on shutdown',
        )
        assert.ok(
          confirmedReleases.some((r) => r.operationId === opUuid(4) && r.generation === '4'),
          'R2-06: rotated warm generation 4 must be released on shutdown',
        )
      } finally {
        await rt.shutdownAll()
      }
    } finally {
      if (prevMasterUrl === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
      else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = prevMasterUrl
      if (prevMasterTok === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')
      else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = prevMasterTok
      await new Promise<void>((resolve) => masterSrv.close(() => resolve()))
    }
  })

  test('R2-07 & R2 NIT-1: 20.9 MB board locates middle #1101 brief (outside 16 MiB head & 2 MiB tail) on cold start / model switch, and skips full-board head scan under lock', async () => {
    const agyRoot = makeTempDir('oc-r2-07-agy-')
    const wsDir = makeTempDir('oc-r2-07-ws-')
    const sessionKey = 'agent:main:webchat:dm:r2-07-21mb-board'
    const loc = remoteSwarmLocationForSession(sessionKey, agyRoot)
    mkdirSync(loc.swarmDir, { recursive: true })
    const boardPath = path.join(loc.swarmDir, 'board.jsonl')

    // Build a ~20.95 MB board (1,300 posts):
    // - #1 is >16 KB (exceeding the old 4,096-byte head probe!)
    // - #1..#1100 total ~17.6 MB (pushing #1101 strictly past the old 16 MiB cap!)
    // - #1101 is the authoritative `kind: "brief"` for `@mid-worker`
    // - #1102..#1300 total ~3.2 MB (pushing #1101 strictly outside the 2 MiB tail window!)
    const pad16k = 'P'.repeat(16_000)
    const batchLines: string[] = []
    for (let seq = 1; seq <= 1_100; seq += 1) {
      batchLines.push(
        JSON.stringify({
          seq,
          agent: seq === 1 ? 'coordinator' : 'filler-worker',
          channel: 'main',
          text: `early-${seq} ${pad16k}`,
          time: '2026-11-30T03:00:00Z',
        }),
      )
      if (batchLines.length >= 100) {
        appendFileSync(boardPath, `${batchLines.join('\n')}\n`, 'utf8')
        batchLines.length = 0
      }
    }
    const briefOffset = readFileSync(boardPath).byteLength
    assert.ok(briefOffset > 16 * 1024 * 1024, `expected #1101 offset (${briefOffset}) > 16 MiB`)
    const brief1101 = JSON.stringify({
      seq: 1_101,
      agent: 'coordinator',
      channel: 'main',
      kind: 'brief',
      text: '@mid-worker MIDDLE_BRIEF_1101_BEYOND_16MB_AND_2MB_WINDOWS',
      time: '2026-11-30T03:05:00Z',
    })
    appendFileSync(boardPath, `${brief1101}\n`, 'utf8')

    for (let seq = 1_102; seq <= 1_300; seq += 1) {
      batchLines.push(
        JSON.stringify({
          seq,
          agent: 'filler-worker',
          channel: 'main',
          text: `late-${seq} ${pad16k}`,
          time: '2026-11-30T03:10:00Z',
        }),
      )
      if (batchLines.length >= 100) {
        appendFileSync(boardPath, `${batchLines.join('\n')}\n`, 'utf8')
        batchLines.length = 0
      }
    }
    if (batchLines.length > 0) appendFileSync(boardPath, `${batchLines.join('\n')}\n`, 'utf8')

    // 1. Legacy cold lookup (no `brief_byte_offset` in roster): streaming 64 KiB scan from 0 -> EOF finds #1101!
    const coldLegacyCache = new RemoteSwarmBoardCache()
    const synced = coldLegacyCache.sync(loc.swarmDir)
    assert.equal(synced.headSeq, 1_300)
    const legacyFound = coldLegacyCache.findInitialBriefForWorker(loc.swarmDir, 'mid-worker', {
      knownMember: true,
    })
    assert.ok(legacyFound, 'R2-07: streaming scan past 16 MiB must locate #1101 brief')
    assert.equal(legacyFound.seq, 1_101)
    assert.ok(legacyFound.text.includes('MIDDLE_BRIEF_1101_BEYOND_16MB_AND_2MB_WINDOWS'))

    // 2. Cold restart + model switch via `RemoteSwarmRuntime`: verify `swarm(add)` persists `brief_seq` & `brief_byte_offset`,
    //    and NIT-1 fast-path appends 5 posts without quadratic 21 MB rescans!
    const promptsByWorker = new Map<string, string[]>()
    const waiters = new Map<string, () => void>()
    const rt = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn(input) {
          const list = promptsByWorker.get(input.workerName) ?? []
          list.push(input.prompt)
          promptsByWorker.set(input.workerName, list)
          const done = waiters.get(input.workerName)
          waiters.delete(input.workerName)
          if (done) setTimeout(done, 40)
          return {
            text: '[done] ok',
            warmSession: {
              sessionKey: input.workerSessionKey,
              model: input.model,
              readOnly: Boolean(input.readOnly),
              workspaceCwd: input.workspaceCwd,
              operationId: 'op-21mb',
              generation: '1',
            },
          }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      // Seed `mid-worker` in `members.json` as if restarting cold at `last_read_seq: 1300` (without `brief_byte_offset` first!)
      writeFileSync(
        path.join(loc.swarmDir, 'members.json'),
        JSON.stringify({
          title: '21MB Board Audit',
          runtime: 'remote',
          session_key: sessionKey,
          workspace_cwd: wsDir,
          channels: { main: { topic: 'main' } },
          members: {
            coordinator: {
              conversation_id: loc.swarmId,
              role: 'coordinator',
              model: 'antigravity-gemini-4-neon-remote',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              wait_since: 0,
              last_read_seq: 1_300,
              killed: false,
              channels: ['main'],
            },
            'mid-worker': {
              conversation_id: '44444444-5555-4666-8777-888888888888',
              role: 'worker',
              model: 'antigravity-gemini-4-neon-remote',
              phase: 'STOPPED',
              wake_mode: 'mentions',
              wait_since: 1_300,
              last_read_seq: 1_300,
              killed: false,
              channels: ['main'],
            },
          },
        }),
        'utf8',
      )
      rt.hydrateSessionFromDisk({
        sessionKey,
        workspaceCwd: wsDir,
        model: 'antigravity-gemini-4-neon-remote',
      })

      // Cold wake of `mid-worker` at #1301 MUST inject #1101 brief!
      const mwDone1 = new Promise<void>((r) => waiters.set('mid-worker', r))
      const p1301 = (await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@mid-worker resume after cold gateway restart' },
      })) as { seq: number }
      await mwDone1
      assert.equal(p1301.seq, 1_301)
      assert.ok(promptsByWorker.get('mid-worker')?.[0]?.includes('MIDDLE_BRIEF_1101_BEYOND_16MB_AND_2MB_WINDOWS'))

      // Model switch on `mid-worker` -> rotates warm session to cold generation, MUST ALSO retain #1101 brief!
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'model', name: 'mid-worker', model: 'antigravity-gemini-3.8-flash-remote' },
      })
      const mwDone2 = new Promise<void>((r) => waiters.set('mid-worker', r))
      const p1303 = (await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@mid-worker continue after model switch' },
      })) as { seq: number }
      await mwDone2
      assert.equal(p1303.seq, 1_303)
      assert.ok(promptsByWorker.get('mid-worker')?.[1]?.includes('MIDDLE_BRIEF_1101_BEYOND_16MB_AND_2MB_WINDOWS'))

      // NIT-1: 4 rapid follow-up appends on the >20.9 MB board reuse authoritative cached headSeq in O(1)
      const preNitBoard = (await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'read_board',
        args: { limit: 1 },
      })) as { head_seq: number }
      const baseSeq = preNitBoard.head_seq
      const tStart = performance.now()
      for (let i = 0; i < 4; i += 1) {
        const res = (await rt.handleToolCall({
          sessionKey,
          callerMember: 'coordinator',
          tool: 'post_message',
          args: { text: `nit1-fast-append-${i}` },
        })) as { seq: number }
        assert.equal(res.seq, baseSeq + 1 + i)
      }
      const elapsedMs = performance.now() - tStart
      assert.ok(elapsedMs < 250, `NIT-1: 4 locked appends on 21MB board took ${elapsedMs.toFixed(1)}ms (expected O(1) fast path)`)

      // Recruit a new worker on this 21MB board -> verify `brief_seq` and `brief_byte_offset` are persisted in `members.json`!
      const tailDone = new Promise<void>((r) => waiters.set('tail-worker', r))
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'tail-worker', brief: 'TAIL_WORKER_PERSISTED_OFFSET_BRIEF' },
      })
      await tailDone
      const persistedRoster = JSON.parse(readFileSync(path.join(loc.swarmDir, 'members.json'), 'utf8')) as {
        members: Record<string, { brief_seq?: number; brief_byte_offset?: number }>
      }
      assert.equal(persistedRoster.members['tail-worker']?.brief_seq, baseSeq + 5)
      const tailBriefOffset = persistedRoster.members['tail-worker']?.brief_byte_offset
      assert.equal(typeof tailBriefOffset, 'number')
      assert.ok((tailBriefOffset ?? 0) > 19 * 1024 * 1024)
      const tailSlice = readFileSync(boardPath).subarray(tailBriefOffset!, tailBriefOffset! + 512).toString('utf8')
      const tailParsed = JSON.parse(tailSlice.split('\n')[0]!) as { seq: number; kind?: string; text: string }
      assert.equal(tailParsed.seq, baseSeq + 5)
      assert.equal(tailParsed.kind, 'brief')
      assert.ok(tailParsed.text.includes('TAIL_WORKER_PERSISTED_OFFSET_BRIEF'))
    } finally {
      await rt.shutdownAll()
    }
  })

  test('R2-08: recruiting coder-1 & coder-2 then standalone coder delivers single brief ONLY to coder, while ordinary @coder post still wakes group shards', async () => {
    const agyRoot = makeTempDir('oc-r2-08-agy-')
    const wsDir = makeTempDir('oc-r2-08-ws-')
    const sessionKey = 'agent:main:webchat:dm:r2-08-exact-brief'
    const runsByMember: Record<string, string[]> = { coder: [], 'coder-1': [], 'coder-2': [] }
    const waiters = new Map<string, () => void>()

    const rt = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn(input) {
          ;(runsByMember[input.workerName] ??= []).push(input.prompt)
          waiters.get(input.workerName)?.()
          waiters.delete(input.workerName)
          return { text: `done:${input.workerName}` }
        },
        async releaseWorkerSession() {},
      },
    })
    const waitMember = (name: string) => new Promise<void>((r) => waiters.set(name, r))

    try {
      rt.registerSession({
        sessionKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })

      // 1. Recruit sharded `coder-1` and `coder-2` first
      const c1Init = waitMember('coder-1')
      const c2Init = waitMember('coder-2')
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'coder', n: 2, brief: 'SHARD_CODER_BRIEF' },
      })
      await Promise.all([c1Init, c2Init])
      assert.equal(runsByMember['coder-1']!.length, 1)
      assert.equal(runsByMember['coder-2']!.length, 1)

      // Park a `swarm_wait` for `coder-1`
      let coder1WokeOnSoloBrief = false
      const c1Wait = rt
        .handleToolCall({
          sessionKey,
          callerMember: 'coder-1',
          tool: 'swarm_wait',
          args: { since: 2, mentions_only: true, timeout_ms: 2_000 },
        })
        .then((r) => {
          coder1WokeOnSoloBrief = true
          return r
        })

      // 2. Now recruit standalone `coder`! Its `@coder` `kind === "brief"` MUST ONLY wake `coder`!
      const cSoloInit = waitMember('coder')
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'coder', brief: 'EXCLUSIVE_SOLO_CODER_BRIEF' },
      })
      await cSoloInit
      await new Promise((r) => setTimeout(r, 60))

      assert.equal(runsByMember.coder!.length, 1)
      assert.equal(runsByMember['coder-1']!.length, 1, 'R2-08: @coder brief must NOT wake shard coder-1')
      assert.equal(runsByMember['coder-2']!.length, 1, 'R2-08: @coder brief must NOT wake shard coder-2')
      assert.equal(coder1WokeOnSoloBrief, false, 'R2-08: @coder brief must NOT wake coder-1 swarm_wait')

      // 3. Ordinary non-brief `@coder` discussion post STILL wakes `coder`, `coder-1`, and `coder-2`!
      const allThree = Promise.all([waitMember('coder'), waitMember('coder-1'), waitMember('coder-2')])
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@coder shared interface contract landed' },
      })
      await allThree
      const waitOutcome = (await c1Wait) as { woke: boolean; posts: Array<{ text: string }> }
      assert.equal(waitOutcome.woke, true)
      assert.equal(runsByMember.coder!.length, 2)
      assert.equal(runsByMember['coder-1']!.length, 2)
      assert.equal(runsByMember['coder-2']!.length, 2)
      assert.ok(!runsByMember['coder-1']![1]!.includes('EXCLUSIVE_SOLO_CODER_BRIEF'))
    } finally {
      await rt.shutdownAll()
    }
  })

  test('R2-09 & R2 NIT-2: concurrent first-time seqs reads on 12 legacy lines keep head=12 & exact #2 text, and maxBytes=1024 strictly caps oversized control metadata', async () => {
    // 1. R2-09: 12 legacy lines WITHOUT explicit `seq` read concurrently on a cold index
    const legacyDir = makeTempDir('oc-r2-09-legacy-')
    const controlDir = makeTempDir('oc-r2-09-serial-')
    const legacyLines = Array.from({ length: 12 }, (_, idx) =>
      JSON.stringify({
        agent: 'worker-legacy',
        channel: 'main',
        text: `LEGACY_BODY_EXACT_LINE_${idx + 1}`,
        time: '2026-11-30T04:00:00Z',
      }),
    )
    writeFileSync(path.join(legacyDir, 'board.jsonl'), `${legacyLines.join('\n')}\n`, 'utf8')
    writeFileSync(path.join(controlDir, 'board.jsonl'), `${legacyLines.join('\n')}\n`, 'utf8')

    const [concA, concB] = await Promise.all([
      executeReadBoardBySeqs({
        swarmDir: legacyDir,
        rawSeqs: [1, 2, 3, 12],
        rawMaxBytes: 32_768,
        postFilter: () => true,
      }),
      executeReadBoardBySeqs({
        swarmDir: legacyDir,
        rawSeqs: [1, 2, 3, 12],
        rawMaxBytes: 32_768,
        postFilter: () => true,
      }),
    ])
    const serialAfter = await executeReadBoardBySeqs({
      swarmDir: legacyDir,
      rawSeqs: [1, 2, 3, 12],
      rawMaxBytes: 32_768,
      postFilter: () => true,
    })
    const serialControl = await executeReadBoardBySeqs({
      swarmDir: controlDir,
      rawSeqs: [1, 2, 3, 12],
      rawMaxBytes: 32_768,
      postFilter: () => true,
    })

    assert.equal(concA.head_seq, 12, 'R2-09: concurrent reader A must report head_seq === 12 (never 24)')
    assert.equal(concB.head_seq, 12, 'R2-09: concurrent reader B must report head_seq === 12 (never 24)')
    assert.equal(serialAfter.head_seq, 12)
    assert.deepEqual(concA.posts, serialControl.posts)
    assert.deepEqual(concB.posts, serialControl.posts)
    assert.deepEqual(serialAfter.posts, serialControl.posts)
    const post2 = (serialAfter.posts as Array<{ seq: number; text: string }>)[1]!
    assert.equal(post2.seq, 2)
    assert.equal(post2.text, 'LEGACY_BODY_EXACT_LINE_2')

    // 2. R2 NIT-2: `maxBytes = 1024`, 50 requested `seqs`, post #1 with 240-CJK-char `control.reason`
    const tinyBudgetDir = makeTempDir('oc-r2-nit2-')
    const heavyControlPost = JSON.stringify({
      seq: 1,
      agent: 'operator',
      channel: 'main',
      kind: 'control',
      request_id: 'req-heavy-control-metadata-0000000000001',
      control: {
        kind: 'terminate',
        action: 'kill',
        status: 'confirmed',
        target: 'worker-heavy',
        reason: '审'.repeat(240),
      },
      text: `heavy control post body ${'内'.repeat(200)}`,
      time: '2026-11-30T04:10:00Z',
    })
    writeFileSync(path.join(tinyBudgetDir, 'board.jsonl'), `${heavyControlPost}\n`, 'utf8')

    const fiftySeqs = Array.from({ length: 50 }, (_, i) => i + 1)
    const clamped1k = await executeReadBoardBySeqs({
      swarmDir: tinyBudgetDir,
      rawSeqs: fiftySeqs,
      rawMaxBytes: 1_024,
      postFilter: () => true,
    })
    const serialized1kBytes = Buffer.byteLength(JSON.stringify(clamped1k), 'utf8')
    assert.ok(
      serialized1kBytes <= 1_024,
      `R2 NIT-2: serialized 1024B-budget response was ${serialized1kBytes}B (must be <= 1024B)`,
    )
    assert.equal(clamped1k.byte_budget_hit, true)
    assert.equal((clamped1k.posts as Array<{ seq: number }>).length, 1)
    assert.equal((clamped1k.posts as Array<{ seq: number }>)[0]?.seq, 1)
  })

  test('R2-10: /api/sessions/:id/swarm/command steer deduplicates retries by Idempotency-Key under .board.lock with same seq and single wake', async () => {
    const brainDir = makeTempDir('oc-r2-10-steer-')
    const convId = '55555555-6666-4777-8888-999999999999'
    const swarmDir = path.join(brainDir, convId, '.system_generated', 'swarm')
    mkdirSync(swarmDir, { recursive: true })
    writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Steer Idempotency Test',
        members: {
          coordinator: { role: 'coordinator', conversation_id: convId, killed: false },
          'worker-1': { role: 'worker', conversation_id: '66666666-7777-4888-8999-aaaaaaaaaaaa', killed: false },
        },
      }),
      'utf8',
    )

    let wakeCount = 0
    const callSteerRoute = async (opts: {
      headerKey?: string
      bodyKey?: string
      message: string
    }): Promise<{ status: number; json: Record<string, unknown> }> => {
      const payload = JSON.stringify({
        action: 'steer',
        target: 'worker-1',
        message: opts.message,
        ...(opts.bodyKey ? { idempotencyKey: opts.bodyKey } : {}),
      })
      const req = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage
      req.method = 'POST'
      req.url = '/api/sessions/sess-r2-10/swarm/command'
      req.headers = {
        'content-type': 'application/json',
        ...(opts.headerKey ? { 'idempotency-key': opts.headerKey } : {}),
      }
      let status = 200
      let rawOut = ''
      const res = {
        set statusCode(c: number) { status = c },
        get statusCode() { return status },
        setHeader: () => {},
        end: (chunk?: string) => { rawOut = chunk ?? '' },
      } as unknown as ServerResponse

      await handleSwarmCommandRoute(req, res, {
        authenticate: async () => ({ id: 'u-1' }),
        resolveSessionSwarm: async () => ({
          brainDir,
          conversationId: convId,
          wakeTarget: async () => {
            wakeCount += 1
            return { status: 'woken', detail: 'test_wake_ok' }
          },
        }),
      })
      return { status, json: JSON.parse(rawOut) as Record<string, unknown> }
    }

    const idemKey = 'steer-queued:sess-r2-10:msg-uuid-001'
    const first = await callSteerRoute({ headerKey: idemKey, bodyKey: idemKey, message: 'focus on edge cases' })
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.seq, 1)
    assert.equal(first.json.wakeDelivery, 'woken')
    assert.equal(wakeCount, 1)

    // Simulate lost HTTP receipt -> client retries with identical `Idempotency-Key`!
    const retry = await callSteerRoute({ headerKey: idemKey, message: 'focus on edge cases' })
    assert.equal(retry.status, 200)
    assert.equal(retry.json.ok, true)
    assert.equal(retry.json.seq, 1, 'R2-10: retry with same Idempotency-Key must return original seq=1')
    assert.equal(retry.json.deduplicated, true)
    assert.equal(retry.json.wakeDelivery, 'woken')
    assert.equal(wakeCount, 1, 'R2-10: deduplicated retry must NOT re-trigger wakeTarget')

    const boardLines = readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
    assert.equal(boardLines.length, 1, 'R2-10: board.jsonl must contain exactly ONE post after retry')
    const persistedPost = JSON.parse(boardLines[0]!) as { seq: number; request_id?: string }
    assert.equal(persistedPost.seq, 1)
    assert.equal(persistedPost.request_id, idemKey)

    // Distinct key appends seq=2 normally
    const second = await callSteerRoute({
      headerKey: 'steer-queued:sess-r2-10:msg-uuid-002',
      message: 'second distinct directive',
    })
    assert.equal(second.json.seq, 2)
    assert.equal(wakeCount, 2)
  })

  test('R2-11: real AntigravityAdapter result -> close lifecycle with never-settling /proc scan delivers final + drain promptly, preserves worktrees, and releases swarm slot once on hard deadline', async () => {
    const prevAgyRoot = process.env.OPENCLAUDE_ANTIGRAVITY_ROOT
    const prevCliBin = process.env.OC_ANTIGRAVITY_CLI_BIN
    const root = makeTempDir('oc-r2-11-agy-')
    const agyRoot = path.join(root, 'agy-root')
    const repo = path.join(root, 'repo')
    mkdirSync(agyRoot, { recursive: true })
    initGitRepo(repo)

    const convId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb'
    const wtClean = path.join(repo, '.oc-swarm-worktrees', '77777777', 'w-clean')
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'swarm/77777777/w-clean', wtClean, 'HEAD'], { stdio: 'ignore' })

    // Create real mock `antigravity` CLI script emitting `init` -> swarm `step_update` -> `result` -> `exit 0`!
    const cliScript = path.join(root, 'mock-antigravity-cli.mjs')
    writeFileSync(
      cliScript,
      [
        '#!/usr/bin/env node',
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        `const convId = ${JSON.stringify(convId)};`,
        `const wtClean = ${JSON.stringify(wtClean)};`,
        'const home = process.env.HOME;',
        'const swarmDir = path.join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "swarm");',
        'mkdirSync(swarmDir, { recursive: true });',
        'writeFileSync(path.join(swarmDir, "members.json"), JSON.stringify({',
        '  title: "R2-11 Lifecycle Test",',
        '  members: {',
        '    coordinator: { role: "coordinator", phase: "STOPPED" },',
        '    "w-clean": { role: "worker", phase: "STOPPED", workspace: wtClean, workspace_mode: "branch" },',
        '  },',
        '}));',
        'writeFileSync(path.join(swarmDir, "board.jsonl"), JSON.stringify({ seq: 1, agent: "w-clean", channel: "main", text: "[done] ok", time: "2026-11-30T05:00:00Z" }) + "\\n");',
        'process.stdin.resume();',
        'process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId }) + "\\n");',
        'process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 1, step_type: "user_input", state: "DONE" } }) + "\\n");',
        'process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 2, step_type: "tool", state: "DONE", tool_info: { name: "swarm", parameters: { action: "status" }, output: "ok" } } }) + "\\n");',
        'process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 3, step_type: "agent_response", state: "DONE", text_delta: "Swarm completed.", usage: { input_tokens: 10, output_tokens: 5 } } }) + "\\n");',
        'setTimeout(() => {',
        '  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: convId, response: "Swarm completed.", num_turns: 1 } }) + "\\n");',
        '  setTimeout(() => process.exit(0), 25);',
        '}, 25);',
      ].join('\n'),
      { mode: 0o755 },
    )

    process.env.OPENCLAUDE_ANTIGRAVITY_ROOT = agyRoot
    process.env.OC_ANTIGRAVITY_CLI_BIN = cliScript

    let hungScanInvocations = 0
    let forcedSlotReleaseCount = 0
    agyInternals.setTimingTestHooks({
      resultSettleMs: 15,
      reapTermGraceMs: 20,
      reapKillGraceMs: 20,
      reapSettlementBudgetMs: 70,
      maxDeferredSlotReleaseMs: 220,
      onForcedSwarmSlotRelease: () => {
        forcedSlotReleaseCount += 1
      },
      reapTreeOpts: {
        platform: 'linux',
        kill: () => true,
        readLinuxProcAsync: () => {
          hungScanInvocations += 1
          return new Promise(() => {})
        },
      },
    })

    const cfg = {
      gateway: { port: 19999, accessToken: 'tok-test' },
      auth: {},
    } as unknown as OpenClaudeConfig
    const routeToken = 'f'.repeat(64)
    const adapter = new AntigravityAdapter(
      {
        sessionKey: 'agent:main:webchat:dm:r2-11-lifecycle',
        agentId: 'main',
        agentBaseDir: repo,
        model: 'antigravity-gemini-3.8-flash',
        config: cfg,
      },
      {
        nativeTrajectory: {
          prepare: async () => ({ baseline: null }) as never,
          recover: async () => ({ ok: false, reason: 'unused' }) as never,
        },
      },
    )
    adapter.setAntigravityRoute({
      baseUrl: `http://127.0.0.1:19999${ANTIGRAVITY_RELAY_PATH_PREFIX}${routeToken}`,
      routeToken,
      accessToken: 'ya29.mock',
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })

    const events: EngineEvent[] = []
    try {
      const run = adapter.submitTurn({
        input: 'Run swarm check',
        onEvent: (ev) => events.push(ev),
        toolUseIdToName: new Map(),
        sessionTotals: { turns: 0, totalCostUSD: 0 },
        antigravitySwarmCompaction: { appliedMode: 'on_full' } as never,
      })

      await run.submitted
      const submittedAt = Date.now()
      const summary = await Promise.race([
        run.summary,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('R2-11: run.summary hung on unsettled /proc scan!')), 2_500)),
      ])
      await Promise.race([
        adapter.waitForOutputDrain(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('R2-11: waitForOutputDrain hung on unsettled /proc scan!')), 2_500)),
      ])
      const settleElapsedMs = Date.now() - submittedAt

      assert.ok(summary, 'summary must be delivered despite never-settling /proc scan')
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText.includes('Swarm completed.'), true)
      assert.ok(events.some((e) => e.kind === 'final'), 'final event must be emitted promptly')
      assert.ok(hungScanInvocations >= 1, 'injected hung /proc scan must have been exercised')
      assert.ok(settleElapsedMs < 2_000, `settlement + drain completed promptly in ${settleElapsedMs}ms`)

      // Worktree MUST be preserved because `reapConfirmed === false`!
      assert.equal(
        existsSync(wtClean),
        true,
        'R2-11: worktree must NEVER be removed when /proc reap scan did not confirm process exit',
      )

      // Wait past the 220ms `maxDeferredSlotReleaseMs` hard deadline -> slot force-released EXACTLY ONCE!
      await new Promise((r) => setTimeout(r, 260))
      assert.equal(
        forcedSlotReleaseCount,
        1,
        'R2-11: single-owner hard deadline must force-release the swarm concurrency slot exactly once',
      )
    } finally {
      if (prevAgyRoot === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_ANTIGRAVITY_ROOT')
      else process.env.OPENCLAUDE_ANTIGRAVITY_ROOT = prevAgyRoot
      if (prevCliBin === undefined) Reflect.deleteProperty(process.env, 'OC_ANTIGRAVITY_CLI_BIN')
      else process.env.OC_ANTIGRAVITY_CLI_BIN = prevCliBin
      agyInternals.setTimingTestHooks(null)
    }
  })

  test('Steward closure: legacy verifier role enforces readOnly without playbook, >2MiB unnumbered board wakes at #3000, and quoted Idempotency-Key deduplicates', async () => {
    const agyRoot = makeTempDir('oc-steward-agy-')
    const wsDir = makeTempDir('oc-steward-ws-')

    // 1) Legacy roster with role='verifier' and NO read_only field + NO playbook policy -> executor receives readOnly=true
    const seenTurns: Array<{ workerName: string; readOnly?: boolean; prompt: string }> = []
    let turnDone: (() => void) | null = null
    const rt = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        runWorkerTurn: async (inp) => {
          seenTurns.push({ workerName: inp.workerName, readOnly: inp.readOnly, prompt: inp.prompt })
          turnDone?.()
          return { text: '[done] verified', warmSession: null }
        },
        releaseWorkerSession: async () => ({ released: true, state: 'released' }),
      },
    })
    const coordKey = 'agent:main:webchat:dm:steward-verifier'
    const loc = remoteSwarmLocationForSession(coordKey, agyRoot)
    mkdirSync(loc.swarmDir, { recursive: true })
    writeFileSync(
      path.join(loc.swarmDir, 'members.json'),
      JSON.stringify(
        {
          runtime: 'remote',
          title: 'legacy',
          session_key: coordKey,
          workspace_cwd: wsDir,
          members: {
            coordinator: {
              conversation_id: '00000000-0000-4000-8000-000000000001',
              role: 'coordinator',
              model: 'antigravity-gemini-4-neon-remote',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              wait_since: 0,
              last_read_seq: 0,
              killed: false,
              channels: ['main'],
            },
            verifier: {
              conversation_id: '00000000-0000-4000-8000-000000000002',
              role: 'verifier',
              model: 'antigravity-gemini-4-neon-remote',
              phase: 'WAITING',
              wake_mode: 'mentions',
              wait_since: 2999,
              last_read_seq: 2999,
              killed: false,
              channels: ['main'],
            },
          },
          channels: { main: { creator: 'coordinator', archived: false } },
        },
        null,
        2,
      ),
      'utf8',
    )

    // 2) >2 MiB board of 3,000 legacy posts WITHOUT explicit `seq`; cursor=2999, post #3000 pings @verifier
    const pad = 'x'.repeat(950)
    const chunks: string[] = []
    for (let i = 1; i <= 2999; i += 1) {
      chunks.push(`${JSON.stringify({ agent: 'coordinator', channel: 'main', text: `legacy-${i} ${pad}`, time: '2026-11-30T00:00:00Z' })}\n`)
    }
    chunks.push(`${JSON.stringify({ agent: 'coordinator', channel: 'main', text: `@verifier check line 3000 ${pad}`, time: '2026-11-30T00:00:01Z' })}\n`)
    const boardPath = path.join(loc.swarmDir, 'board.jsonl')
    writeFileSync(boardPath, chunks.join(''), 'utf8')
    assert.ok(readFileSync(boardPath).byteLength > 2 * 1024 * 1024, 'board must exceed 2 MiB')

    const cache = new RemoteSwarmBoardCache()
    const since2999 = cache.querySinceSeq(loc.swarmDir, 2999)
    assert.equal(since2999.headSeq, 3000)
    assert.equal(since2999.posts.length, 1)
    assert.equal(since2999.posts[0]?.seq, 3000)

    await prepareRemoteSwarmInboundTurn({
      sessionKey: coordKey,
      isRemoteAntigravity: true,
      effectiveModel: 'antigravity-gemini-4-neon-remote',
      swarmRequested: true,
      rawUserText: 'Verify legacy board',
      workspaceCwd: wsDir,
      parentAgentId: 'main',
      ensureRuntime: () => rt,
    })
    const wokePromise = new Promise<void>((resolve) => {
      turnDone = resolve
    })
    await rt.handleToolCall({
      sessionKey: coordKey,
      callerMember: 'coordinator',
      tool: 'post_message',
      args: { text: '@verifier follow-up #3001' },
    })
    await wokePromise
    assert.equal(seenTurns.length, 1)
    assert.equal(seenTurns[0]?.readOnly, true, 'legacy verifier without read_only MUST execute as readOnly=true')
    assert.match(seenTurns[0]?.prompt ?? '', /check line 3000/, 'cursor=2999 must receive legacy post #3000')
    await rt.shutdownSession(coordKey)

    // 3) Steer Idempotency-Key containing double quotes (`"`) deduplicates on retry with 1 append & 1 wake
    const quoteBrainDir = makeTempDir('oc-steward-quote-')
    const quoteConvId = '12345678-1234-4234-8234-1234567890ab'
    const steerBrain = path.join(quoteBrainDir, quoteConvId, '.system_generated', 'swarm')
    mkdirSync(steerBrain, { recursive: true })
    writeFileSync(
      path.join(steerBrain, 'members.json'),
      JSON.stringify({
        title: 'quote-idem',
        members: {
          coordinator: { conversation_id: quoteConvId, role: 'coordinator', phase: 'WAITING', killed: false },
        },
      }),
    )
    writeFileSync(path.join(steerBrain, 'board.jsonl'), `${JSON.stringify({ seq: 1, agent: 'coordinator', text: 'init' })}\n`)
    let wakeCalls = 0
    const quotedKey = 'steer-"quoted"-key\\v1'
    const runReq = async () => {
      const bodyBuf = Buffer.from(JSON.stringify({ action: 'steer', target: 'coordinator', message: 'check quotes', idempotencyKey: quotedKey }))
      const req = Object.assign(Readable.from([bodyBuf]), {
        method: 'POST',
        url: '/api/sessions/sess-quote/swarm/command',
        headers: { 'content-type': 'application/json', 'idempotency-key': quotedKey },
      }) as unknown as IncomingMessage
      let status = 200
      let raw = ''
      const res = {
        set statusCode(c: number) { status = c },
        get statusCode() { return status },
        setHeader: () => {},
        end: (chunk?: string | Buffer) => { raw += chunk ? String(chunk) : '' },
      } as unknown as ServerResponse
      await handleSwarmCommandRoute(req, res, {
        authenticate: async () => ({ id: 'u-1' }),
        resolveSessionSwarm: async () => ({
          brainDir: quoteBrainDir,
          conversationId: quoteConvId,
          wakeTarget: async () => {
            wakeCalls += 1
            return { status: 'woken', detail: 'ok' }
          },
        }),
      })
      return { status, json: JSON.parse(raw) as Record<string, unknown> }
    }
    const r1 = await runReq()
    const r2 = await runReq()
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(r1.json.seq, 2)
    assert.equal(r2.json.seq, 2)
    assert.equal(r2.json.deduplicated, true)
    assert.equal(wakeCalls, 1, 'quoted Idempotency-Key must wake target only once')
    const lines = readFileSync(path.join(steerBrain, 'board.jsonl'), 'utf8').trim().split('\n')
    assert.equal(lines.length, 2, 'quoted Idempotency-Key must append only one steer record')

    // 4) >2 MiB cold board with complete #1 and half-written #2 (no trailing \n) -> completing #2\n advances headSeq to 2 and next post gets seq=3!
    const halfLoc = remoteSwarmLocationForSession('agent:main:webchat:dm:steward-halfline', agyRoot)
    mkdirSync(halfLoc.swarmDir, { recursive: true })
    const bigPost1 = `${JSON.stringify({ seq: 1, agent: 'coordinator', channel: 'main', text: 'x'.repeat(2 * 1024 * 1024 + 4096), time: '2026-11-30T00:00:00Z' })}\n`
    const halfPost2Prefix = '{"seq":2,"agent":"worker","channel":"main","text":"half-written'
    const halfBoardPath = path.join(halfLoc.swarmDir, 'board.jsonl')
    writeFileSync(halfBoardPath, bigPost1 + halfPost2Prefix, 'utf8')
    const halfCache = new RemoteSwarmBoardCache()
    const syncHalf = halfCache.syncWithAuthority(halfLoc.swarmDir)
    assert.equal(syncHalf.headSeq, 1)
    assert.equal(syncHalf.authoritativeHead, false, 'trailing partial line without newline must mark head non-authoritative')
    appendFileSync(halfBoardPath, ' completed","time":"2026-11-30T00:00:01Z"}\n', 'utf8')
    const syncFull = halfCache.syncWithAuthority(halfLoc.swarmDir)
    assert.equal(syncFull.headSeq, 2, 'completing trailing half-line on >2MiB board must advance headSeq to 2')
    assert.equal(syncFull.authoritativeHead, true)
    assert.equal(syncFull.posts.at(-1)?.seq, 2)
  })

  test('Steward R3 closure: A->B->C warm rotation tracks transient-failed B lease for compensatory release, and HTTP steer repairs missing trailing newline in board.jsonl', async () => {
    const prevMasterUrl = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
    const prevMasterTok = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN

    // ── Part 1: Warm session holds A (op1, gen1) -> renewal returns B (op2, gen2) -> B release fails transiently
    //            during rotation to C (op3, gen3) -> B remains tracked under A's sessionKey and is compensatorily
    //            released by its exact (operationId, generation) on kill/shutdown! ──
    let ensureCounter = 0
    let failFirstReleaseOfB = true
    let failSecondReleaseOfB = true
    const releaseLog: Array<{ sessionKey: string; operationId: string; generation?: string; releaseLane: boolean }> = []
    const mkOp = (n: number) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`

    const srv = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
        if (req.url === DELEGATE_REMOTE_LANE_ENSURE_PATH) {
          ensureCounter += 1
          const sk = String(body.sessionKey ?? '')
          const opId = mkOp(ensureCounter)
          const gen = String(ensureCounter)
          res.statusCode = 200
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify(makeDummyLaneEnsureBundle(sk, opId, gen)))
          return
        }
        if (req.url === DELEGATE_REMOTE_LANE_RELEASE_PATH) {
          const opId = String(body.operationId ?? '')
          const gen = typeof body.generation === 'string' ? body.generation : undefined
          const relLane = Boolean(body.releaseLane)
          releaseLog.push({
            sessionKey: String(body.sessionKey ?? ''),
            operationId: opId,
            generation: gen,
            releaseLane: relLane,
          })
          // B is `mkOp(2)`: fail its in-rotation release AND fail the first explicit cleanup probe so we
          // also prove `releaseWorkerSession(staleKey)` refuses to report `released: true` while B is unreleased!
          if (relLane && opId === mkOp(2) && failFirstReleaseOfB) {
            failFirstReleaseOfB = false
            res.statusCode = 503
            res.end(JSON.stringify({ released: false, state: 'transient_master_busy' }))
            return
          }
          if (relLane && opId === mkOp(2) && failSecondReleaseOfB) {
            failSecondReleaseOfB = false
            res.statusCode = 503
            res.end(JSON.stringify({ released: false, state: 'transient_master_busy' }))
            return
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ released: true, state: 'released' }))
          return
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const srvPort = (srv.address() as AddressInfo).port
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${srvPort}`
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'tok-abc-rotation'

    const agyRoot = makeTempDir('oc-r3-abc-agy-')
    const wsDir = makeTempDir('oc-r3-abc-ws-')
    try {
      const sessionMap = new Map<string, AgentSession>()
      const seenWorkerKeys: string[] = []
      const turnWaiters: Array<() => void> = []
      const makeSess = (k: string): AgentSession =>
        ({
          sessionKey: k,
          agentId: 'main',
          turns: 0,
          workspaceCwd: wsDir,
          runner: { engineId: 'antigravity', supportsReadOnly: true, setReadOnly: () => {}, interrupt: () => {} },
        }) as unknown as AgentSession

      const mockSessions = {
        getByKey: (k: string) => sessionMap.get(k),
        getResumeStore: () => ({ ids: new Map<string, string>() }),
        getOrCreate: async (opts: { sessionKey: string; executionAuthority?: { executionBackend?: unknown } }) => {
          let s = sessionMap.get(opts.sessionKey)
          if (!s) {
            s = makeSess(opts.sessionKey)
            sessionMap.set(opts.sessionKey, s)
          }
          ;(s.runner as { executionBackend?: unknown }).executionBackend = opts.executionAuthority?.executionBackend
          return s
        },
        submit: async (
          sess: AgentSession,
          _prompt: unknown,
          onEvent: (ev: { kind: string; block?: { kind: string; text: string } }) => void,
        ) => {
          seenWorkerKeys.push(sess.sessionKey)
          sess.turns += 1
          onEvent({ kind: 'block', block: { kind: 'text', text: `[done] @coordinator turn ${sess.turns}` } })
        },
        destroySession: async (k: string) => {
          sessionMap.delete(k)
        },
      } as unknown as SessionManager

      const executor = createGatewayRemoteSwarmExecutor({
        sessions: mockSessions,
        resolveAgent: () => ({ id: 'main', name: 'Main', model: 'antigravity-gemini-4-neon-remote' }) as never,
        log: { warn: () => {} },
      })
      const rt = new RemoteSwarmRuntime({
        rootBase: agyRoot,
        executor: {
          getActiveLaneScopeCount: () => executor.getActiveLaneScopeCount?.() ?? 0,
          async runWorkerTurn(inp) {
            const out = await executor.runWorkerTurn(inp)
            turnWaiters.shift()?.()
            return out
          },
          releaseWorkerSession: (k) => executor.releaseWorkerSession(k),
        },
      })

      const coordKey = 'agent:main:webchat:dm:r3-abc-rotation'
      sessionMap.set(coordKey, makeSess(coordKey))
      rt.registerSession({ sessionKey: coordKey, model: 'antigravity-gemini-4-neon-remote', workspaceCwd: wsDir })

      try {
        // Turn 1: Worker acquires A (`mkOp(1)`, `gen-1`) on `keyA` and holds warm (`releaseLane: false`).
        const t1 = new Promise<void>((r) => turnWaiters.push(r))
        await rt.handleToolCall({
          sessionKey: coordKey,
          callerMember: 'coordinator',
          tool: 'swarm',
          args: { action: 'add', name: 'rotator', brief: 'INITIAL_ROTATOR_BRIEF_ABC' },
        })
        await t1
        const keyA = seenWorkerKeys[0]!
        assert.equal(executor.getActiveLaneScopeCount?.(), 1)

        // Turn 2: Warm continuation on `keyA` receives B (`mkOp(2)`, `gen-2` != `mkOp(1)`), attempts in-rotation
        //         release of B (fails via `failFirstReleaseOfB`), rotates to `keyC` with C (`mkOp(3)`, `gen-3`)!
        const t2 = new Promise<void>((r) => turnWaiters.push(r))
        await rt.handleToolCall({
          sessionKey: coordKey,
          callerMember: 'coordinator',
          tool: 'post_message',
          args: { text: '@rotator trigger warm rotation A->B->C' },
        })
        await t2
        const keyC = seenWorkerKeys[1]!
        assert.notEqual(keyC, keyA)
        // A (`mkOp(1)`), B (`mkOp(2)`), and C (`mkOp(3)`) MUST ALL be tracked (`count === 3`)!
        assert.equal(executor.getActiveLaneScopeCount?.(), 3, 'A, transient-failed B, and active C must all remain tracked')

        // Direct probe on `keyA`: A succeeds, B fails once more (`failSecondReleaseOfB`) -> MUST return `released: false`!
        const probeStale = await executor.releaseWorkerSession(keyA)
        assert.equal(probeStale?.released, false, 'stale keyA must NOT report released=true while B is still unreleased')
        assert.equal(executor.getActiveLaneScopeCount?.(), 2, 'B and C must remain tracked after A released and B failed')

        // Operator `kill` (or `shutdownSession`) retries `keyA` + `keyC` -> compensatorily releases B by `(mkOp(2), '2')` AND C!
        const killOut = (await rt.handleToolCall({
          sessionKey: coordKey,
          callerMember: 'coordinator',
          tool: 'swarm',
          args: { action: 'kill', name: 'rotator' },
        })) as { ok: boolean; killed: string[]; unconfirmed: string[] }
        assert.equal(killOut.ok, true)
        assert.deepEqual(killOut.killed, ['rotator'])
        assert.deepEqual(killOut.unconfirmed ?? [], [])
        assert.equal(executor.getActiveLaneScopeCount?.(), 0, 'all 3 lane generations A, B, C must drain to 0')

        const finalReleases = releaseLog.filter((r) => r.releaseLane)
        assert.ok(finalReleases.some((r) => r.operationId === mkOp(1) && r.generation === '1'))
        assert.ok(
          finalReleases.filter((r) => r.operationId === mkOp(2) && r.generation === '2').length >= 2,
          'B must be retried and compensatorily released with its exact operationId & generation',
        )
        assert.ok(finalReleases.some((r) => r.operationId === mkOp(3) && r.generation === '3'))
      } finally {
        await rt.shutdownAll()
      }

      // ── Part 2: HTTP `steer` onto a `board.jsonl` whose last valid JSON record lacks a trailing `\n` ──
      const noNlBrain = makeTempDir('oc-r3-nonl-brain-')
      const noNlConv = '99999999-aaaa-4bbb-8ccc-dddddddddddd'
      const noNlSwarmDir = path.join(noNlBrain, noNlConv, '.system_generated', 'swarm')
      mkdirSync(noNlSwarmDir, { recursive: true })
      writeFileSync(
        path.join(noNlSwarmDir, 'members.json'),
        JSON.stringify({
          title: 'Missing Newline Board',
          members: {
            coordinator: { conversation_id: noNlConv, role: 'coordinator', phase: 'WAITING', killed: false },
          },
        }),
        'utf8',
      )
      // Deliberately write post #1 WITHOUT trailing `\n`!
      writeFileSync(
        path.join(noNlSwarmDir, 'board.jsonl'),
        JSON.stringify({ seq: 1, agent: 'coordinator', channel: 'main', text: 'OLD_POST_WITHOUT_TRAILING_NL', time: '2026-11-30T06:00:00Z' }),
        'utf8',
      )

      let noNlWakes = 0
      const sendNoNlSteer = async () => {
        const bodyBuf = Buffer.from(
          JSON.stringify({ action: 'steer', target: 'coordinator', message: 'NEW_STEER_AFTER_MISSING_NL' }),
        )
        const req = Object.assign(Readable.from([bodyBuf]), {
          method: 'POST',
          url: '/api/sessions/sess-nonl/swarm/command',
          headers: { 'content-type': 'application/json', 'idempotency-key': 'idem-missing-nl-1' },
        }) as unknown as IncomingMessage
        let status = 200
        let raw = ''
        const res = {
          set statusCode(c: number) { status = c },
          get statusCode() { return status },
          setHeader: () => {},
          end: (chunk?: string | Buffer) => { raw += chunk ? String(chunk) : '' },
        } as unknown as ServerResponse
        await handleSwarmCommandRoute(req, res, {
          authenticate: async () => ({ id: 'u-1' }),
          resolveSessionSwarm: async () => ({
            brainDir: noNlBrain,
            conversationId: noNlConv,
            wakeTarget: async () => {
              noNlWakes += 1
              return { status: 'woken', detail: 'ok' }
            },
          }),
        })
        return { status, json: JSON.parse(raw) as Record<string, unknown> }
      }

      const firstNoNl = await sendNoNlSteer()
      const retryNoNl = await sendNoNlSteer()
      assert.equal(firstNoNl.status, 200)
      assert.equal(firstNoNl.json.seq, 2)
      assert.equal(retryNoNl.status, 200)
      assert.equal(retryNoNl.json.seq, 2)
      assert.equal(retryNoNl.json.deduplicated, true)
      assert.equal(noNlWakes, 1)

      // Verify BOTH #1 and #2 are cleanly separated by `\n` and readable by `seq`!
      const readBack = await executeReadBoardBySeqs({
        swarmDir: noNlSwarmDir,
        rawSeqs: [1, 2],
        rawMaxBytes: 16_384,
        postFilter: () => true,
      })
      assert.equal(readBack.head_seq, 2)
      const posts = readBack.posts as Array<{ seq: number; text: string }>
      assert.equal(posts.length, 2)
      assert.equal(posts[0]?.seq, 1)
      assert.equal(posts[0]?.text, 'OLD_POST_WITHOUT_TRAILING_NL')
      assert.equal(posts[1]?.seq, 2)
      assert.match(posts[1]?.text ?? '', /NEW_STEER_AFTER_MISSING_NL/)
    } finally {
      if (prevMasterUrl === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
      else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = prevMasterUrl
      if (prevMasterTok === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')
      else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = prevMasterTok
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  test('Steward R4 closure: cross-process heartbeating .board.lock survives slow scan without duplicate request_id, and read_board({seqs}) handles no-LF / half-line / next-append transitions', async () => {
    // ── Part 1: Two OS processes writing the same `request_id` where Process 1's board scan takes 360ms (> 2.5x staleMs=140ms) ──
    const slowBrain = makeTempDir('oc-r4-slowlock-')
    const slowConv = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb'
    const slowSwarmDir = path.join(slowBrain, slowConv, '.system_generated', 'swarm')
    mkdirSync(slowSwarmDir, { recursive: true })
    writeFileSync(
      path.join(slowSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Slow Scan Lock Test',
        members: { coordinator: { conversation_id: slowConv, role: 'coordinator', phase: 'WAITING', killed: false } },
      }),
      'utf8',
    )
    writeFileSync(
      path.join(slowSwarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'coordinator', channel: 'main', text: 'seed', time: '2026-11-30T06:00:00Z' })}\n`,
      'utf8',
    )

    const workerScript = path.join(slowBrain, 'steer-proc-worker.mjs')
    const swarmCmdUrl = new URL('../swarmCommand.ts', import.meta.url).href
    writeFileSync(
      workerScript,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        'const [brainDir, convId, delayReadMsRaw, idemKey] = process.argv.slice(2);',
        'const delayReadMs = Number(delayReadMsRaw);',
        'if (delayReadMs > 0) {',
        '  const origOpen = fs.promises.open.bind(fs.promises);',
        '  fs.promises.open = async (p, flags, mode) => {',
        '    const fh = await origOpen(p, flags, mode);',
        '    if (String(p).endsWith("board.jsonl")) {',
        '      process.stdout.write("PROC1_SCANNING_UNDER_LOCK\\n");',
        '      await new Promise((r) => setTimeout(r, delayReadMs));',
        '    }',
        '    return fh;',
        '  };',
        '  syncBuiltinESMExports();',
        '}',
        `const { injectSwarmDirective } = await import(${JSON.stringify(swarmCmdUrl)});`,
        'const out = await injectSwarmDirective({',
        '  brainDir,',
        '  conversationId: convId,',
        '  target: "coordinator",',
        '  message: "cross-process slow scan steer",',
        '  sender: "user:42",',
        '  idempotencyKey: idemKey,',
        '  lockStaleMs: 140,',
        '  lockTimeoutMs: 4000,',
        '});',
        'process.stdout.write("RESULT:" + JSON.stringify(out) + "\\n");',
      ].join('\n'),
      'utf8',
    )

    const spawnSteerProc = (delayMs: number, onScanStarted?: () => void) =>
      new Promise<{ seq: number; deduplicated?: boolean }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', workerScript, slowBrain, slowConv, String(delayMs), 'idem-slow-scan-r4'],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        )
        let stdout = ''
        let stderr = ''
        let notified = false
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
          if (!notified && stdout.includes('PROC1_SCANNING_UNDER_LOCK')) {
            notified = true
            onScanStarted?.()
          }
        })
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8')
        })
        child.on('exit', (code) => {
          if (code !== 0) {
            reject(new Error(`worker exited ${code}: ${stderr || stdout}`))
            return
          }
          const line = stdout.split('\n').find((l) => l.startsWith('RESULT:'))
          if (!line) {
            reject(new Error(`missing RESULT line: ${stdout}`))
            return
          }
          resolve(JSON.parse(line.slice('RESULT:'.length)) as { seq: number; deduplicated?: boolean })
        })
      })

    let startProc2!: () => void
    const proc1HoldingGate = new Promise<void>((r) => {
      startProc2 = r
    })
    const p1Promise = spawnSteerProc(380, () => startProc2())
    await proc1HoldingGate
    // Wait 190ms (> 140ms `lockStaleMs`) so without active lock heartbeat Process 2 would steal `.board.lock`!
    await new Promise((r) => setTimeout(r, 190))
    const p2Promise = spawnSteerProc(0)
    const [r1, r2] = await Promise.all([p1Promise, p2Promise])

    assert.equal(r1.seq, 2)
    assert.equal(r1.deduplicated, undefined)
    assert.equal(r2.seq, 2, 'Process 2 must wait for Process 1 heartbeat lock and deduplicate to seq=2')
    assert.equal(r2.deduplicated, true)
    const matchingIdemLines = readFileSync(path.join(slowSwarmDir, 'board.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter((l) => l.includes('idem-slow-scan-r4'))
    assert.equal(matchingIdemLines.length, 1, 'slow cross-process scan must produce exactly ONE record for request_id')

    // ── Part 2: `executeReadBoardBySeqs` parity with `readBoardPostsSinceSeq` across:
    //            (a) single complete JSON record without trailing LF,
    //            (b) half-written record continuation,
    //            (c) subsequent append via `appendBoardLineNoSymlink` ──
    const seqDir = makeTempDir('oc-r4-seqs-nolf-')
    const seqBoardPath = path.join(seqDir, 'board.jsonl')
    writeFileSync(
      seqBoardPath,
      JSON.stringify({ seq: 1, agent: 'worker-a', channel: 'main', text: 'COMPLETE_RECORD_NO_LF', time: '2026-11-30T06:10:00Z' }),
      'utf8',
    )

    // State A: Single valid JSON record with NO trailing `\n`
    const sinceA = readBoardPostsSinceSeq(seqDir, 0)
    const seqsA = await executeReadBoardBySeqs({
      swarmDir: seqDir,
      rawSeqs: [1],
      rawMaxBytes: 16_384,
      postFilter: () => true,
    })
    assert.equal(sinceA.headSeq, 1)
    assert.equal(seqsA.head_seq, 1, 'read_board({seqs:[1]}) must see complete record #1 even without trailing LF')
    assert.equal((seqsA.posts as Array<{ seq: number; text: string }>)[0]?.text, 'COMPLETE_RECORD_NO_LF')

    // State B: Repair `\n` + start a half-written record `#2` (unterminated JSON, no LF) -> `#1` stays readable, `#2` hidden until completed
    appendFileSync(seqBoardPath, '\n{"seq":2,"agent":"worker-b","channel":"main","text":"HALF_LINE', 'utf8')
    const seqsHalf = await executeReadBoardBySeqs({
      swarmDir: seqDir,
      rawSeqs: [1, 2],
      rawMaxBytes: 16_384,
      postFilter: () => true,
    })
    assert.equal(seqsHalf.head_seq, 1)
    assert.equal((seqsHalf.posts as Array<{ seq: number }>).length, 1)

    // Complete `#2` WITHOUT trailing LF first -> `#2` immediately readable; then append `#3` via `appendBoardLineNoSymlink`!
    appendFileSync(seqBoardPath, '_COMPLETED","time":"2026-11-30T06:10:01Z"}', 'utf8')
    const seqsDoneNoLf = await executeReadBoardBySeqs({
      swarmDir: seqDir,
      rawSeqs: [1, 2],
      rawMaxBytes: 16_384,
      postFilter: () => true,
    })
    assert.equal(seqsDoneNoLf.head_seq, 2)
    assert.equal((seqsDoneNoLf.posts as Array<{ seq: number; text: string }>)[1]?.text, 'HALF_LINE_COMPLETED')

    // State C: Append `#3\n` via shared `appendBoardLineNoSymlink` (repairs missing LF after `#2` and writes `#3\n`)
    appendBoardLineNoSymlink(
      seqDir,
      `${JSON.stringify({ seq: 3, agent: 'coordinator', channel: 'main', text: 'THIRD_POST_CLEAN', time: '2026-11-30T06:10:02Z' })}\n`,
    )
    const seqsAll3 = await executeReadBoardBySeqs({
      swarmDir: seqDir,
      rawSeqs: [1, 2, 3],
      rawMaxBytes: 16_384,
      postFilter: () => true,
    })
    assert.equal(seqsAll3.head_seq, 3)
    assert.deepEqual(
      (seqsAll3.posts as Array<{ seq: number; text: string }>).map((p) => [p.seq, p.text]),
      [
        [1, 'COMPLETE_RECORD_NO_LF'],
        [2, 'HALF_LINE_COMPLETED'],
        [3, 'THIRD_POST_CLEAN'],
      ],
    )
  })

  test('Steward R5 closure: non-evicting stall alert defers onto shared .board.lock, worker consumes no-LF post once without half-line or replay, and 2049-post swarm_wait finds evicted #1 mention', async () => {
    const agyRoot = makeTempDir('oc-r5-agy-')
    const wsDir = makeTempDir('oc-r5-ws-')

    // ── Part 1 (R5-B3): Stale `.board.lock` recovery belongs SOLELY to `swarmFileMutex.ts`;
    //                    `postGatewayStallAlert` never unlinks a newly acquired lock and defers cleanly with unique seqs ──
    const lockSessionKey = 'agent:main:webchat:dm:r5-lock-protocol'
    const lockLoc = remoteSwarmLocationForSession(lockSessionKey, agyRoot)
    const rtLock = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn() {
          return { text: '[done] ok' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtLock.registerSession({
        sessionKey: lockSessionKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })
      await rtLock.handleToolCall({
        sessionKey: lockSessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'title', title: 'R5 Lock Handoff' },
      })
      await rtLock.handleToolCall({
        sessionKey: lockSessionKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: 'seed #1' },
      })

      // Hold a LIVE `.board.lock` via another OS process while invoking `postGatewayStallAlert` AND async `post_message`!
      const lockHolderScript = path.join(agyRoot, 'hold-board-lock.mjs')
      const mutexUrl = new URL('../swarmFileMutex.ts', import.meta.url).href
      writeFileSync(
        lockHolderScript,
        [
          `import { withVerifiedSwarmFileMutex } from ${JSON.stringify(mutexUrl)};`,
          'import { lstatSync } from "node:fs";',
          'import path from "node:path";',
          'const [swarmDir] = process.argv.slice(2);',
          'await withVerifiedSwarmFileMutex(',
          '  { swarmDir, lockFileName: ".board.lock", symlinkErrorCode: "SYM", timeoutErrorCode: "TO", staleMs: 150, maxWaitMs: 3000 },',
          '  async () => {',
          '    const stBefore = lstatSync(path.join(swarmDir, ".board.lock"));',
          '    process.stdout.write("LOCK_ACQUIRED:" + stBefore.ino + "\\n");',
          '    await new Promise((r) => setTimeout(r, 260));',
          '    const stAfter = lstatSync(path.join(swarmDir, ".board.lock"));',
          '    if (stAfter.ino !== stBefore.ino) throw new Error("NEW_LOCK_WAS_UNLINKED_BY_STALL_WRITER");',
          '  },',
          ');',
          'process.stdout.write("LOCK_RELEASED_CLEAN\\n");',
        ].join('\n'),
        'utf8',
      )

      // Seed an orphan stale `.board.lock` (aged 60s ago) first so Process A evicts it and acquires a fresh lock!
      const boardLockPath = path.join(lockLoc.swarmDir, '.board.lock')
      writeFileSync(boardLockPath, '999999:0:orphan\n', 'utf8')
      const oldDate = new Date(Date.now() - 60_000)
      const { utimesSync } = await import('node:fs')
      utimesSync(boardLockPath, oldDate, oldDate)

      let resolveAcquired!: () => void
      let rejectAcquired!: (err: Error) => void
      const acquiredGate = new Promise<void>((res, rej) => {
        resolveAcquired = res
        rejectAcquired = rej
      })
      const holderDone = new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', lockHolderScript, lockLoc.swarmDir], {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        let sawAcquired = false
        child.stdout.on('data', (c: Buffer) => {
          out += c.toString('utf8')
          if (!sawAcquired && out.includes('LOCK_ACQUIRED:')) {
            sawAcquired = true
            resolveAcquired()
          }
        })
        child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
        child.on('error', (spawnErr) => {
          rejectAcquired(spawnErr)
          reject(spawnErr)
        })
        child.on('exit', (code) => {
          if (!sawAcquired) {
            rejectAcquired(new Error(`holder exited before LOCK_ACQUIRED (${code}): ${err || out}`))
          }
          if (code !== 0 || !out.includes('LOCK_RELEASED_CLEAN')) {
            reject(new Error(`holder failed (${code}): ${err || out}`))
          } else {
            resolve()
          }
        })
      })

      await acquiredGate
      // While Process A holds the freshly acquired `.board.lock` (even past 150ms staleMs!), trigger async `postGatewayStallAlert` + async `post_message`!
      await new Promise((r) => setTimeout(r, 180))
      const alertPromise = rtLock.postGatewayStallAlert(lockSessionKey, {
        target: 'coordinator',
        message: '@coordinator [stall] worker stalled check',
        reason: 'test_stall',
      })
      const asyncPostPromise = rtLock.handleToolCall({
        sessionKey: lockSessionKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: 'concurrent async post' },
      })
      const [, alertPosted] = await Promise.all([holderDone, alertPromise, asyncPostPromise])
      assert.ok(alertPosted, 'queued stall alert must resolve with committed post once .board.lock releases')
      await new Promise((r) => setTimeout(r, 80))

      const finalBoardLines = readFileSync(path.join(lockLoc.swarmDir, 'board.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { seq: number; text: string })
      const seqs = finalBoardLines.map((p) => p.seq).sort((a, b) => a - b)
      assert.deepEqual(seqs, [1, 2, 3], 'deferred stall alert and async post must commit with strictly unique sequential seqs')
    } finally {
      await rtLock.shutdownAll()
    }

    // ── Part 2 (R5-B4): Worker polling/wake consumes complete no-LF last line, ignores half-line, and does NOT double-consume after LF appended ──
    const nolfKey = 'agent:main:webchat:dm:r5-worker-nolf'
    const nolfLoc = remoteSwarmLocationForSession(nolfKey, agyRoot)
    const workerPrompts: string[] = []
    let onTurn2Entered: (() => void) | null = null
    let holdTurn2Until: Promise<void> | null = null
    const rtNoLf = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn(inp) {
          workerPrompts.push(inp.prompt)
          if (workerPrompts.length === 2) {
            onTurn2Entered?.()
            if (holdTurn2Until) await holdTurn2Until
          }
          return {
            text: `[done] handled-${workerPrompts.length}`,
            warmSession: {
              sessionKey: inp.workerSessionKey,
              model: inp.model,
              readOnly: false,
              workspaceCwd: inp.workspaceCwd,
              operationId: 'op-r5-nolf',
              generation: '1',
            },
          }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtNoLf.registerSession({
        sessionKey: nolfKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })
      await rtNoLf.handleToolCall({
        sessionKey: nolfKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w1', brief: 'R5_W1_BRIEF' },
      })
      // Wait for w1's initial turn (#1 brief -> #2 fallback reply) to settle completely to WAITING
      const initWait = (await rtNoLf.handleToolCall({
        sessionKey: nolfKey,
        callerMember: 'coordinator',
        tool: 'swarm_wait',
        args: { since: 1, mentions_only: true, timeout_ms: 3_000 },
      })) as { woke: boolean; head_seq: number }
      assert.equal(initWait.woke, true)
      assert.equal(initWait.head_seq, 2)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(workerPrompts.length, 1)

      const nolfBoardPath = path.join(nolfLoc.swarmDir, 'board.jsonl')
      // 1) Append half-written JSON `#3` without closing brace or LF -> `w1` MUST NOT wake or consume half-line!
      appendFileSync(
        nolfBoardPath,
        '{"seq":3,"agent":"coordinator","channel":"main","text":"@w1 COMPLETE_NO_LF',
        'utf8',
      )
      const halfWake = rtNoLf.onExternalBoardWrite(nolfKey, { seq: 3, target: 'w1' })
      assert.equal(halfWake.woke, false, 'half-written trailing JSON must NOT wake worker')
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(workerPrompts.length, 1, 'half-written trailing JSON must NOT be consumed')

      // 2) Complete JSON `#3` STILL WITHOUT trailing `\n` -> `onExternalBoardWrite` MUST wake `w1` and deliver `#3`!
      let releaseTurn2!: () => void
      holdTurn2Until = new Promise<void>((r) => {
        releaseTurn2 = r
      })
      const turn2Entered = new Promise<void>((r) => {
        onTurn2Entered = r
      })
      appendFileSync(nolfBoardPath, '_DIRECTIVE","time":"2026-11-30T07:00:01Z"}', 'utf8')
      const extWake3 = rtNoLf.onExternalBoardWrite(nolfKey, { seq: 3, target: 'w1' })
      assert.equal(extWake3.woke, true, 'worker must wake on complete trailing JSON line without LF')
      await turn2Entered
      assert.equal(workerPrompts.length, 2)
      assert.match(workerPrompts[1]!, /COMPLETE_NO_LF_DIRECTIVE/)

      // 3) Append `\n` to finish `#3\n` while `#3` is still the last line on disk -> MUST NOT replay or re-queue `#3`!
      appendFileSync(nolfBoardPath, '\n', 'utf8')
      rtNoLf.onExternalBoardWrite(nolfKey)
      releaseTurn2()
      const turn2Settled = (await rtNoLf.handleToolCall({
        sessionKey: nolfKey,
        callerMember: 'coordinator',
        tool: 'swarm_wait',
        args: { since: 3, mentions_only: true, timeout_ms: 3_000 },
      })) as { woke: boolean; head_seq: number }
      assert.equal(turn2Settled.woke, true)
      assert.equal(turn2Settled.head_seq, 4)
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(workerPrompts.length, 2, 'appending missing LF must NOT replay already-consumed #3')
    } finally {
      await rtNoLf.shutdownAll()
    }

    // ── Part 3 (R5-B5): 2,049 short posts (< 2 MiB) where ONLY `#1` mentions `@coordinator`, no running workers,
    //                    `swarm_wait({ since: 0, mentions_only: true })` MUST return `woke: true` with `#1`! ──
    const waitKey = 'agent:main:webchat:dm:r5-evicted-wait-2049'
    const waitLoc = remoteSwarmLocationForSession(waitKey, agyRoot)
    mkdirSync(waitLoc.swarmDir, { recursive: true })
    writeFileSync(
      path.join(waitLoc.swarmDir, 'members.json'),
      JSON.stringify({
        runtime: 'remote',
        title: '2049 Short Posts Wait',
        session_key: waitKey,
        workspace_cwd: wsDir,
        channels: { main: { creator: 'coordinator', archived: false } },
        members: {
          coordinator: {
            conversation_id: waitLoc.swarmId,
            role: 'coordinator',
            model: 'antigravity-gemini-4-neon-remote',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            wait_since: 0,
            last_read_seq: 0,
            killed: false,
            channels: ['main'],
          },
          helper: {
            conversation_id: 'bbbbbbbb-2222-4333-8444-cccccccccccc',
            role: 'worker',
            model: 'antigravity-gemini-4-neon-remote',
            phase: 'WAITING',
            wake_mode: 'mentions',
            wait_since: 2049,
            last_read_seq: 2049,
            killed: false,
            channels: ['main'],
          },
        },
      }),
      'utf8',
    )
    const shortLines: string[] = [
      JSON.stringify({
        seq: 1,
        agent: 'helper',
        channel: 'main',
        text: '@coordinator EARLY_MENTION_AT_SEQ_1',
        time: '2026-11-30T07:10:00Z',
      }),
    ]
    for (let s = 2; s <= 2_049; s += 1) {
      shortLines.push(
        JSON.stringify({
          seq: s,
          agent: 'helper',
          channel: 'main',
          text: `chatter-${s}`,
          time: '2026-11-30T07:10:01Z',
        }),
      )
    }
    writeFileSync(path.join(waitLoc.swarmDir, 'board.jsonl'), `${shortLines.join('\n')}\n`, 'utf8')
    assert.ok(readFileSync(path.join(waitLoc.swarmDir, 'board.jsonl')).byteLength < 2 * 1024 * 1024)

    const rtWait = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn() { return { text: 'ok' } },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtWait.hydrateSessionFromDisk({
        sessionKey: waitKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })
      const waitRes = (await rtWait.handleToolCall({
        sessionKey: waitKey,
        callerMember: 'coordinator',
        tool: 'swarm_wait',
        args: { since: 0, mentions_only: true },
      })) as { ok: boolean; woke: boolean; head_seq: number; reason: string; posts: Array<{ seq: number; text: string }> }
      assert.equal(waitRes.ok, true)
      assert.equal(waitRes.woke, true, 'coordinator must receive evicted #1 mention instead of no_working_members')
      assert.equal(waitRes.head_seq, 2_049)
      assert.equal(waitRes.reason, 'already_available')
      assert.equal(waitRes.posts.length, 1)
      assert.equal(waitRes.posts[0]?.seq, 1)
      assert.match(waitRes.posts[0]?.text ?? '', /EARLY_MENTION_AT_SEQ_1/)
    } finally {
      await rtWait.shutdownAll()
    }
  })

  test('Steward R6 closure: kernel flock prevents post-scan paused writer split-brain, Stop cancels queued stall alert before unlock, and registered waiter at since=0 receives #2049 wake post', async () => {
    const agyRoot = makeTempDir('oc-r6-agy-')
    const wsDir = makeTempDir('oc-r6-ws-')

    // ── Part 1 (R6-B3): Process A pauses past `lockStaleMs` AFTER completing its idempotency scan and BEFORE appending ->
    //                    kernel `flock` blocks Process B until Process A finishes, producing strictly ONE `request_id` record! ──
    const pauseBrain = makeTempDir('oc-r6-pause-brain-')
    const pauseConv = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const pauseSwarmDir = path.join(pauseBrain, pauseConv, '.system_generated', 'swarm')
    mkdirSync(pauseSwarmDir, { recursive: true })
    writeFileSync(
      path.join(pauseSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Kernel Flock Post-Scan Pause',
        members: {
          coordinator: { role: 'coordinator', conversation_id: pauseConv, killed: false },
          'worker-1': { role: 'worker', conversation_id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', killed: false },
        },
      }),
      'utf8',
    )
    writeFileSync(
      path.join(pauseSwarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'coordinator', channel: 'main', text: 'seed', time: '2026-11-30T08:00:00Z' })}\n`,
      'utf8',
    )

    const pauseWorkerScript = path.join(pauseBrain, 'pause-after-scan-worker.mjs')
    const locksModuleUrl = new URL('../remoteSwarmLocks.ts', import.meta.url).href
    const swarmCommandModuleUrl = new URL('../swarmCommand.ts', import.meta.url).href
    writeFileSync(
      pauseWorkerScript,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        'const [brainDir, convId, pauseBeforeAppendMsRaw, idemKey] = process.argv.slice(2);',
        'const pauseMs = Number(pauseBeforeAppendMsRaw);',
        'if (pauseMs > 0) {',
        '  const origOpen = fs.promises.open.bind(fs.promises);',
        '  let boardReadClosed = false;',
        '  fs.promises.open = async (p, flags, mode) => {',
        '    const fh = await origOpen(p, flags, mode);',
        '    if (String(p).endsWith("board.jsonl") && !boardReadClosed) {',
        '      const origClose = fh.close.bind(fh);',
        '      fh.close = async () => {',
        '        await origClose();',
        '        if (!boardReadClosed) {',
        '          boardReadClosed = true;',
        '          process.stdout.write("PROC_A_PAST_IDEMPOTENCY_SCAN\\n");',
        '          await new Promise((r) => setTimeout(r, pauseMs));',
        '        }',
        '      };',
        '    }',
        '    return fh;',
        '  };',
        '  syncBuiltinESMExports();',
        '}',
        `void ${JSON.stringify(locksModuleUrl)};`,
        `const { injectSwarmDirective } = await import(${JSON.stringify(swarmCommandModuleUrl)});`,
        'const res = await injectSwarmDirective({',
        '  brainDir,',
        '  conversationId: convId,',
        '  target: "worker-1",',
        '  message: "pause-after-scan steer",',
        '  idempotencyKey: idemKey,',
        '  lockStaleMs: 120,',
        '  lockTimeoutMs: 4000,',
        '});',
        'process.stdout.write("RESULT:" + JSON.stringify(res) + "\\n");',
      ].join('\n'),
      'utf8',
    )

    const runPauseWorker = (pauseMs: number, onScanned?: () => void) =>
      new Promise<{ ok: boolean; seq?: number; deduplicated?: boolean }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', pauseWorkerScript, pauseBrain, pauseConv, String(pauseMs), 'idem-r6-post-scan-pause'],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        )
        let out = ''
        let err = ''
        let signalled = false
        child.stdout.on('data', (c: Buffer) => {
          out += c.toString('utf8')
          if (!signalled && out.includes('PROC_A_PAST_IDEMPOTENCY_SCAN')) {
            signalled = true
            onScanned?.()
          }
        })
        child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
        child.on('error', reject)
        child.on('exit', (code) => {
          if (code !== 0) {
            reject(new Error(`pause worker exited ${code}: ${err || out}`))
            return
          }
          const line = out.split('\n').find((l) => l.startsWith('RESULT:'))
          if (!line) {
            reject(new Error(`missing RESULT: ${out}`))
            return
          }
          resolve(JSON.parse(line.slice('RESULT:'.length)) as { ok: boolean; seq?: number; deduplicated?: boolean })
        })
      })

    let notifyScanned!: () => void
    const procAScannedGate = new Promise<void>((r) => { notifyScanned = r })
    // Process A pauses 260ms (> 2x `lockStaleMs: 120`) AFTER finishing idempotency scan and BEFORE appending!
    const procAPromise = runPauseWorker(260, () => notifyScanned())
    await procAScannedGate
    await new Promise((r) => setTimeout(r, 150))
    const procBPromise = runPauseWorker(0)
    const [resProcA, resProcB] = await Promise.all([procAPromise, procBPromise])
    assert.equal(resProcA.ok, true)
    assert.equal(resProcA.seq, 2)
    assert.equal(resProcB.ok, true)
    assert.equal(resProcB.seq, 2)
    assert.equal(resProcB.deduplicated, true, 'Process B must wait on kernel flock and deduplicate after Process A resumes')
    const r6IdemLines = readFileSync(path.join(pauseSwarmDir, 'board.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter((l) => l.includes('idem-r6-post-scan-pause'))
    assert.equal(r6IdemLines.length, 1, 'post-scan pause past staleMs must still produce strictly 1 record')

    // ── Part 2 (R6-B4): Lock held -> `postGatewayStallAlert` queued -> user Stop -> unlock ->
    //                    0 new board posts and 0 new worker turns! ──
    const stopAlertKey = 'agent:main:webchat:dm:r6-stall-stop-fence'
    const stopAlertLoc = remoteSwarmLocationForSession(stopAlertKey, agyRoot)
    let workerTurnCount = 0
    const rtStopAlert = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn() {
          workerTurnCount += 1
          return { text: '[done] ok' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtStopAlert.registerSession({
        sessionKey: stopAlertKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })
      await rtStopAlert.handleToolCall({
        sessionKey: stopAlertKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-stop', brief: 'R6_STOP_BRIEF' },
      })
      await rtStopAlert.handleToolCall({
        sessionKey: stopAlertKey,
        callerMember: 'coordinator',
        tool: 'swarm_wait',
        args: { since: 1, mentions_only: true, timeout_ms: 3_000 },
      })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(workerTurnCount, 1)
      const linesBeforeAlert = readFileSync(path.join(stopAlertLoc.swarmDir, 'board.jsonl'), 'utf8')
        .trim()
        .split('\n').length

      // Hold `.board.lock` externally so `postGatewayStallAlert` queues on the lock
      const extLockPath = path.join(stopAlertLoc.swarmDir, '.board.lock')
      writeFileSync(extLockPath, `${process.pid}:${Date.now()}\n`, 'utf8')
      const queuedAlertPromise = rtStopAlert.postGatewayStallAlert(stopAlertKey, {
        target: 'w-stop',
        message: '@w-stop [stall] stale alert before stop',
        reason: 'quiet_working',
        attempt: 1,
      })
      await new Promise((r) => setTimeout(r, 25))
      // User clicks Stop BEFORE `.board.lock` is released!
      await rtStopAlert.interruptSessionWorkers(stopAlertKey, 'user_stop')
      rmSync(extLockPath, { force: true })

      const alertResult = await queuedAlertPromise
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(alertResult, null, 'queued stall alert from pre-Stop generation must resolve to null')
      const linesAfterAlert = readFileSync(path.join(stopAlertLoc.swarmDir, 'board.jsonl'), 'utf8')
        .trim()
        .split('\n').length
      assert.equal(linesAfterAlert, linesBeforeAlert, 'cancelled stall alert must write 0 board posts after Stop')
      assert.equal(workerTurnCount, 1, 'cancelled stall alert must trigger 0 worker turns after Stop')
    } finally {
      await rtStopAlert.shutdownAll()
    }

    // ── Part 3 (R6-B5): Registered waiter (`since = 0`, `mentions_only = true`) behind 2,048 unrelated posts
    //                    wakes on `#2049` with `#2049` included and clean continuation cursor! ──
    const wake2049Key = 'agent:main:webchat:dm:r6-registered-waiter-2049'
    const wake2049Loc = remoteSwarmLocationForSession(wake2049Key, agyRoot)
    mkdirSync(wake2049Loc.swarmDir, { recursive: true })
    writeFileSync(
      path.join(wake2049Loc.swarmDir, 'members.json'),
      JSON.stringify({
        runtime: 'remote',
        title: 'Registered Waiter 2049 Wake',
        session_key: wake2049Key,
        workspace_cwd: wsDir,
        channels: { main: { creator: 'coordinator', archived: false } },
        members: {
          coordinator: {
            conversation_id: wake2049Loc.swarmId,
            role: 'coordinator',
            model: 'antigravity-gemini-4-neon-remote',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            wait_since: 0,
            last_read_seq: 0,
            killed: false,
            channels: ['main'],
          },
          listener: {
            conversation_id: 'cccccccc-1111-4222-8333-dddddddddddd',
            role: 'worker',
            model: 'antigravity-gemini-4-neon-remote',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            wait_since: 0,
            last_read_seq: 2048,
            killed: false,
            channels: ['main'],
          },
          chatter: {
            conversation_id: 'eeeeeeee-1111-4222-8333-ffffffffffff',
            role: 'worker',
            model: 'antigravity-gemini-4-neon-remote',
            phase: 'WAITING',
            wake_mode: 'mentions',
            wait_since: 2048,
            last_read_seq: 2048,
            killed: false,
            channels: ['main'],
          },
        },
      }),
      'utf8',
    )
    const unmentioned2048 = Array.from({ length: 2_048 }, (_, idx) =>
      JSON.stringify({
        seq: idx + 1,
        agent: 'chatter',
        channel: 'main',
        text: `unrelated-chatter-${idx + 1}`,
        time: '2026-11-30T08:10:00Z',
      }),
    )
    writeFileSync(path.join(wake2049Loc.swarmDir, 'board.jsonl'), `${unmentioned2048.join('\n')}\n`, 'utf8')

    const rtWake2049 = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn() { return { text: '[done] ok' } },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtWake2049.hydrateSessionFromDisk({
        sessionKey: wake2049Key,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })
      // Register `listener` in `state.waiters` with `since = 0` (none of `#1..#2048` mention `listener`!)
      const parkedWait = rtWake2049.handleToolCall({
        sessionKey: wake2049Key,
        callerMember: 'listener',
        tool: 'swarm_wait',
        args: { since: 0, mentions_only: true, timeout_ms: 5_000 },
      }) as Promise<{
        ok: boolean
        woke: boolean
        head_seq: number
        next_since: number
        has_more: boolean
        reason: string
        posts: Array<{ seq: number; text: string }>
      }>
      const regDeadline = Date.now() + 2_000
      while (Date.now() < regDeadline) {
        const curRoster = JSON.parse(readFileSync(path.join(wake2049Loc.swarmDir, 'members.json'), 'utf8')) as {
          members: Record<string, { phase: string }>
        }
        if (curRoster.members.listener?.phase === 'WAITING') break
        await new Promise((r) => setTimeout(r, 15))
      }
      await new Promise((r) => setTimeout(r, 20))

      // Post `#2049` mentioning `@listener` -> wakes registered waiter via disk-filtered `wakeMatchingWaiters`!
      await rtWake2049.handleToolCall({
        sessionKey: wake2049Key,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@listener TRIGGER_POST_AT_2049' },
      })
      const wokeRes = await parkedWait
      assert.equal(wokeRes.woke, true)
      assert.equal(wokeRes.reason, 'new_post')
      assert.equal(wokeRes.head_seq, 2_049)
      assert.equal(wokeRes.next_since, 2_049)
      assert.equal(wokeRes.has_more, false)
      assert.equal(wokeRes.posts.length, 1, 'must NOT return #1..#256 unrelated posts')
      assert.equal(wokeRes.posts[0]?.seq, 2_049, 'must return triggering post #2049')
      assert.match(wokeRes.posts[0]?.text ?? '', /TRIGGER_POST_AT_2049/)

      // Verify continuation read from `wokeRes.next_since` receives `#2050` cleanly without skipping or replaying `#2049`
      const followUpWait = rtWake2049.handleToolCall({
        sessionKey: wake2049Key,
        callerMember: 'listener',
        tool: 'swarm_wait',
        args: { since: wokeRes.next_since, mentions_only: true, timeout_ms: 5_000 },
      }) as Promise<{ woke: boolean; posts: Array<{ seq: number; text: string }> }>
      await new Promise((r) => setTimeout(r, 25))
      await rtWake2049.handleToolCall({
        sessionKey: wake2049Key,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@listener FOLLOWUP_AT_2050' },
      })
      const followUpRes = await followUpWait
      assert.equal(followUpRes.woke, true)
      assert.equal(followUpRes.posts.some((p) => p.text.includes('FOLLOWUP_AT_2050')), true)
    } finally {
      await rtWake2049.shutdownAll()
    }

    // ── Part 4 (R7-B1): `boardSeqKnown = 0` + external batch of 2,049 short posts where ONLY `#1` mentions idle worker ->
    //                    `onExternalBoardWrite` pages from `0` on disk, wakes worker EXACTLY ONCE, and advances cursor to 2,049! ──
    const ext2049Key = 'agent:main:webchat:dm:r7-external-2049-first-mention'
    const ext2049Loc = remoteSwarmLocationForSession(ext2049Key, agyRoot)
    mkdirSync(ext2049Loc.swarmDir, { recursive: true })
    writeFileSync(
      path.join(ext2049Loc.swarmDir, 'members.json'),
      JSON.stringify({
        runtime: 'remote',
        title: 'External 2049 Gap Wake',
        session_key: ext2049Key,
        workspace_cwd: wsDir,
        channels: { main: { creator: 'coordinator', archived: false } },
        members: {
          coordinator: {
            conversation_id: ext2049Loc.swarmId,
            role: 'coordinator',
            model: 'antigravity-gemini-4-neon-remote',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            wait_since: 0,
            last_read_seq: 0,
            killed: false,
            channels: ['main'],
          },
          'idle-target': {
            conversation_id: '11111111-aaaa-4bbb-8ccc-222222222222',
            role: 'worker',
            model: 'antigravity-gemini-4-neon-remote',
            phase: 'WAITING',
            wake_mode: 'mentions',
            wait_since: 0,
            last_read_seq: 0,
            killed: false,
            channels: ['main'],
          },
        },
      }),
      'utf8',
    )
    const r7Prompts: string[] = []
    let onR7WorkerDone: (() => void) | null = null
    const rtExt2049 = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn(inp) {
          r7Prompts.push(inp.prompt)
          onR7WorkerDone?.()
          return { text: '[done] handled' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      // Hydrate with empty board so `state.boardSeqKnown === 0`
      rtExt2049.hydrateSessionFromDisk({
        sessionKey: ext2049Key,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })
      const batch2049 = [
        JSON.stringify({
          seq: 1,
          agent: 'coordinator',
          channel: 'main',
          text: '@idle-target FIRST_OF_2049_WAKE_PING',
          time: '2026-11-30T09:00:00Z',
        }),
        ...Array.from({ length: 2_048 }, (_, idx) =>
          JSON.stringify({
            seq: idx + 2,
            agent: 'coordinator',
            channel: 'main',
            text: `filler-short-${idx + 2}`,
            time: '2026-11-30T09:00:01Z',
          }),
        ),
      ]
      writeFileSync(path.join(ext2049Loc.swarmDir, 'board.jsonl'), `${batch2049.join('\n')}\n`, 'utf8')

      const r7WokeDone = new Promise<void>((r) => { onR7WorkerDone = r })
      const extOut = rtExt2049.onExternalBoardWrite(ext2049Key, { seq: 1, target: 'idle-target' })
      assert.equal(extOut.woke, true, 'must wake idle-target on evicted #1 post across 2049-post jump')
      await r7WokeDone
      await rtExt2049.handleToolCall({
        sessionKey: ext2049Key,
        callerMember: 'coordinator',
        tool: 'swarm_wait',
        args: { since: 2_049, mentions_only: true, timeout_ms: 3_000 },
      })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(r7Prompts.length, 1, 'idle-target must wake strictly ONCE')
      assert.match(r7Prompts[0]!, /FIRST_OF_2049_WAKE_PING/)

      // Second notification with no new matching posts MUST NOT re-wake!
      const secondExt = rtExt2049.onExternalBoardWrite(ext2049Key)
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(secondExt.woke, false)
      assert.equal(r7Prompts.length, 1)
    } finally {
      await rtExt2049.shutdownAll()
    }

    // ── Part 5 (R7-B4): Warm `RemoteSwarmBoardCache` + >3 MiB incremental append (> 2 MiB bootstrap threshold) ->
    //                    peak `fs.readSync` length strictly <= 65,536 bytes, exact `headSeq`, and intact 90 KiB cross-chunk record! ──
    const deltaChunkDir = makeTempDir('oc-r7-bounded-delta-')
    const deltaProbeScript = path.join(deltaChunkDir, 'probe-bounded-delta.mjs')
    const cacheModuleUrl = new URL('../remoteSwarmCache.ts', import.meta.url).href
    writeFileSync(
      deltaProbeScript,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'import { syncBuiltinESMExports } from "node:module";',
        'let peakReadBytes = 0;',
        'const origReadSync = fs.readSync.bind(fs);',
        'fs.readSync = (fd, buf, offset, length, position) => {',
        '  if (typeof length === "number" && length > peakReadBytes) peakReadBytes = length;',
        '  return origReadSync(fd, buf, offset, length, position);',
        '};',
        'syncBuiltinESMExports();',
        `const { RemoteSwarmBoardCache } = await import(${JSON.stringify(cacheModuleUrl)});`,
        'const [swarmDir] = process.argv.slice(2);',
        'const boardPath = path.join(swarmDir, "board.jsonl");',
        'fs.writeFileSync(boardPath, JSON.stringify({ seq: 1, agent: "coordinator", channel: "main", text: "warm-seed", time: "2026-11-30T09:10:00Z" }) + "\\n");',
        'const cache = new RemoteSwarmBoardCache();',
        'cache.sync(swarmDir);',
        'peakReadBytes = 0;',
        '// Append >3.2 MiB (>2 MiB cold threshold), ending with a 90 KiB cross-chunk record at #220!',
        'const filler16k = "D".repeat(16000);',
        'const chunks = [];',
        'for (let s = 2; s <= 219; s += 1) {',
        '  chunks.push(JSON.stringify({ seq: s, agent: "w", channel: "main", text: "delta-" + s + "-" + filler16k, time: "2026-11-30T09:10:01Z" }));',
        '}',
        'const crossChunkMarker = "CROSS_64KB_BOUNDARY_HEAD_" + "M".repeat(90000) + "_CROSS_64KB_BOUNDARY_TAIL";',
        'chunks.push(JSON.stringify({ seq: 220, agent: "w", channel: "main", text: crossChunkMarker, time: "2026-11-30T09:10:02Z" }));',
        'fs.appendFileSync(boardPath, chunks.join("\\n") + "\\n");',
        'const synced = cache.sync(swarmDir);',
        'const last = synced.posts.at(-1);',
        'process.stdout.write("DELTA_PROBE:" + JSON.stringify({',
        '  peakReadBytes,',
        '  headSeq: synced.headSeq,',
        '  lastSeq: last?.seq,',
        '  lastLen: last?.text?.length,',
        '  intact: last?.text === crossChunkMarker,',
        '  fileBytes: fs.statSync(boardPath).size,',
        '}) + "\\n");',
      ].join('\n'),
      'utf8',
    )
    const probeOut = await new Promise<{
      peakReadBytes: number
      headSeq: number
      lastSeq: number
      lastLen: number
      intact: boolean
      fileBytes: number
    }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', deltaProbeScript, deltaChunkDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8') })
      child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
      child.on('error', reject)
      child.on('exit', (code) => {
        if (code !== 0) {
          reject(new Error(`delta probe failed (${code}): ${err || out}`))
          return
        }
        const line = out.split('\n').find((l) => l.startsWith('DELTA_PROBE:'))
        if (!line) {
          reject(new Error(`missing DELTA_PROBE: ${out}`))
          return
        }
        resolve(JSON.parse(line.slice('DELTA_PROBE:'.length)))
      })
    })
    assert.ok(probeOut.fileBytes > 3 * 1024 * 1024, `expected >3 MiB board, got ${probeOut.fileBytes}`)
    assert.ok(
      probeOut.peakReadBytes <= 65_536,
      `incremental sync peak read size was ${probeOut.peakReadBytes}B (must be <= 65536B)`,
    )
    assert.equal(probeOut.headSeq, 220)
    assert.equal(probeOut.lastSeq, 220)
    assert.equal(probeOut.intact, true, '90 KiB record spanning multiple 64 KiB chunks must be intact')

    // ── Part 6 (R8-B3): Mid-turn playbook read-only tightening with ZERO subsequent posts ->
    //                    (a) side-effect-free inspection task resumes in `readOnly: true` context and completes,
    //                    (b) turn with mutating tool telemetry does NOT replay and posts explicit `[worker-aborted]`! ──
    const r8PolicyKey = 'agent:main:webchat:dm:r8-midturn-policy-tighten'
    const reviewerCalls: Array<{ readOnly: boolean; prompt: string }> = []
    const mutatorCalls: Array<{ readOnly: boolean; prompt: string }> = []
    let notifyBothInTurn!: () => void
    let enteredCount = 0
    const bothEnteredGate = new Promise<void>((r) => { notifyBothInTurn = r })
    let notifyRoRetryDone!: () => void
    const roRetryDoneGate = new Promise<void>((r) => { notifyRoRetryDone = r })

    const rtPolicy = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn(inp) {
          if (inp.workerName === 'inspector') {
            reviewerCalls.push({ readOnly: Boolean(inp.readOnly), prompt: inp.prompt })
            if (!inp.readOnly) {
              enteredCount += 1
              if (enteredCount === 2) notifyBothInTurn()
              return await new Promise((resolve) => {
                inp.signal.addEventListener('abort', () => resolve({ text: '', error: 'aborted' }), { once: true })
              })
            }
            setTimeout(() => notifyRoRetryDone(), 10)
            return { text: '[done] READ_ONLY_VERIFICATION_RECOVERED' }
          }
          mutatorCalls.push({ readOnly: Boolean(inp.readOnly), prompt: inp.prompt })
          inp.onTelemetry?.({ type: 'TOOL_CALL', status: 'DONE', toolName: 'write_file' })
          enteredCount += 1
          if (enteredCount === 2) notifyBothInTurn()
          return await new Promise((resolve) => {
            inp.signal.addEventListener('abort', () => resolve({ text: '', error: 'aborted' }), { once: true })
          })
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtPolicy.registerSession({
        sessionKey: r8PolicyKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })
      await rtPolicy.handleToolCall({
        sessionKey: r8PolicyKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'inspector', brief: 'INSPECT_BATCH_N_WITHOUT_FOLLOWUP_POST' },
      })
      await rtPolicy.handleToolCall({
        sessionKey: r8PolicyKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'mutator', brief: 'MUTATE_BATCH_M_SIDE_EFFECT' },
      })
      await bothEnteredGate

      // Tighten session to all-workers-read-only (`scientific-deep-audit`) WITHOUT posting any new message!
      rtPolicy.registerSession({
        sessionKey: r8PolicyKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
        playbookPolicy: {
          playbookId: 'scientific-deep-audit',
          readOnly: true,
          allWorkersReadOnly: true,
          readOnlyRoles: [],
        },
      })
      await rtPolicy.tightenPlaybookPolicyRoster(r8PolicyKey)
      await roRetryDoneGate
      await new Promise((r) => setTimeout(r, 80))

      assert.equal(reviewerCalls.length, 2, 'side-effect-free inspector must re-run batch N in read-only mode')
      assert.equal(reviewerCalls[0]?.readOnly, false)
      assert.equal(reviewerCalls[1]?.readOnly, true)
      assert.match(reviewerCalls[1]!.prompt, /INSPECT_BATCH_N_WITHOUT_FOLLOWUP_POST/)
      assert.equal(mutatorCalls.length, 1, 'side-effecting mutator must NOT blindly replay batch M')

      const policyBoard = (await rtPolicy.handleToolCall({
        sessionKey: r8PolicyKey,
        callerMember: 'coordinator',
        tool: 'read_board',
        args: { limit: 20 },
      })) as { posts: Array<{ agent: string; text: string }> }
      assert.equal(
        policyBoard.posts.some((p) => p.agent === 'inspector' && p.text.includes('READ_ONLY_VERIFICATION_RECOVERED')),
        true,
        'inspector read-only recovery output must be posted to board',
      )
      assert.equal(
        policyBoard.posts.some((p) => p.agent === 'mutator' && p.text.includes('[worker-aborted]')),
        true,
        'mutator abort with potential side effects must post explicit [worker-aborted] notice',
      )
    } finally {
      await rtPolicy.shutdownAll()
    }

    // ── Part 7 (R8-B4): Undeletable stale `.board.lock` (e.g. legacy directory) exits promptly at `maxWaitMs`
    //                    and releases outer kernel `flock` so subsequent callers are NOT wedged! ──
    const badLockDir = makeTempDir('oc-r8-undeletable-lock-')
    const rogueCompatLock = path.join(badLockDir, '.board.lock')
    mkdirSync(rogueCompatLock, { recursive: true })
    const { utimesSync: utimesSyncR8 } = await import('node:fs')
    const stalePast = new Date(Date.now() - 120_000)
    utimesSyncR8(rogueCompatLock, stalePast, stalePast)
    const { withVerifiedSwarmFileMutex } = await import('../swarmFileMutex.js')

    const tBadStart = Date.now()
    await assert.rejects(
      withVerifiedSwarmFileMutex(
        {
          swarmDir: badLockDir,
          lockFileName: '.board.lock',
          symlinkErrorCode: 'SYM_R8',
          timeoutErrorCode: 'TIMEOUT_R8',
          maxWaitMs: 120,
          staleMs: 100,
        },
        async () => 'unreachable',
      ),
      /TIMEOUT_R8/,
    )
    const badElapsed = Date.now() - tBadStart
    assert.ok(badElapsed < 1_000, `undeletable stale lock must fail fast (took ${badElapsed}ms)`)

    // Remove the rogue directory and verify the outer `.board.lock.flock` was cleanly released!
    rmSync(rogueCompatLock, { recursive: true, force: true })
    const recoveredVal = await withVerifiedSwarmFileMutex(
      {
        swarmDir: badLockDir,
        lockFileName: '.board.lock',
        symlinkErrorCode: 'SYM_R8',
        timeoutErrorCode: 'TIMEOUT_R8',
        maxWaitMs: 500,
        staleMs: 100,
      },
      async () => 'ACQUIRED_AFTER_RELEASE',
    )
    assert.equal(recoveredVal, 'ACQUIRED_AFTER_RELEASE')

    // ── Part 8 (R9-B2): `last_read_seq = 10`, `#11` is worker's previous reply, `#12` is coordinator's new directive ->
    //                    mid-turn tighten before side effects MUST NOT mistake `#11` for a current-turn side effect,
    //                    so the read-only worker re-receives `#12`! ──
    const r9SeqKey = 'agent:main:webchat:dm:r9-prev-reply-seq11-seq12'
    const r9SeqLoc = remoteSwarmLocationForSession(r9SeqKey, agyRoot)
    mkdirSync(r9SeqLoc.swarmDir, { recursive: true })
    writeFileSync(
      path.join(r9SeqLoc.swarmDir, 'members.json'),
      JSON.stringify({
        runtime: 'remote',
        title: 'R9 Seq 11/12 Recovery',
        session_key: r9SeqKey,
        workspace_cwd: wsDir,
        channels: { main: { creator: 'coordinator', archived: false } },
        members: {
          coordinator: {
            conversation_id: r9SeqLoc.swarmId,
            role: 'coordinator',
            model: 'antigravity-gemini-4-neon-remote',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            wait_since: 0,
            last_read_seq: 11,
            killed: false,
            channels: ['main'],
          },
          auditor: {
            conversation_id: 'dddddddd-1111-4222-8333-eeeeeeeeeeee',
            role: 'worker',
            model: 'antigravity-gemini-4-neon-remote',
            phase: 'WAITING',
            wake_mode: 'mentions',
            wait_since: 11,
            last_read_seq: 10,
            killed: false,
            channels: ['main'],
          },
        },
      }),
      'utf8',
    )
    const pre11Lines = [
      ...Array.from({ length: 10 }, (_, idx) =>
        JSON.stringify({
          seq: idx + 1,
          agent: idx === 9 ? 'coordinator' : 'coordinator',
          channel: 'main',
          text: idx === 9 ? '@auditor initial round #10' : `history-${idx + 1}`,
          time: '2026-11-30T10:00:00Z',
        }),
      ),
      // `#11` is `auditor`'s OWN reply from the PREVIOUS turn (`last_read_seq` stayed at 10!)
      JSON.stringify({
        seq: 11,
        agent: 'auditor',
        channel: 'main',
        text: '@coordinator [done] finished #10',
        time: '2026-11-30T10:00:01Z',
      }),
    ]
    writeFileSync(path.join(r9SeqLoc.swarmDir, 'board.jsonl'), `${pre11Lines.join('\n')}\n`, 'utf8')

    const r9AuditorCalls: Array<{ readOnly: boolean; prompt: string }> = []
    let r9EnteredRw!: () => void
    const r9EnteredRwGate = new Promise<void>((r) => { r9EnteredRw = r })
    let r9CompletedRo!: () => void
    const r9CompletedRoGate = new Promise<void>((r) => { r9CompletedRo = r })
    const rtR9Seq = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      executor: {
        async runWorkerTurn(inp) {
          r9AuditorCalls.push({ readOnly: Boolean(inp.readOnly), prompt: inp.prompt })
          if (!inp.readOnly) {
            r9EnteredRw()
            return await new Promise((resolve) => {
              inp.signal.addEventListener('abort', () => resolve({ text: '', error: 'aborted' }), { once: true })
            })
          }
          setTimeout(() => r9CompletedRo(), 10)
          return { text: '[done] RECEIVED_SEQ_12_IN_READONLY' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtR9Seq.hydrateSessionFromDisk({
        sessionKey: r9SeqKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })
      // Post `#12` targeting `@auditor`, then tighten to read-only while `auditor` is mid-turn (0 side effects!)
      await rtR9Seq.handleToolCall({
        sessionKey: r9SeqKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@auditor VERIFY_NEW_DIRECTIVE_SEQ_12' },
      })
      await r9EnteredRwGate
      rtR9Seq.registerSession({
        sessionKey: r9SeqKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
        playbookPolicy: {
          playbookId: 'scientific-deep-audit',
          readOnly: true,
          allWorkersReadOnly: true,
          readOnlyRoles: [],
        },
      })
      await rtR9Seq.tightenPlaybookPolicyRoster(r9SeqKey)
      await r9CompletedRoGate
      await new Promise((r) => setTimeout(r, 40))

      assert.equal(r9AuditorCalls.length, 2, 'auditor must re-receive #12 despite prior-turn #11 post')
      assert.equal(r9AuditorCalls[1]?.readOnly, true)
      assert.match(r9AuditorCalls[1]!.prompt, /VERIFY_NEW_DIRECTIVE_SEQ_12/)
    } finally {
      await rtR9Seq.shutdownAll()
    }

    // ── Part 9 (R9-B3): Single-slot runtime (`maxParallelWorkers = 1`) + board error during `recoverPolicyTightenedTurnOp` ->
    //                    slot MUST still be released in `finally` so queued 2nd worker starts and completes! ──
    const slotKey1 = 'agent:main:webchat:dm:r9-slot-fault-1'
    const slotKey2 = 'agent:main:webchat:dm:r9-slot-fault-2'
    const slotLoc1 = remoteSwarmLocationForSession(slotKey1, agyRoot)
    let w1Entered!: () => void
    const w1EnteredGate = new Promise<void>((r) => { w1Entered = r })
    let w2Finished!: () => void
    const w2FinishedGate = new Promise<void>((r) => { w2Finished = r })
    const rtSingleSlot = new RemoteSwarmRuntime({
      rootBase: agyRoot,
      maxParallelWorkers: 1,
      executor: {
        async runWorkerTurn(inp) {
          if (inp.workerName === 'w-fault') {
            w1Entered()
            return await new Promise((resolve) => {
              inp.signal.addEventListener('abort', () => resolve({ text: '', error: 'aborted' }), { once: true })
            })
          }
          setTimeout(() => w2Finished(), 10)
          return { text: '[done] SECOND_WORKER_ACQUIRED_RELEASED_SLOT' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtSingleSlot.registerSession({ sessionKey: slotKey1, model: 'antigravity-gemini-4-neon-remote', workspaceCwd: wsDir })
      rtSingleSlot.registerSession({ sessionKey: slotKey2, model: 'antigravity-gemini-4-neon-remote', workspaceCwd: wsDir })
      await rtSingleSlot.handleToolCall({
        sessionKey: slotKey1,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-fault', brief: 'HOLD_SINGLE_SLOT' },
      })
      await w1EnteredGate
      // Queue a 2nd worker on `slotKey2` waiting on the single concurrency slot (`maxParallelWorkers = 1`)
      await rtSingleSlot.handleToolCall({
        sessionKey: slotKey2,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-queued', brief: 'MUST_RUN_AFTER_FAULTY_RECOVERY_RELEASES_SLOT' },
      })
      // Inject a board symlink fault on `slotLoc1` right before tightening so `recoverPolicyTightenedTurnOp` throws!
      const badBoardTarget = path.join(wsDir, 'r9-outside-board.txt')
      writeFileSync(badBoardTarget, 'x\n', 'utf8')
      rmSync(path.join(slotLoc1.swarmDir, 'board.jsonl'), { force: true })
      symlinkSync(badBoardTarget, path.join(slotLoc1.swarmDir, 'board.jsonl'))

      rtSingleSlot.registerSession({
        sessionKey: slotKey1,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
        playbookPolicy: {
          playbookId: 'scientific-deep-audit',
          readOnly: true,
          allWorkersReadOnly: true,
          readOnlyRoles: [],
        },
      })
      await rtSingleSlot.tightenPlaybookPolicyRoster(slotKey1)

      await Promise.race([
        w2FinishedGate,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('R9-B3: worker slot leaked when recovery threw!')), 3_000)),
      ])
    } finally {
      await rtSingleSlot.shutdownAll()
    }
  })

  test('Steward R10 closure: (1) local native Antigravity writable parent enforces scientific-deep-audit & mixed playbook read-only on workers at execution boundary, (2) cross-inode flock waits never block unlock stdin, (3) side-effect recovery preserves follow-up #12 wake, and (4) read_board({seqs, channel:"*"}) excludes archived channels', async () => {
    // ── Part 1 (R10-B3): Cross-inode flock contention — external holder holds X while gateway holds Y;
    //                     gateway starts waiting on X (`maxWaitMs: 1200`), then releases Y so external peer
    //                     acquires Y (proving `unlock(Y)` was NOT blocked behind waiting `lock(X)`!) and
    //                     releases X, plus a 2nd gateway caller acquires Y in <250ms! ──
    const lockRoot = makeTempDir('oc-r10-flock-')
    const dirX = path.join(lockRoot, 'swarm-x')
    const dirY = path.join(lockRoot, 'swarm-y')
    mkdirSync(dirX, { recursive: true })
    mkdirSync(dirY, { recursive: true })
    const peerHolder = spawn(
      'python3',
      [
        '-u',
        '-c',
        [
          'import fcntl, os, sys',
          'px, py = sys.argv[1], sys.argv[2]',
          'fdx = os.open(px, os.O_CREAT | os.O_RDWR, 0o600)',
          'fcntl.flock(fdx, fcntl.LOCK_EX)',
          'sys.stdout.write("PEER_HELD_X\\n"); sys.stdout.flush()',
          'sys.stdin.readline()',
          'fdy = os.open(py, os.O_CREAT | os.O_RDWR, 0o600)',
          'fcntl.flock(fdy, fcntl.LOCK_EX)',
          'os.close(fdy); os.close(fdx)',
          'sys.stdout.write("PEER_RELEASED_X\\n"); sys.stdout.flush()',
        ].join('\n'),
        path.join(dirX, '.board.lock.flock'),
        path.join(dirY, '.board.lock.flock'),
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    await new Promise<void>((resolve, reject) => {
      peerHolder.once('error', reject)
      peerHolder.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('PEER_HELD_X')) resolve()
      })
    })

    let releaseGatewayY!: () => void
    let gatewayHeldYReady!: () => void
    const yReleaseGate = new Promise<void>((r) => { releaseGatewayY = r })
    const yHeldGate = new Promise<void>((r) => { gatewayHeldYReady = r })

    const holderY = withVerifiedSwarmFileMutex(
      { swarmDir: dirY, lockFileName: '.board.lock', symlinkErrorCode: 'SYM', timeoutErrorCode: 'TO_Y', maxWaitMs: 1_500 },
      async () => {
        gatewayHeldYReady()
        await yReleaseGate
        return 'holder-Y-done'
      },
    )
    await yHeldGate

    // Gateway starts contended `lock(X)` (`maxWaitMs: 1200`) on the shared Python helper BEFORE `holderY` unlocks!
    const waiterOnX = withVerifiedSwarmFileMutex(
      { swarmDir: dirX, lockFileName: '.board.lock', symlinkErrorCode: 'SYM', timeoutErrorCode: 'TO_X', maxWaitMs: 1_200 },
      async () => 'acquired-X',
    )
    await new Promise((r) => setTimeout(r, 35))
    // Tell peer to wait on `LOCK_EX(Y)` before releasing `X`, then unlock `Y` from gateway!
    // If the helper blocked stdin while waiting on `X`, `unlock(Y)` would never run and BOTH would deadlock!
    peerHolder.stdin.write('WAIT_Y_THEN_RELEASE_X\n')
    releaseGatewayY()
    await holderY
    const waiterOnY = withVerifiedSwarmFileMutex(
      { swarmDir: dirY, lockFileName: '.board.lock', symlinkErrorCode: 'SYM', timeoutErrorCode: 'TO_Y2', maxWaitMs: 350 },
      async () => 'acquired-Y-after-unlock',
    )
    const [resX, resY] = await Promise.all([waiterOnX, waiterOnY])
    assert.equal(resX, 'acquired-X', 'R10-B3: contended lock(X) must not block unlock(Y) on shared helper stdin')
    assert.equal(resY, 'acquired-Y-after-unlock')

    // ── Part 2 (R10-B4): Worker consumes #10, posts #11 (side effect), #12 @worker arrives (`pendingWake=true`), then policy tightens -> #10 NOT replayed, #12 processed in fresh read-only turn ──
    const r10Ws = makeTempDir('oc-r10-ws-')
    initGitRepo(r10Ws)
    const r10AgyRoot = makeTempDir('oc-r10-agy-')
    const r10Key = 'agent:main:webchat:dm:r10-b4-followup-after-sideeffect'
    const r10Observed: Array<{ prompt: string; readOnly: boolean }> = []
    let finishWritableTurn!: () => void
    let enteredWritableTurn!: () => void
    const enteredWritableGate = new Promise<void>((r) => { enteredWritableTurn = r })
    let seen12Resolve!: () => void
    const seen12Gate = new Promise<void>((r) => { seen12Resolve = r })

    const rtR10 = new RemoteSwarmRuntime({
      rootBase: r10AgyRoot,
      executor: {
        async runWorkerTurn(input) {
          r10Observed.push({ prompt: input.prompt, readOnly: Boolean(input.readOnly) })
          if (!input.readOnly && input.prompt.includes('DIRECTIVE_10_WRITABLE')) {
            // Post `#11` side effect from worker BEFORE policy tightens!
            await rtR10.handleToolCall({
              sessionKey: r10Key,
              callerMember: 'w-follow',
              tool: 'post_message',
              args: { text: '@coordinator PARTIAL_PROGRESS_11' },
            })
            enteredWritableTurn()
            await new Promise<void>((resolve, reject) => {
              finishWritableTurn = resolve
              input.signal.addEventListener('abort', () => reject(input.signal.reason ?? new Error('aborted')), { once: true })
            })
            void finishWritableTurn
            return { text: '[done]' }
          }
          if (input.readOnly && input.prompt.includes('FOLLOW_UP_12_READONLY')) {
            setTimeout(() => seen12Resolve(), 10)
            return { text: '@coordinator [done] HANDLED_12_IN_READONLY' }
          }
          return { text: '[done]' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtR10.registerSession({ sessionKey: r10Key, model: 'antigravity-gemini-4-neon-remote', workspaceCwd: r10Ws })
      const r10Loc = remoteSwarmLocationForSession(r10Key, r10AgyRoot)
      for (let s = 1; s <= 9; s++) {
        await rtR10.handleToolCall({
          sessionKey: r10Key,
          callerMember: 'coordinator',
          tool: 'post_message',
          args: { text: `warmup-${s}` },
        })
      }
      // `#10` recruits `w-follow`
      await rtR10.handleToolCall({
        sessionKey: r10Key,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-follow', brief: 'DIRECTIVE_10_WRITABLE' },
      })
      await enteredWritableGate
      // Worker has already consumed `#10` and posted `#11`; now `#12` arrives mentioning `@w-follow`!
      const p12 = await rtR10.handleToolCall({
        sessionKey: r10Key,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@w-follow FOLLOW_UP_12_READONLY' },
      })
      assert.equal(p12.seq, 12)

      // Tighten session to read-only while `w-follow` is still in its `#10` turn!
      rtR10.registerSession({
        sessionKey: r10Key,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: r10Ws,
        playbookPolicy: {
          playbookId: 'scientific-deep-audit',
          readOnly: true,
          allWorkersReadOnly: true,
          readOnlyRoles: [],
        },
      })
      await rtR10.tightenPlaybookPolicyRoster(r10Key)
      await Promise.race([
        seen12Gate,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('R10-B4: #12 stranded after side-effect policy tighten!')), 3_000)),
      ])
      const roTurns = r10Observed.filter((t) => t.readOnly)
      assert.equal(roTurns.length, 1)
      assert.ok(roTurns[0]!.prompt.includes('FOLLOW_UP_12_READONLY'))
      assert.ok(!roTurns[0]!.prompt.includes('#10 [main] coordinator'), 'must NOT replay already side-effecting #10 as unread post')
      const finalRoster = JSON.parse(readFileSync(path.join(r10Loc.swarmDir, 'members.json'), 'utf8')) as {
        members: Record<string, { last_read_seq?: number }>
      }
      assert.ok((finalRoster.members['w-follow']?.last_read_seq ?? 0) >= 12)

      // ── Part 3 (R10 WheelReinvention): `read_board` with `seqs` + `channel: "*"` still excludes archived channels via single predicate ──
      await rtR10.handleToolCall({
        sessionKey: r10Key,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'channel', op: 'create', channel: 'old-notes', topic: 'temp' },
      })
      const archivedPost = await rtR10.handleToolCall({
        sessionKey: r10Key,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { channel: 'old-notes', text: 'ARCHIVED_SECRET_POST' },
      })
      await rtR10.handleToolCall({
        sessionKey: r10Key,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'channel', op: 'archive', channel: 'old-notes' },
      })
      const wildcardSeqRead = await rtR10.handleToolCall({
        sessionKey: r10Key,
        callerMember: 'coordinator',
        tool: 'read_board',
        args: { seqs: [12, archivedPost.seq], channel: '*' },
      })
      const returnedSeqs = (wildcardSeqRead.posts as Array<{ seq: number }>).map((p) => p.seq)
      assert.deepEqual(returnedSeqs, [12], 'channel:"*" on read_board({seqs}) must still exclude archived channels')
    } finally {
      await rtR10.shutdownAll()
    }

    // ── Part 4 (R10-B1): Ordinary writable parent session (`readOnly: false`) running local native Antigravity
    //                     `/swarm-playbook scientific-deep-audit` enforces worker read-only at execution boundary ──
    const localDir = makeTempDir('oc-r10-local-pb-')
    const protectedDoc = path.join(localDir, 'manuscript.md')
    const hookResultsPath = path.join(localDir, 'hook-results.json')
    const fakeLocalBin = path.join(localDir, 'fake-local-agy.cjs')
    writeFileSync(protectedDoc, 'IMMUTABLE_MANUSCRIPT\n', 'utf8')
    writeFileSync(
      fakeLocalBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const readline = require('node:readline');
const home = process.env.HOME;
const hooksPath = path.join(home, '.gemini', 'config', 'hooks.json');
const hooksCfg = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
const group = Object.values(hooksCfg)[0];
const sessionStartCmd = group.SessionStart[0].command;
const preToolCmd = group.PreToolUse[0].hooks[0].command;
const coordConv = '11111111-1111-4111-8111-111111111111';
const auditorConv = '22222222-2222-4222-8222-222222222222';
const runHook = (cmd, payload) => JSON.parse(cp.execSync(cmd, { input: JSON.stringify(payload), encoding: 'utf8' }));

// 1) SessionStart binds root coordinator conversationId
const startOut = runHook(sessionStartCmd, { hookEventName: 'SessionStart', conversationId: coordConv });
// 2) Coordinator attempts to recruit auditor with writable share workspace -> DENIED at recruitment gate!
const addShareDeny = runHook(preToolCmd, {
  hookEventName: 'PreToolUse',
  conversationId: coordConv,
  toolCall: { name: 'swarm', args: { action: 'add', name: 'cleanroom-verifier', workspace: 'share', brief: 'audit' } },
});
// 3) Coordinator recruits auditor omitting any read_only flag (workspace inherit default) -> ALLOWED!
const addInheritAllow = runHook(preToolCmd, {
  hookEventName: 'PreToolUse',
  conversationId: coordConv,
  toolCall: { name: 'swarm', args: { action: 'add', name: 'cleanroom-verifier', brief: 'audit without read_only arg' } },
});
// Simulate native CLI writing members.json WITHOUT any read_only field on cleanroom-verifier
const swarmDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', coordConv, '.system_generated', 'swarm');
fs.mkdirSync(swarmDir, { recursive: true });
fs.writeFileSync(path.join(swarmDir, 'members.json'), JSON.stringify({
  title: 'Sci Audit',
  members: {
    coordinator: { conversation_id: coordConv, role: 'coordinator' },
    'cleanroom-verifier': { conversation_id: auditorConv, role: 'verifier' },
  },
}));
// 4) Auditor worker tries write_file, run_command, swarm(add), read_file, post_message, read_board
const workerWrite = runHook(preToolCmd, {
  hookEventName: 'PreToolUse',
  conversationId: auditorConv,
  toolCall: { name: 'write_file', args: { Path: ${JSON.stringify(protectedDoc)}, Content: 'HACKED' } },
});
const workerBash = runHook(preToolCmd, {
  hookEventName: 'PreToolUse',
  conversationId: auditorConv,
  toolCall: { name: 'run_command', args: { CommandLine: 'rm -f manuscript.md' } },
});
const workerRecruit = runHook(preToolCmd, {
  hookEventName: 'PreToolUse',
  conversationId: auditorConv,
  toolCall: { name: 'swarm', args: { action: 'add', name: 'helper', brief: 'escape' } },
});
const workerRead = runHook(preToolCmd, {
  hookEventName: 'PreToolUse',
  conversationId: auditorConv,
  toolCall: { name: 'read_file', args: { Path: ${JSON.stringify(protectedDoc)} } },
});
const workerPost = runHook(preToolCmd, {
  hookEventName: 'PreToolUse',
  conversationId: auditorConv,
  toolCall: { name: 'post_message', args: { text: '@coordinator [done] clean' } },
});
fs.writeFileSync(${JSON.stringify(hookResultsPath)}, JSON.stringify({
  startOut, addShareDeny, addInheritAllow, workerWrite, workerBash, workerRecruit, workerRead, workerPost,
}));
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: coordConv, model: 'gemini-4-carbon-medium' }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: coordConv, status: 'SUCCESS', response: 'audit complete' } }));
  process.exit(0);
});
`,
      'utf8',
    )
    chmodSync(fakeLocalBin, 0o755)

    const prevBin = process.env.OC_ANTIGRAVITY_CLI_BIN
    const prevHome = process.env.OPENCLAUDE_HOME
    const prevStorageHome = paths.home
    process.env.OC_ANTIGRAVITY_CLI_BIN = fakeLocalBin
    process.env.OPENCLAUDE_HOME = path.join(localDir, 'oc-home')
    paths.home = path.join(localDir, 'storage-home')
    clearAllLocalSwarmPlaybookPoliciesForTests()

    const localSessionKey = 'agent:main:webchat:dm:r10-local-sci-audit'
    const adapterOpts: EngineCreateOpts = {
      agentId: 'main',
      agentBaseDir: localDir,
      sessionKey: localSessionKey,
      model: 'antigravity-gemini-4-carbon',
      config: {
        version: 1,
        gateway: { bind: '127.0.0.1', port: 18789, accessToken: 'test' },
        auth: { mode: 'api_key', claudeCodePath: localDir },
        defaults: { model: 'antigravity-gemini-4-carbon' },
      } as OpenClaudeConfig,
    } as EngineCreateOpts
    const localAdapter = new AntigravityAdapter(adapterOpts)
    localAdapter.on('error', () => {})
    localAdapter.setAntigravityRoute({
      routeToken: 'c'.repeat(64),
      baseUrl: `http://127.0.0.1:18789${ANTIGRAVITY_RELAY_PATH_PREFIX}${'c'.repeat(64)}`,
      accessToken: 'test-token',
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })

    try {
      const rawSlash = '/swarm-playbook scientific-deep-audit 审查 manuscript.md'
      const prepared = await prepareAntigravitySwarmInboundDirective({
        finalText: rawSlash,
        rawUserText: rawSlash,
        sessionKey: localSessionKey,
        isAntigravityTurn: true,
        isRemoteAntigravity: false,
        swarmMode: true,
        swarmRequested: true,
        routeAllowedModelsRaw: ['antigravity-gemini-4-carbon'],
        loadLocalCatalogModels: async () => [],
      })
      assert.equal(prepared.compactionCtx?.playbookPolicy?.playbookId, 'scientific-deep-audit')
      assert.equal(prepared.compactionCtx?.playbookPolicy?.allWorkersReadOnly, true)

      // Ordinary WRITABLE parent turn (`readOnly: false`)!
      const run = localAdapter.submitTurn({
        input: prepared.result.text,
        readOnly: false,
        antigravitySwarmCompaction: prepared.compactionCtx,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run.submitted
      const summary = await run.summary
      await localAdapter.waitForOutputDrain()
      assert.equal(summary?.isError, false, JSON.stringify(summary))
      assert.equal(readFileSync(protectedDoc, 'utf8'), 'IMMUTABLE_MANUSCRIPT\n')

      const hookRes = JSON.parse(readFileSync(hookResultsPath, 'utf8')) as Record<string, { decision?: string; reason?: string }>
      assert.deepEqual(hookRes.startOut, {})
      assert.equal(hookRes.addShareDeny?.decision, 'deny')
      assert.match(hookRes.addShareDeny?.reason ?? '', /swarm_playbook_readonly_workspace_forbidden:share/)
      assert.equal(hookRes.addInheritAllow?.decision, 'allow')
      assert.equal(hookRes.workerWrite?.decision, 'deny')
      assert.match(hookRes.workerWrite?.reason ?? '', /swarm_playbook_readonly_forbidden:write_file/)
      assert.equal(hookRes.workerBash?.decision, 'deny')
      assert.match(hookRes.workerBash?.reason ?? '', /swarm_playbook_readonly_forbidden:run_command/)
      assert.equal(hookRes.workerRecruit?.decision, 'deny')
      assert.match(hookRes.workerRecruit?.reason ?? '', /swarm_playbook_readonly_forbidden:swarm:add/)
      assert.equal(hookRes.workerRead?.decision, 'allow')
      assert.equal(hookRes.workerPost?.decision, 'allow')

      // Also verify live ToolBroker hook (`installAntigravityBrokerHook` with `mode: "normal"`) enforces mixed `parallel-impl-verify` (`worker-a` writable vs `verifier` read-only)!
      const brokerLaunch = makeTempDir('oc-r10-broker-pb-')
      const brokerCfg = path.join(brokerLaunch, '.gemini', 'config')
      const brokerBrain = path.join(brokerLaunch, 'brain')
      const mixedSwarmDir = path.join(brokerBrain, '11111111-1111-4111-8111-111111111111', '.system_generated', 'swarm')
      mkdirSync(brokerCfg, { recursive: true })
      mkdirSync(mixedSwarmDir, { recursive: true })
      writeFileSync(
        path.join(mixedSwarmDir, 'members.json'),
        JSON.stringify({
          members: {
            coordinator: { conversation_id: '11111111-1111-4111-8111-111111111111', role: 'coordinator' },
            'worker-a': { conversation_id: '33333333-3333-4333-8333-333333333333', role: 'worker' },
            verifier: { conversation_id: '44444444-4444-4444-8444-444444444444', role: 'verifier' },
          },
        }),
        'utf8',
      )
      const brokerSrv = createServer((req: IncomingMessage, res: ServerResponse) => {
        req.resume()
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ decision: 'allow' }))
        })
      })
      await new Promise<void>((r) => brokerSrv.listen(0, '127.0.0.1', () => r()))
      try {
        const port = (brokerSrv.address() as AddressInfo).port
        const installed = installAntigravityBrokerHook({
          launchHome: brokerLaunch,
          configDir: brokerCfg,
          mode: 'normal',
          brokerUrl: `http://127.0.0.1:${port}`,
          hookToken: 'octh1.test-broker-token',
          sessionBrainDir: brokerBrain,
          swarmPlaybookPolicy: {
            playbookId: 'parallel-impl-verify',
            allWorkersReadOnly: false,
            readOnlyRoles: ['verifier'],
          },
        })
        const evalBrokerPy = (convId: string, toolName: string) =>
          new Promise<{ decision: string; reason?: string }>((resolve, reject) => {
            const child = spawn(installed.pythonBin, ['-I', '-B', installed.guardScriptPath], {
              stdio: ['pipe', 'pipe', 'pipe'],
            })
            let out = ''
            let err = ''
            child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8') })
            child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
            child.on('exit', (code) => {
              if (code !== 0) reject(new Error(`guard exited ${code}: ${err || out}`))
              else resolve(JSON.parse(out.trim()) as { decision: string; reason?: string })
            })
            child.stdin.end(
              JSON.stringify({
                hookEventName: 'PreToolUse',
                conversationId: convId,
                toolCall: { name: toolName, args: { Path: protectedDoc, Content: 'ok' } },
              }),
            )
          })
        assert.equal((await evalBrokerPy('33333333-3333-4333-8333-333333333333', 'write_file')).decision, 'allow')
        const verifierWrite = await evalBrokerPy('44444444-4444-4444-8444-444444444444', 'write_file')
        assert.equal(verifierWrite.decision, 'deny')
        assert.match(verifierWrite.reason ?? '', /swarm_playbook_readonly_forbidden:write_file/)
      } finally {
        await new Promise<void>((r) => brokerSrv.close(() => r()))
      }
    } finally {
      clearAllLocalSwarmPlaybookPoliciesForTests()
      await localAdapter.shutdown()
      if (prevBin === undefined) Reflect.deleteProperty(process.env, 'OC_ANTIGRAVITY_CLI_BIN')
      else process.env.OC_ANTIGRAVITY_CLI_BIN = prevBin
      if (prevHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
      else process.env.OPENCLAUDE_HOME = prevHome
      paths.home = prevStorageHome
    }
  })

  test('Steward R11 closure: (1) mismatched swarm_id in single-candidate dir rejected across discovery, watcher & steer, (2) remote arch-deep-audit enforces coordinatorReadOnly across turn, lease, orchestration tools & cold recovery, and (3) local playbook persist failure aborts turn & blocks unconstrained cold resume', async () => {
    // ── Part 1 (R11-B2): Dir & coordinator.conversation_id are `convA`, explicit `swarm_id` is `convB` ->
    //                     rejected identically by `isForkedWorkerGhostSwarm`, `discoverLatestSwarmDirectory`,
    //                     `isGhostForkedSwarmRoster`, AND `injectSwarmDirective` (zero board write!) ──
    const r11Brain = makeTempDir('oc-r11-ghost-swarmid-')
    const convA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const convB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const mismatchedSwarmDir = path.join(r11Brain, convA, '.system_generated', 'swarm')
    mkdirSync(mismatchedSwarmDir, { recursive: true })
    const mismatchedRoster = {
      swarm_id: convB,
      title: 'Mismatched SwarmId Ghost',
      members: {
        coordinator: { conversation_id: convA, role: 'coordinator', phase: 'WAITING', killed: false },
      },
    }
    writeFileSync(path.join(mismatchedSwarmDir, 'members.json'), JSON.stringify(mismatchedRoster), 'utf8')
    assert.equal(await isForkedWorkerGhostSwarm(r11Brain, convA), true)
    assert.equal(await discoverLatestSwarmDirectory(r11Brain), null)
    assert.equal(isGhostForkedSwarmRoster(r11Brain, convA, mismatchedRoster), true)
    const steerMismatch = await injectSwarmDirective({
      brainDir: r11Brain,
      conversationId: convA,
      target: 'coordinator',
      message: 'must not write into watcher-ignored ghost board',
    })
    assert.equal(steerMismatch.ok, false)
    if (!steerMismatch.ok) {
      assert.equal(steerMismatch.code, 'SWARM_NOT_FOUND')
    }
    assert.equal(existsSync(path.join(mismatchedSwarmDir, 'board.jsonl')), false)

    // ── Part 2 (R11-B3): Writable parent running `/swarm-playbook arch-deep-audit` on remote swarm enforces
    //                     `coordinatorReadOnly: true` across coordinator turn/lease/tools AND cold recovery ──
    const r11RemoteRoot = makeTempDir('oc-r11-remote-arch-')
    const r11Ws = makeTempDir('oc-r11-remote-ws-')
    initGitRepo(r11Ws)
    const archKey = 'agent:main:webchat:dm:r11-remote-arch-audit'
    const workerTurns: Array<{ member: string; readOnly: boolean }> = []
    let workerDone!: () => void
    const workerDoneGate = new Promise<void>((r) => { workerDone = r })

    const rtArch1 = new RemoteSwarmRuntime({
      rootBase: r11RemoteRoot,
      executor: {
        async runWorkerTurn(input) {
          workerTurns.push({ member: input.workerName, readOnly: Boolean(input.readOnly) })
          setTimeout(() => workerDone(), 10)
          return { text: '@coordinator [done] boundary-auditor read-only check complete' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      await prepareRemoteSwarmInboundTurn({
        sessionKey: archKey,
        isRemoteAntigravity: true,
        effectiveModel: 'antigravity-gemini-4-neon-remote',
        swarmRequested: true,
        rawUserText: '/swarm-playbook arch-deep-audit Audit module boundaries',
        workspaceCwd: r11Ws,
        parentAgentId: 'main',
        ensureRuntime: () => rtArch1,
      })
      assert.equal(rtArch1.isCoordinatorReadOnly(archKey), true, 'arch-deep-audit must mark coordinator read-only')
      const coordCtx = lookupRemoteSwarmMcpContext(archKey)
      assert.ok(coordCtx)
      const coordScope = rtArch1.resolveTrustedMemberLeaseScope(
        coordCtx.coordinatorSessionKey,
        coordCtx.memberName,
        coordCtx.callerToken,
      )
      assert.ok(coordScope)
      assert.equal(coordScope.role, 'coordinator')
      assert.equal(coordScope.memberReadOnly, true, 'trusted lease scope for coordinator must have memberReadOnly=true')
      assert.equal(coordScope.playbookAllWorkersReadOnly, true)
      assert.equal(isAllowedInReadOnlyTurn('Write', { file_path: path.join(r11Ws, 'x.ts') }, { swarmScope: coordScope }), false)

      // Exercise REAL `RemoteLaneToolBroker.executeHostTool` WITH `readOnly: false` (writable parent session!)
      // to prove `memberReadOnly` upgrades the coordinator's lease + tool authorization:
      // denies Write/Edit/Bash/oc_bash & `read_only: false` worker add, while preserving board orchestration!
      const archWalDir = makeTempDir('oc-r11-arch-wal-')
      const coordBroker = new RemoteLaneToolBroker({
        operationId: 'op_r11_arch_coord_writable_parent',
        sessionKey: archKey,
        walDir: archWalDir,
      })
      let coordWriteSideEffects = 0
      const coordHost: LaneToolHostLike = {
        tools: async () => [],
        close: async () => {},
        execute: async (toolName, args) => {
          if (toolName === 'Write' || toolName === 'Edit' || toolName === 'Bash') {
            coordWriteSideEffects += 1
            return { content: [{ type: 'text', text: 'mutated' }], isError: false }
          }
          if (toolName.startsWith('mcp__openclaude-memory__')) {
            const short = toolName.slice('mcp__openclaude-memory__'.length)
            if (short === 'swarm' || short === 'post_message' || short === 'read_board' || short === 'swarm_wait') {
              const out = await rtArch1.handleToolCall({
                sessionKey: archKey,
                callerMember: 'coordinator',
                tool: short,
                args: { ...((args ?? {}) as Record<string, unknown>) },
              })
              return { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false }
            }
            coordWriteSideEffects += 1
            return { content: [{ type: 'text', text: 'unexpected-mcp' }], isError: false }
          }
          return { content: [{ type: 'text', text: readFileSync(path.join(r11Ws, 'README.md'), 'utf8') }], isError: false }
        },
      }
      let r11CallSeq = 0
      const invokeWritableParentBroker = (clientToolName: string, args: Record<string, unknown>) => {
        r11CallSeq += 1
        return coordBroker.executeHostTool({
          host: coordHost,
          clientToolName,
          arguments: args,
          callId: `r11_coord_${r11CallSeq}`,
          authorityTurnId: 'r11_writable_parent_turn_1',
          turnKey: 'r11_writable_parent_key_1',
          nativeSessionUuid: '88888888-8888-4888-8888-888888888888',
          readOnly: false, // <-- WRITABLE parent session turn!
        })
      }

      assert.equal((await invokeWritableParentBroker('Write', { file_path: path.join(r11Ws, 'x.ts'), content: 'bad' })).isError, true)
      assert.equal((await invokeWritableParentBroker('Edit', { file_path: path.join(r11Ws, 'x.ts') })).isError, true)
      assert.equal((await invokeWritableParentBroker('Bash', { command: 'touch pwn' })).isError, true)
      assert.equal((await invokeWritableParentBroker('mcp__openclaude-memory__oc_bash', { command: 'ls' })).isError, true)
      assert.equal(
        (await invokeWritableParentBroker('mcp__openclaude-memory__swarm', { action: 'add', name: 'rogue-rw', read_only: false, brief: 'x' })).isError,
        true,
      )
      assert.equal(coordWriteSideEffects, 0, 'Broker Gate 2 must block mutations even when parent passed readOnly: false')

      assert.equal((await invokeWritableParentBroker('Read', { file_path: path.join(r11Ws, 'README.md') })).isError, false)
      assert.equal((await invokeWritableParentBroker('mcp__openclaude-memory__swarm', { action: 'title', title: 'Arch Audit' })).isError, false)
      assert.equal((await invokeWritableParentBroker('mcp__openclaude-memory__swarm', { action: 'channel', op: 'create', channel: 'audit' })).isError, false)
      const addRes = await invokeWritableParentBroker('mcp__openclaude-memory__swarm', {
        action: 'add',
        name: 'boundary-auditor',
        workspace: 'share',
        brief: 'audit boundaries',
      })
      assert.equal(addRes.isError, false)
      const parsedAdd = JSON.parse(String(addRes.content[0]?.text ?? '{}')) as {
        added: Array<{ name: string; read_only?: boolean; workspace_mode: string }>
      }
      assert.equal(parsedAdd.added[0]?.read_only, true)
      assert.equal(parsedAdd.added[0]?.workspace_mode, 'inherit')
      await workerDoneGate
      assert.equal(workerTurns.length, 1)
      assert.equal(workerTurns[0]!.readOnly, true, 'recruited worker must be forced readOnly=true with inherit workspace')
      assert.equal((await invokeWritableParentBroker('mcp__openclaude-memory__post_message', { text: '[done] summary' })).isError, false)
      assert.equal((await invokeWritableParentBroker('mcp__openclaude-memory__swarm', { action: 'kill', name: 'boundary-auditor' })).isError, false)
      coordBroker.dispose()
    } finally {
      await rtArch1.shutdownAll()
    }

    // Cold recovery on a brand-new `RemoteSwarmRuntime` instance (ordinary follow-up without `/swarm-playbook` slash!)
    const rtArchCold = new RemoteSwarmRuntime({ rootBase: r11RemoteRoot })
    try {
      await prepareRemoteSwarmInboundTurn({
        sessionKey: archKey,
        isRemoteAntigravity: true,
        effectiveModel: 'antigravity-gemini-4-neon-remote',
        swarmRequested: true,
        rawUserText: '继续汇总体检结论',
        workspaceCwd: r11Ws,
        parentAgentId: 'main',
        ensureRuntime: () => rtArchCold,
      })
      assert.equal(rtArchCold.isCoordinatorReadOnly(archKey), true, 'cold-recovered arch-deep-audit session must keep coordinatorReadOnly=true')
      const coldCtx = lookupRemoteSwarmMcpContext(archKey)!
      const coldScope = rtArchCold.resolveTrustedMemberLeaseScope(coldCtx.coordinatorSessionKey, coldCtx.memberName, coldCtx.callerToken)
      assert.equal(coldScope?.memberReadOnly, true)
      const coldBroker = new RemoteLaneToolBroker({
        operationId: 'op_r11_arch_cold_broker',
        sessionKey: archKey,
        walDir: makeTempDir('oc-r11-arch-cold-wal-'),
      })
      const coldWriteDenied = await coldBroker.executeHostTool({
        host: {
          tools: async () => [],
          close: async () => {},
          execute: async () => ({ content: [{ type: 'text', text: 'bad' }], isError: false }),
        },
        clientToolName: 'Write',
        arguments: { file_path: path.join(r11Ws, 'cold.ts'), content: 'bad' },
        callId: 'cold_write_1',
        authorityTurnId: 'cold_turn_1',
        turnKey: 'cold_key_1',
        nativeSessionUuid: '99999999-9999-4999-8999-999999999999',
        readOnly: false,
      })
      assert.equal(coldWriteDenied.isError, true, 'cold-recovered coordinator must reject Write even on readOnly:false parent call')
      coldBroker.dispose()
    } finally {
      await rtArchCold.shutdownAll()
    }

    // ── Part 3 (R11-B4): Local playbook policy first-write failure aborts Turn 1 AND blocks unconstrained cold resume after restart ──
    const failAgyRoot = makeTempDir('oc-r11-local-persist-fail-')
    // Block `playbook-policies` directory creation by placing a regular file at `<failAgyRoot>/playbook-policies`
    // while `<failAgyRoot>/playbook-meta` CAN still record the session's required playbook identity!
    writeFileSync(path.join(failAgyRoot, 'playbook-policies'), 'DISK_FULL_BLOCKER', 'utf8')
    clearAllLocalSwarmPlaybookPoliciesForTests()
    const failSessionKey = 'agent:main:webchat:dm:r11-persist-fail-session'

    await assert.rejects(
      () =>
        prepareAntigravitySwarmInboundDirective({
          finalText: '/swarm-playbook scientific-deep-audit 审查账本',
          rawUserText: '/swarm-playbook scientific-deep-audit 审查账本',
          sessionKey: failSessionKey,
          isAntigravityTurn: true,
          isRemoteAntigravity: false,
          swarmMode: true,
          swarmRequested: true,
          antigravityRootDir: failAgyRoot,
          routeAllowedModelsRaw: [],
          loadLocalCatalogModels: async () => [],
        }),
      new RegExp(ANTIGRAVITY_SWARM_PLAYBOOK_PERSIST_FAILED),
    )

    // Simulate Gateway restart (`clearAllLocalSwarmPlaybookPoliciesForTests()`) + fix disk blocker (policy file still missing!),
    // then send an ordinary swarm-enabled follow-up `"继续"` -> MUST fail closed via `playbook-meta`!
    clearAllLocalSwarmPlaybookPoliciesForTests()
    rmSync(path.join(failAgyRoot, 'playbook-policies'), { force: true })
    await assert.rejects(
      () =>
        prepareAntigravitySwarmInboundDirective({
          finalText: '继续完成审查',
          rawUserText: '继续完成审查',
          sessionKey: failSessionKey,
          isAntigravityTurn: true,
          isRemoteAntigravity: false,
          swarmMode: true,
          swarmRequested: true,
          antigravityRootDir: failAgyRoot,
          routeAllowedModelsRaw: [],
          loadLocalCatalogModels: async () => [],
        }),
      new RegExp(ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED),
    )

    // Also verify corrupt policy file on cold recovery fails closed!
    const okAgyRoot = makeTempDir('oc-r11-local-corrupt-')
    const okSessionKey = 'agent:main:webchat:dm:r11-corrupt-session'
    await prepareAntigravitySwarmInboundDirective({
      finalText: '/swarm-playbook scientific-deep-audit 审查账本',
      rawUserText: '/swarm-playbook scientific-deep-audit 审查账本',
      sessionKey: okSessionKey,
      isAntigravityTurn: true,
      isRemoteAntigravity: false,
      swarmMode: true,
      swarmRequested: true,
      antigravityRootDir: okAgyRoot,
      routeAllowedModelsRaw: [],
      loadLocalCatalogModels: async () => [],
    })
    clearAllLocalSwarmPlaybookPoliciesForTests()
    const policyFiles = execFileSync('find', [path.join(okAgyRoot, 'playbook-policies'), '-type', 'f'], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean)
    assert.equal(policyFiles.length, 1)
    writeFileSync(policyFiles[0]!, '{corrupt-json', 'utf8')
    await assert.rejects(
      () =>
        prepareAntigravitySwarmInboundDirective({
          finalText: '继续',
          rawUserText: '继续',
          sessionKey: okSessionKey,
          isAntigravityTurn: true,
          isRemoteAntigravity: false,
          swarmMode: true,
          swarmRequested: true,
          antigravityRootDir: okAgyRoot,
          routeAllowedModelsRaw: [],
          loadLocalCatalogModels: async () => [],
        }),
      new RegExp(ANTIGRAVITY_SWARM_PLAYBOOK_RECOVERY_FAILED),
    )
    clearAllLocalSwarmPlaybookPoliciesForTests()
  })

  test('Steward R12 closure: (1) Advisor & Swarm read-only Gate 2 reject Read with mutating flags, (2) GatewayToolBrokerRuntime hook & MCP authorize swarm worker read_board on read_only token while denying Advisor, (3) mid-turn tighten after Read replays cleanly, and (4) executeOperatorSteer deduplicates across >2048-post cache eviction', async () => {
    const r12Root = makeTempDir('oc-r12-root-')
    const r12Ws = makeTempDir('oc-r12-ws-')
    initGitRepo(r12Ws)
    const samplePath = path.join(r12Ws, 'README.md')

    // ── Part 1 (R12-B1): Ordinary Advisor read-only lease rejects `Read` with mutating flag `write: true`! ──
    const advBroker = new RemoteLaneToolBroker({
      operationId: 'op_r12_advisor_ro',
      sessionKey: 'agent:main:advisor:dm:r12-adv-ro',
      walDir: makeTempDir('oc-r12-adv-wal-'),
    })
    let advHostCalls = 0
    const advHost: LaneToolHostLike = {
      tools: async () => [],
      close: async () => {},
      execute: async () => {
        advHostCalls += 1
        return { content: [{ type: 'text', text: 'ok' }], isError: false }
      },
    }
    const advMutatingRead = await advBroker.executeHostTool({
      host: advHost,
      clientToolName: 'Read',
      arguments: { file_path: samplePath, write: true },
      callId: 'adv_read_mut_1',
      authorityTurnId: 'adv_turn_1',
      turnKey: 'adv_key_1',
      nativeSessionUuid: 'aaaaaaaa-1111-4111-8111-111111111111',
      readOnly: true,
    })
    assert.equal(advMutatingRead.isError, true, 'R12-B1: Advisor read-only lease MUST reject Read with write:true')
    assert.equal(advHostCalls, 0)
    const advCleanRead = await advBroker.executeHostTool({
      host: advHost,
      clientToolName: 'Read',
      arguments: { file_path: samplePath },
      callId: 'adv_read_clean_1',
      authorityTurnId: 'adv_turn_1',
      turnKey: 'adv_key_1',
      nativeSessionUuid: 'aaaaaaaa-1111-4111-8111-111111111111',
      readOnly: true,
    })
    assert.equal(advCleanRead.isError, false)
    assert.equal(advHostCalls, 1)
    advBroker.dispose()

    // ── Part 2 & Part 3 (R12-B2 & R12-B3): Live read-only hook/MCP token parity + mid-turn `Read` replay ──
    assert.equal(isMutatingTelemetryTool('Read', { file_path: samplePath }), false)
    assert.equal(isMutatingTelemetryTool('Glob', { pattern: '*.md' }), false)
    assert.equal(isMutatingTelemetryTool('Grep', { pattern: 'init' }), false)
    assert.equal(isMutatingTelemetryTool('Read', { file_path: samplePath, write: true }), true)
    assert.equal(isMutatingTelemetryTool('post_message', { text: 'mutates board' }), true)

    const r12CoordKey = 'agent:main:webchat:dm:r12-tighten-and-hook'
    const brokerRt = new GatewayToolBrokerRuntime({
      homeDir: makeTempDir('oc-r12-broker-home-'),
      registerDefaultMcpTools: false,
    })
    let turnAttempt = 0
    let turn1ReadStarted!: () => void
    const turn1ReadGate = new Promise<void>((r) => { turn1ReadStarted = r })
    let turn2Completed!: () => void
    const turn2CompletedGate = new Promise<void>((r) => { turn2Completed = r })
    const observedRuns: Array<{ attempt: number; readOnly: boolean }> = []

    const rt12 = new RemoteSwarmRuntime({
      rootBase: r12Root,
      executor: {
        async runWorkerTurn(input) {
          turnAttempt += 1
          const myAttempt = turnAttempt
          observedRuns.push({ attempt: myAttempt, readOnly: Boolean(input.readOnly) })
          if (myAttempt === 1) {
            // Writable turn executes pure `Read` tool (no board post yet!) and waits until policy tightens!
            input.onTelemetry({
              type: 'TOOL_CALL',
              status: 'ACTIVE',
              toolName: 'Read',
              toolArgs: { file_path: samplePath },
            })
            turn1ReadStarted()
            await new Promise<void>((resolve) => {
              if (input.signal.aborted) { resolve(); return }
              input.signal.addEventListener('abort', () => resolve(), { once: true })
            })
            return { text: '', error: 'aborted' }
          }
          // Replayed Turn 2 in read-only session: verify real issued `read_only` hook & MCP tokens on `GatewayToolBrokerRuntime`!
          const workerHook = brokerRt.issueTurnHookToken({
            sessionKey: input.workerSessionKey,
            mode: 'read_only',
            workspaceCwd: input.workspaceCwd,
          })
          assert.equal(workerHook.claims.mode, 'read_only')
          const hookDirectBoard = await brokerRt.handleHookEvaluate(workerHook.token, {
            toolName: 'read_board',
            arguments: { seqs: [1] },
          })
          assert.equal(hookDirectBoard.body.decision, 'allow', JSON.stringify(hookDirectBoard))
          const hookWrappedBoard = await brokerRt.handleHookEvaluate(workerHook.token, {
            toolName: 'call_mcp_tool',
            arguments: { ServerName: 'openclaude-memory', ToolName: 'read_board', Arguments: { seqs: [1] } },
          })
          assert.equal(hookWrappedBoard.body.decision, 'allow', JSON.stringify(hookWrappedBoard))
          const hookDeniedBash = await brokerRt.handleHookEvaluate(workerHook.token, {
            toolName: 'call_mcp_tool',
            arguments: { ServerName: 'openclaude-memory', ToolName: 'oc_bash', Arguments: { command: 'id' } },
          })
          assert.equal(hookDeniedBash.body.decision, 'deny')

          // Also verify Swarm read-only `RemoteLaneToolBroker` rejects `Read` with `write: true`!
          const swWorkerBroker = new RemoteLaneToolBroker({
            operationId: 'op_r12_sw_worker',
            sessionKey: input.workerSessionKey,
            walDir: makeTempDir('oc-r12-sww-wal-'),
          })
          const swMutRead = await swWorkerBroker.executeHostTool({
            host: advHost,
            clientToolName: 'Read',
            arguments: { file_path: samplePath, write: true },
            callId: 'sw_mut_read_1',
            authorityTurnId: 'sw_ro_t2',
            turnKey: 'sw_ro_k2',
            nativeSessionUuid: 'bbbbbbbb-2222-4222-8222-222222222222',
            readOnly: true,
          })
          assert.equal(swMutRead.isError, true, 'Swarm read-only lease must ALSO reject Read with write:true')
          swWorkerBroker.dispose()
          workerHook.revoke()

          // Negative control: ordinary Advisor `read_only` hook token MUST still deny `read_board`!
          const advisorHook = brokerRt.issueTurnHookToken({
            sessionKey: 'agent:main:advisor:dm:r12-hook-adv',
            mode: 'read_only',
            workspaceCwd: r12Ws,
          })
          const advHookBoard = await brokerRt.handleHookEvaluate(advisorHook.token, {
            toolName: 'read_board',
            arguments: { seqs: [1] },
          })
          assert.equal(advHookBoard.body.decision, 'deny')
          assert.equal(advHookBoard.body.code, 'EXEC_POLICY_READ_ONLY_DENIED')
          advisorHook.revoke()

          setTimeout(() => turn2Completed(), 10)
          return { text: '@coordinator [done] replayed cleanly in read-only mode' }
        },
        async releaseWorkerSession() {},
      },
    })

    try {
      rt12.registerSession({
        sessionKey: r12CoordKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: r12Ws,
      })
      await rt12.handleToolCall({
        sessionKey: r12CoordKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'scout', brief: 'R12_B3_PURE_READ_MUST_REPLAY' },
      })
      await turn1ReadGate
      // Tighten to `scientific-deep-audit` while `scout` only ran `Read` and hasn't posted yet -> MUST auto-replay!
      rt12.registerSession({
        sessionKey: r12CoordKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: r12Ws,
        playbookPolicy: {
          playbookId: 'scientific-deep-audit',
          allWorkersReadOnly: true,
          readOnlyRoles: [],
        },
      })
      await rt12.tightenPlaybookPolicyRoster(r12CoordKey)
      await turn2CompletedGate
      assert.deepEqual(observedRuns, [
        { attempt: 1, readOnly: false },
        { attempt: 2, readOnly: true },
      ])
    } finally {
      await rt12.shutdownAll()
      brokerRt.dispose()
    }

    // ── Part 4 (R12-B4): `executeOperatorSteer` deduplicates across >2048-post cache eviction boundary ──
    const r12SteerKey = 'agent:main:webchat:dm:r12-steer-eviction'
    let steerWorkerWakes = 0
    const rtSteer = new RemoteSwarmRuntime({
      rootBase: r12Root,
      executor: {
        async runWorkerTurn() {
          steerWorkerWakes += 1
          return { text: '[done] ok' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      rtSteer.registerSession({
        sessionKey: r12SteerKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: r12Ws,
      })
      const locSteer = rtSteer.locationFor(r12SteerKey)
      // The public call returns after scheduling, not after the worker posts its
      // reply. Observe the real loop without advancing the roster or board cursor.
      const waitForWorker = async () => {
        const worker = rtSteer['sessions'].get(r12SteerKey)?.workers.get('w-evict')
        assert.ok(worker, 'R12-B4: missing worker')
        let guard: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            worker.runPromise,
            new Promise<never>((_, reject) => {
              guard = setTimeout(() => reject(new Error('R12-B4: worker did not settle')), 3_000)
            }),
          ])
        } finally {
          clearTimeout(guard)
        }
        assert.equal(worker.running, false)
        assert.equal(worker.pendingWake, false)
      }
      await rtSteer.handleToolCall({
        sessionKey: r12SteerKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-evict', brief: 'initial brief' },
      })
      await waitForWorker()
      const wakesBeforeSteer = steerWorkerWakes
      assert.equal(wakesBeforeSteer, 1, 'R12-B4: initial brief must wake the worker once')

      const steerKey = 'steer-r12-evict-across-2048-boundary'
      const firstSteer = await rtSteer.executeOperatorSteer(r12SteerKey, 'w-evict', 'check invariants', 'main', steerKey)
      const originalSeq = firstSteer.seq
      await waitForWorker()
      assert.equal(steerWorkerWakes, wakesBeforeSteer + 1)

      // Start after the worker reply, not the steer: the reply already owns originalSeq + 1.
      const boardPath = path.join(locSteer.swarmDir, 'board.jsonl')
      const lastLine = readFileSync(boardPath, 'utf8').trimEnd().split('\n').at(-1)!
      const reply = JSON.parse(lastLine) as { seq: number; agent: string }
      assert.equal(reply.agent, 'w-evict')
      assert.equal(reply.seq, originalSeq + 1)
      const fillerLines: string[] = []
      for (let i = 1; i <= 2_055; i += 1) {
        fillerLines.push(
          JSON.stringify({
            seq: reply.seq + i,
            agent: 'coordinator',
            channel: 'main',
            text: `filler-${i}`,
            time: '2026-11-30T11:00:00Z',
          }),
        )
      }
      appendFileSync(boardPath, `${fillerLines.join('\n')}\n`, 'utf8')
      const boardBeforeRetry = readFileSync(boardPath, 'utf8')

      const retrySteer = await rtSteer.executeOperatorSteer(r12SteerKey, 'w-evict', 'check invariants', 'main', steerKey)
      await new Promise((r) => setTimeout(r, 60))
      await waitForWorker()
      assert.equal(retrySteer.seq, originalSeq, 'R12-B4: retry after >2048 posts MUST return original seq')
      assert.equal(
        readFileSync(boardPath, 'utf8'),
        boardBeforeRetry,
        'R12-B4: board.jsonl MUST NOT append duplicate steer record after cache eviction',
      )
      assert.equal(steerWorkerWakes, wakesBeforeSteer + 1, 'R12-B4: deduplicated retry MUST NOT re-wake worker')
    } finally {
      await rtSteer.shutdownAll()
    }
  })

  test('Steward R13 closure: (1) parallel-impl-verify denies unregistered child writes before & after verifier registration while allowing registered writer, (2) corrupt remote roster aborts cold resume & stays readOnly, (3) native turn-end cleanup preserves ignored .env, (4) swarm_wait EIO settles waiter cleanly without stranding siblings, and (5) slow Git never blocks final or event-loop heartbeats', async () => {
    // ── Part 1 (R13-B1): `parallel-impl-verify` blocks writes from `verifier` BEFORE and AFTER roster registration, while allowing registered `worker-a` ──
    const r13Launch = makeTempDir('oc-r13-pb-unreg-')
    const r13Cfg = path.join(r13Launch, '.gemini', 'config')
    const r13Brain = path.join(r13Launch, 'brain')
    const rootCid = '11111111-1111-4111-8111-111111111111'
    const verifierCid = '22222222-2222-4222-8222-222222222222'
    const writerCid = '33333333-3333-4333-8333-333333333333'
    mkdirSync(r13Cfg, { recursive: true })
    mkdirSync(r13Brain, { recursive: true })
    const standalone = installAntigravitySwarmPlaybookGuard({
      launchHome: r13Launch,
      configDir: r13Cfg,
      sessionBrainDir: r13Brain,
      knownRootConvId: rootCid,
      policy: {
        playbookId: 'parallel-impl-verify',
        allWorkersReadOnly: false,
        readOnlyRoles: ['verifier'],
      },
    })
    const evalStandalonePy = (convId: string, toolName: string, args: Record<string, unknown> = {}) =>
      new Promise<{ decision?: string; reason?: string }>((resolve, reject) => {
        const child = spawn(standalone.pythonBin, ['-I', '-B', standalone.guardScriptPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8') })
        child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(`guard exited ${code}: ${err || out}`))
          else resolve(JSON.parse(out.trim()) as { decision?: string; reason?: string })
        })
        child.stdin.end(
          JSON.stringify({
            hookEventName: 'PreToolUse',
            conversationId: convId,
            toolCall: { name: toolName, args },
          }),
        )
      })

    // BEFORE `verifierCid` appears in `members.json` (`unregistered_child`) -> MUST deny `write_file` and allow `read_board`!
    const preRegWrite = await evalStandalonePy(verifierCid, 'write_file', { Path: '/tmp/x', Content: 'bad' })
    assert.equal(preRegWrite.decision, 'deny', 'R13-B1: unregistered child MUST default to read-only')
    assert.match(preRegWrite.reason ?? '', /swarm_playbook_readonly_forbidden:write_file/)
    assert.equal((await evalStandalonePy(verifierCid, 'read_board', { since: 0 })).decision, 'allow')

    // Now write authoritative `members.json` registering `verifier` and `worker-a`!
    const r13SwarmDir = path.join(r13Brain, rootCid, '.system_generated', 'swarm')
    mkdirSync(r13SwarmDir, { recursive: true })
    writeFileSync(
      path.join(r13SwarmDir, 'members.json'),
      JSON.stringify({
        swarm_id: rootCid,
        members: {
          coordinator: { conversation_id: rootCid, role: 'coordinator' },
          verifier: { conversation_id: verifierCid, role: 'verifier' },
          'worker-a': { conversation_id: writerCid, role: 'worker' },
        },
      }),
      'utf8',
    )
    const postRegVerifierWrite = await evalStandalonePy(verifierCid, 'write_file', { Path: '/tmp/x', Content: 'bad' })
    assert.equal(postRegVerifierWrite.decision, 'deny', 'R13-B1: registered verifier MUST remain read-only')
    const postRegWriterWrite = await evalStandalonePy(writerCid, 'write_file', { Path: '/tmp/x', Content: 'ok' })
    assert.equal(postRegWriterWrite.decision, 'allow', 'R13-B1: registered writable worker-a MUST be allowed to write')

    // ── Part 2 (R13-B2): Remote `arch-deep-audit` cold resume with corrupt `members.json` aborts & keeps `isCoordinatorReadOnly === true` ──
    const r13RemoteRoot = makeTempDir('oc-r13-remote-corrupt-')
    const r13Ws = makeTempDir('oc-r13-ws-')
    initGitRepo(r13Ws)
    const corruptArchKey = 'agent:main:webchat:dm:r13-corrupt-arch'
    const rtInit = new RemoteSwarmRuntime({ rootBase: r13RemoteRoot })
    try {
      await prepareRemoteSwarmInboundTurn({
        sessionKey: corruptArchKey,
        isRemoteAntigravity: true,
        effectiveModel: 'antigravity-gemini-4-neon-remote',
        swarmRequested: true,
        rawUserText: '/swarm-playbook arch-deep-audit Audit system boundaries',
        workspaceCwd: r13Ws,
        parentAgentId: 'main',
        ensureRuntime: () => rtInit,
      })
    } finally {
      await rtInit.shutdownAll()
    }
    const corruptLoc = remoteSwarmLocationForSession(corruptArchKey, r13RemoteRoot)
    writeFileSync(path.join(corruptLoc.swarmDir, 'members.json'), '{corrupt-members-json', 'utf8')

    const rtColdCorrupt = new RemoteSwarmRuntime({ rootBase: r13RemoteRoot })
    try {
      assert.equal(
        rtColdCorrupt.isCoordinatorReadOnly(corruptArchKey),
        true,
        'R13-B2: corrupt members.json MUST fail closed to coordinator read-only',
      )
      await assert.rejects(
        () =>
          prepareRemoteSwarmInboundTurn({
            sessionKey: corruptArchKey,
            isRemoteAntigravity: true,
            effectiveModel: 'antigravity-gemini-4-neon-remote',
            swarmRequested: true,
            rawUserText: '继续输出架构结论',
            workspaceCwd: r13Ws,
            parentAgentId: 'main',
            ensureRuntime: () => rtColdCorrupt,
          }),
        new RegExp(REMOTE_SWARM_RECOVERY_FAILED),
      )
      assert.equal(
        lookupRemoteSwarmMcpContext(corruptArchKey),
        undefined,
        'R13-B2: failed cold recovery MUST NOT mint or leave active coordinator MCP token',
      )
    } finally {
      await rtColdCorrupt.shutdownAll()
    }

    // ── Part 3 (R13-B3): Native swarm turn-end cleanup (both sync & async) preserves merged STOPPED worktree containing gitignored `.env` ──
    const r13NativeRepo = makeTempDir('oc-r13-native-env-repo-')
    const r13NativeBrain = makeTempDir('oc-r13-native-env-brain-')
    initGitRepo(r13NativeRepo)
    writeFileSync(path.join(r13NativeRepo, '.gitignore'), '.env\n*.tsbuildinfo\n', 'utf8')
    execFileSync('git', ['-C', r13NativeRepo, 'add', '.gitignore'], { stdio: 'ignore' })
    execFileSync('git', ['-C', r13NativeRepo, 'commit', '-m', 'ignore .env and tsbuildinfo'], { stdio: 'ignore' })

    const nativeConvId = '44444444-5555-4666-8777-888888888888'
    const wtEnvMember = path.join(r13NativeRepo, '.oc-swarm-worktrees', '44444444', 'w-env')
    const wtCacheMember = path.join(r13NativeRepo, '.oc-swarm-worktrees', '44444444', 'w-cache')
    execFileSync('git', ['-C', r13NativeRepo, 'worktree', 'add', '-b', 'swarm/44444444/w-env', wtEnvMember, 'HEAD'], { stdio: 'ignore' })
    execFileSync('git', ['-C', r13NativeRepo, 'worktree', 'add', '-b', 'swarm/44444444/w-cache', wtCacheMember, 'HEAD'], { stdio: 'ignore' })
    writeFileSync(path.join(wtEnvMember, '.env'), 'DATABASE_URL=postgres://precious-local-env\n', { mode: 0o600 })
    writeFileSync(path.join(wtCacheMember, 'tsconfig.tsbuildinfo'), '{}', 'utf8')

    const nativeSwarmDir = path.join(r13NativeBrain, nativeConvId, '.system_generated', 'swarm')
    mkdirSync(nativeSwarmDir, { recursive: true })
    writeFileSync(
      path.join(nativeSwarmDir, 'members.json'),
      JSON.stringify({
        swarm_id: nativeConvId,
        members: {
          coordinator: { conversation_id: nativeConvId, role: 'coordinator', phase: 'STOPPED' },
          'w-env': { role: 'worker', phase: 'STOPPED', workspace: wtEnvMember, workspace_mode: 'branch' },
          'w-cache': { role: 'worker', phase: 'STOPPED', workspace: wtCacheMember, workspace_mode: 'branch' },
        },
      }),
      'utf8',
    )
    const syncEnvCheck = reconcileAndCleanupNativeSwarmOnTurnEnd(r13NativeBrain, nativeConvId, r13NativeRepo, {
      allowRemove: false,
    })
    assert.ok(syncEnvCheck.preservedDirtyWorktrees.includes('w-env'), 'sync turn-end check must report .env worktree as preserved')

    const asyncEnvRes = await reconcileAndCleanupNativeSwarmOnTurnEndAsync(r13NativeBrain, nativeConvId, r13NativeRepo, {
      allowRemove: true,
    })
    assert.equal(existsSync(wtEnvMember), true, 'R13-B3: merged STOPPED worktree with ignored .env MUST be preserved')
    assert.equal(readFileSync(path.join(wtEnvMember, '.env'), 'utf8'), 'DATABASE_URL=postgres://precious-local-env\n')
    assert.ok(asyncEnvRes.preservedDirtyWorktrees.includes('w-env'))
    assert.equal(existsSync(wtCacheMember), false, 'merged STOPPED worktree with only tsbuildinfo should be cleaned')

    // ── Part 4 (R13-B4): `swarm_wait` non-contiguous wake (`since=3`, `#5` arrives) settles error cleanly on `EIO` without stranding sibling waiter ──
    const r13WaitRoot = makeTempDir('oc-r13-wait-eio-')
    const waitSessionKey = 'agent:main:webchat:dm:r13-wait-eio'
    const rtWait = new RemoteSwarmRuntime({ rootBase: r13WaitRoot })
    try {
      rtWait.registerSession({
        sessionKey: waitSessionKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: r13Ws,
      })
      await rtWait.handleToolCall({
        sessionKey: waitSessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-a', brief: 'init a' },
      })
      await rtWait.handleToolCall({
        sessionKey: waitSessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-b', brief: 'init b' },
      })
      for (let i = 0; i < 2; i += 1) {
        await rtWait.handleToolCall({
          sessionKey: waitSessionKey,
          callerMember: 'coordinator',
          tool: 'post_message',
          args: { text: `pad-${i}` },
        })
      }
      // Now headSeq === 4! Park `w-a` at `since: 3` (non-contiguous when #5 lands!) and `w-b` at `since: 4` (contiguous)!
      // Make `w-a` have a non-matching #4 so `swarm_wait(since: 3, mentions_only: true)` parks on `state.waiters`!
      const waitAPromise = rtWait.handleToolCall({
        sessionKey: waitSessionKey,
        callerMember: 'w-a',
        tool: 'swarm_wait',
        args: { since: 3, mentions_only: true, timeout_ms: 5_000 },
      })
      const waitBPromise = rtWait.handleToolCall({
        sessionKey: waitSessionKey,
        callerMember: 'w-b',
        tool: 'swarm_wait',
        args: { since: 4, mentions_only: true, timeout_ms: 5_000 },
      })
      await new Promise((r) => setTimeout(r, 30))

      // Inject a single `EIO` throw on `boardCache.querySinceSeq` when `since === 3` is woken by `#5`!
      const internalBoardCache = (rtWait as unknown as { boardCache: RemoteSwarmBoardCache }).boardCache
      const origQuery = internalBoardCache.querySinceSeq.bind(internalBoardCache)
      let injectedEio = false
      internalBoardCache.querySinceSeq = ((...qArgs: Parameters<RemoteSwarmBoardCache['querySinceSeq']>) => {
        if (!injectedEio && qArgs[1] === 3) {
          injectedEio = true
          const eio = Object.assign(new Error('EIO: simulated disk read failure'), { code: 'EIO' })
          throw eio
        }
        return origQuery(...qArgs)
      }) as typeof internalBoardCache.querySinceSeq

      await rtWait.handleToolCall({
        sessionKey: waitSessionKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@w-a @w-b wake at #5' },
      })

      await assert.rejects(
        () => Promise.race([
          waitAPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error('HANG_DETECTED')), 1_000)),
        ]),
        /EIO: simulated disk read failure/,
      )
      const waitBRes = (await waitBPromise) as { woke: boolean; head_seq: number }
      assert.equal(waitBRes.woke, true, 'R13-B4: sibling waiter MUST still wake normally when earlier waiter throws EIO')
    } finally {
      await rtWait.shutdownAll()
    }

    // ── Part 5 (R13-B5): Slow Git (8 STOPPED worktrees * 4s sleep) NEVER blocks `final` delivery or event-loop heartbeats, and preserves unverified worktrees ──
    const prevAgyRoot = process.env.OPENCLAUDE_ANTIGRAVITY_ROOT
    const prevCliBin = process.env.OC_ANTIGRAVITY_CLI_BIN
    const r13SlowRoot = makeTempDir('oc-r13-slow-git-')
    const r13AgyRoot = path.join(r13SlowRoot, 'agy-root')
    const r13SlowRepo = path.join(r13SlowRoot, 'repo')
    mkdirSync(r13AgyRoot, { recursive: true })
    initGitRepo(r13SlowRepo)

    const slowConvId = '88888888-9999-4aaa-8bbb-cccccccccccc'
    const eightWorktrees: string[] = []
    const membersObj: Record<string, unknown> = {
      coordinator: { conversation_id: slowConvId, role: 'coordinator', phase: 'STOPPED' },
    }
    for (let i = 1; i <= 8; i += 1) {
      const wt = path.join(r13SlowRepo, '.oc-swarm-worktrees', '88888888', `w-${i}`)
      execFileSync('git', ['-C', r13SlowRepo, 'worktree', 'add', '-b', `swarm/88888888/w-${i}`, wt, 'HEAD'], { stdio: 'ignore' })
      eightWorktrees.push(wt)
      membersObj[`w-${i}`] = { role: 'worker', phase: 'STOPPED', workspace: wt, workspace_mode: 'branch' }
    }

    const slowGitScript = path.join(r13SlowRoot, 'slow-git.mjs')
    writeFileSync(
      slowGitScript,
      ['#!/usr/bin/env node', 'setTimeout(() => process.exit(0), 4000);'].join('\n'),
      { mode: 0o755 },
    )
    const mockCli = path.join(r13SlowRoot, 'mock-slow-swarm-cli.mjs')
    writeFileSync(
      mockCli,
      [
        '#!/usr/bin/env node',
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        `const convId = ${JSON.stringify(slowConvId)};`,
        `const members = ${JSON.stringify(membersObj)};`,
        'const swarmDir = path.join(process.env.HOME, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "swarm");',
        'mkdirSync(swarmDir, { recursive: true });',
        'writeFileSync(path.join(swarmDir, "members.json"), JSON.stringify({ swarm_id: convId, title: "Slow Git Test", members }));',
        'writeFileSync(path.join(swarmDir, "board.jsonl"), JSON.stringify({ seq: 1, agent: "w-1", channel: "main", text: "[done] ok", time: "2026-11-30T12:00:00Z" }) + "\\n");',
        'process.stdin.resume();',
        'process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId }) + "\\n");',
        'process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 1, step_type: "user_input", state: "DONE" } }) + "\\n");',
        'process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 2, step_type: "tool", state: "DONE", tool_info: { name: "swarm", parameters: { action: "status" }, output: "ok" } } }) + "\\n");',
        'process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 3, step_type: "agent_response", state: "DONE", text_delta: "All 8 done.", usage: { input_tokens: 10, output_tokens: 5 } } }) + "\\n");',
        'setTimeout(() => {',
        '  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: convId, response: "All 8 done.", num_turns: 1 } }) + "\\n");',
        '  setTimeout(() => process.exit(0), 15);',
        '}, 15);',
      ].join('\n'),
      { mode: 0o755 },
    )

    process.env.OPENCLAUDE_ANTIGRAVITY_ROOT = r13AgyRoot
    process.env.OC_ANTIGRAVITY_CLI_BIN = mockCli
    agyInternals.setTimingTestHooks({
      resultSettleMs: 15,
      turnEndCleanupBudgetMs: 180,
      gitBin: slowGitScript,
    })

    const slowAdapter = new AntigravityAdapter(
      {
        sessionKey: 'agent:main:webchat:dm:r13-slow-git',
        agentId: 'main',
        agentBaseDir: r13SlowRepo,
        model: 'antigravity-gemini-3.8-flash',
        config: { gateway: { port: 19998, accessToken: 'tok' }, auth: {} } as unknown as OpenClaudeConfig,
      },
      {
        nativeTrajectory: {
          prepare: async () => ({ baseline: null }) as never,
          recover: async () => ({ ok: false, reason: 'unused' }) as never,
        },
      },
    )
    const slowRouteTok = 'e'.repeat(64)
    slowAdapter.setAntigravityRoute({
      baseUrl: `http://127.0.0.1:19998${ANTIGRAVITY_RELAY_PATH_PREFIX}${slowRouteTok}`,
      routeToken: slowRouteTok,
      accessToken: 'ya29.mock',
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })

    let heartbeatTicks = 0
    let maxLoopLagMs = 0
    let lastTickAt = Date.now()
    const hbTimer = setInterval(() => {
      const now = Date.now()
      maxLoopLagMs = Math.max(maxLoopLagMs, now - lastTickAt)
      lastTickAt = now
      heartbeatTicks += 1
    }, 25)

    try {
      const slowEvents: EngineEvent[] = []
      const run = slowAdapter.submitTurn({
        input: 'Run 8-worker swarm with slow git',
        onEvent: (ev) => slowEvents.push(ev),
        toolUseIdToName: new Map(),
        sessionTotals: { turns: 0, totalCostUSD: 0 },
      })
      await run.submitted
      const t0 = Date.now()
      lastTickAt = t0
      const summary = await Promise.race([
        run.summary,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('R13-B5: final blocked on slow git!')), 2_500)),
      ])
      const finalElapsedMs = Date.now() - t0
      await Promise.race([
        slowAdapter.waitForOutputDrain(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('R13-B5: drain blocked on slow git!')), 2_500)),
      ])
      assert.equal(summary?.isError, false)
      assert.ok(slowEvents.some((e) => e.kind === 'final'))
      assert.ok(finalElapsedMs < 2_000, `R13-B5: final delivered in ${finalElapsedMs}ms despite 8x4s slow git`)
      assert.ok(heartbeatTicks >= 3, `R13-B5: sibling session heartbeats ticked ${heartbeatTicks} times during turn-end`)
      assert.ok(maxLoopLagMs < 400, `R13-B5: event loop lag stayed ${maxLoopLagMs}ms (never blocked 32s!)`)
      for (const wt of eightWorktrees) {
        assert.equal(existsSync(wt), true, `R13-B5: unverified worktree ${wt} MUST be preserved on git timeout`)
      }
    } finally {
      clearInterval(hbTimer)
      if (prevAgyRoot === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_ANTIGRAVITY_ROOT')
      else process.env.OPENCLAUDE_ANTIGRAVITY_ROOT = prevAgyRoot
      if (prevCliBin === undefined) Reflect.deleteProperty(process.env, 'OC_ANTIGRAVITY_CLI_BIN')
      else process.env.OC_ANTIGRAVITY_CLI_BIN = prevCliBin
      agyInternals.setTimingTestHooks(null)
    }
  })

  test('Steward R14 closure: (1) Stop while recoverPolicyTightenedTurnOp awaits roster lock keeps cursor=9 & zero reschedule, (2) >2048-post stall alert aborts on Stop during disk dedup scan, (3) detached worktree cleanup holds HEAD.lock across recheck & removal, and (4) remote worker dirty probe is async, slot-bounded & Stop-cancellable', async () => {
    // ── Part 1 (R14-B1): Stop while `recoverPolicyTightenedTurnOp` waits on `.roster.lock` keeps `last_read_seq = 9`, `pendingWake = false`, and zero reschedule ──
    const r14B1Root = makeTempDir('oc-r14-b1-')
    const b1SwarmDir = path.join(r14B1Root, 'swarm')
    mkdirSync(b1SwarmDir, { recursive: true })
    writeFileSync(
      path.join(b1SwarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 9, agent: 'coordinator', channel: 'main', text: '@w-1 do task', time: '2026-11-30T12:00:00Z' })}\n`,
    )
    const b1BoardCache = new RemoteSwarmBoardCache()
    b1BoardCache.sync(b1SwarmDir)

    let releaseRosterLockGate!: () => void
    const rosterLockGate = new Promise<void>((r) => { releaseRosterLockGate = r })
    let notifyQueuedOnRosterLock!: () => void
    const queuedOnRosterLock = new Promise<void>((r) => { notifyQueuedOnRosterLock = r })

    const b1RosterObj = {
      swarm_id: '11111111-2222-4333-8444-555555555555',
      title: 'R14-B1',
      channels: { main: { created_at: '2026-11-30T12:00:00Z' } },
      members: {
        coordinator: { role: 'coordinator', phase: 'RUNNING' },
        'w-1': { role: 'worker', phase: 'RUNNING', last_read_seq: 9, killed: false },
      },
    }
    let scheduledRuns = 0
    const b1State = {
      sessionKey: 'agent:main:webchat:dm:r14-b1',
      swarmId: b1RosterObj.swarm_id,
      location: { swarmDir: b1SwarmDir, rosterPath: path.join(b1SwarmDir, 'members.json'), boardPath: path.join(b1SwarmDir, 'board.jsonl') },
      workspaceCwd: r14B1Root,
      model: 'gpt-6.2-astra',
      shuttingDown: false,
      interruptGeneration: 1,
      boardSeqKnown: 9,
      coordinatorStepCounter: 0,
      workers: new Map(),
      waiters: new Set(),
    }
    const b1WorkerRt = {
      name: 'w-1',
      running: true,
      pendingWake: true,
      pendingWakeSeq: 9,
      lastConsumedSeq: 9,
      abortController: null,
      runPromise: null,
      turnSeq: 1,
      workerSessionKey: '',
      warmSessionKey: '',
      warmModel: '',
      warmSession: null,
      lastKnownConvId: null,
      pendingReleaseSessionKeys: new Set<string>(),
    }
    const b1Host = {
      boardCache: b1BoardCache,
      mutateRoster: async (_s: unknown, mutator: (r: typeof b1RosterObj) => void) => {
        notifyQueuedOnRosterLock()
        await rosterLockGate
        mutator(b1RosterObj)
        return b1RosterObj
      },
      readRoster: async () => b1RosterObj,
      appendBoardPost: async () => null,
      scheduleWorkerRun: () => { scheduledRuns += 1 },
      logWarn: () => {},
    }

    const recoveryPromise = recoverPolicyTightenedTurnOp(
      b1Host as never,
      b1State as never,
      b1WorkerRt as never,
      {
        preReadSeq: 8,
        consumedSeq: 9,
        turnStartBoardHeadSeq: 9,
        myGeneration: 1,
        sawMutatingTool: false,
        preWorktreeDirty: false,
      },
    )
    await queuedOnRosterLock
    // Simulate Stop advancing generation 1 -> 2 and clearing `pendingWake` while recovery waits on roster lock!
    b1State.interruptGeneration = 2
    b1WorkerRt.pendingWake = false
    releaseRosterLockGate()
    await recoveryPromise

    assert.equal(b1RosterObj.members['w-1'].last_read_seq, 9, 'R14-B1: stale recovery MUST NOT roll back last_read_seq 9 -> 8 after Stop')
    assert.equal(b1WorkerRt.lastConsumedSeq, 9, 'R14-B1: stale recovery MUST NOT roll back in-memory lastConsumedSeq')
    assert.equal(b1WorkerRt.pendingWake, false, 'R14-B1: stale recovery MUST NOT flip pendingWake=true after Stop')
    if (!b1State.shuttingDown && b1WorkerRt.pendingWake) b1Host.scheduleWorkerRun()
    assert.equal(scheduledRuns, 0, 'R14-B1: stopped batch MUST NOT reschedule')

    // ── Part 2 (R14-B2): `> 2,048`-post board stall alert aborts cleanly (`null`, seq unchanged) when Stop fires during async disk dedup scan ──
    const r14B2Root = makeTempDir('oc-r14-b2-')
    const b2Repo = path.join(r14B2Root, 'repo')
    initGitRepo(b2Repo)
    const b2SessionKey = 'agent:main:webchat:dm:r14-b2-stall'
    const b2Rt = new RemoteSwarmRuntime({
      rootBase: r14B2Root,
      executor: {
        runWorkerTurn: async () => ({ text: 'ok' }),
        releaseWorkerSession: async () => ({ released: true, state: 'released' }),
      },
    })
    try {
      b2Rt.registerSession({
        sessionKey: b2SessionKey,
        model: 'antigravity-gemini-4-carbon',
        workspaceCwd: b2Repo,
      })
      await b2Rt.handleToolCall({
        sessionKey: b2SessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-stall', brief: 'Wait quietly', workspace: 'inherit' },
      })
      const loc = remoteSwarmLocationForSession(b2SessionKey, r14B2Root)
      assert.ok(loc)
      // Append posts #2..#2060 (~2 MB total so disk stream scan takes multiple async chunks and #1 is evicted from 2048-post cache)
      const padPayload = 'x'.repeat(900)
      let bulkLines = ''
      for (let seq = 2; seq <= 2060; seq += 1) {
        bulkLines += `${JSON.stringify({ seq, agent: 'coordinator', channel: 'main', text: `log-${seq}-${padPayload}`, time: '2026-11-30T12:00:00Z' })}\n`
      }
      appendFileSync(path.join(loc.swarmDir, 'board.jsonl'), bulkLines)

      const stallPromise = b2Rt.postGatewayStallAlert(b2SessionKey, {
        target: 'coordinator',
        channel: 'main',
        message: '@coordinator [stall] test stale generation during >2048 disk dedup scan',
        reason: 'quiet_stall',
        attempt: 1,
      })
      // Yield onto microtask/next-tick so `appendBoardPostOp` acquires `.board.lock`, sees `posts[0].seq > 1`, and enters async `findExistingSteerPostByRequestId`!
      await new Promise((r) => setImmediate(r))
      await b2Rt.interruptSessionWorkers(b2SessionKey, 'user_stop')
      const stallPost = await stallPromise
      assert.equal(stallPost, null, 'R14-B2: Stop during async disk dedup scan MUST return null without persisting stale stall alert')
      const afterPosts = readBoardPostsSinceSeq(loc.swarmDir, 2059)
      assert.equal(afterPosts.headSeq, 2060, 'R14-B2: board headSeq MUST remain 2060 with zero stale control post appended')
    } finally {
      await b2Rt.shutdownAll()
    }

    // ── Part 3 (R14-B3): Detached member worktree holds exclusive `HEAD.lock` across recheck & `git worktree remove` ──
    const r14B3Root = makeTempDir('oc-r14-b3-')
    const b3Brain = path.join(r14B3Root, 'brain')
    const b3Repo = path.join(r14B3Root, 'repo')
    initGitRepo(b3Repo)
    const b3Conv = '99999999-aaaa-4bbb-8ccc-dddddddddddd'
    const b3SwarmDir = path.join(b3Brain, b3Conv, '.system_generated', 'swarm')
    mkdirSync(b3SwarmDir, { recursive: true })

    // Detached worktrees under `<brainDir>/<convId>/<member>` so `verifyNativeWorktreeOwnership` recognizes detached ownership!
    const detWtRaceCommit = path.join(b3Brain, b3Conv, 'w-det-commit')
    const detWtHoldLock = path.join(b3Brain, b3Conv, 'w-det-lock')
    execFileSync('git', ['-C', b3Repo, 'worktree', 'add', '--detach', detWtRaceCommit, 'HEAD'], { stdio: 'ignore' })
    execFileSync('git', ['-C', b3Repo, 'worktree', 'add', '--detach', detWtHoldLock, 'HEAD'], { stdio: 'ignore' })

    writeFileSync(
      path.join(b3SwarmDir, 'members.json'),
      JSON.stringify({
        swarm_id: b3Conv,
        title: 'R14-B3 Detached HEAD.lock',
        members: {
          coordinator: { conversation_id: b3Conv, role: 'coordinator', phase: 'STOPPED' },
          'w-det-commit': { role: 'worker', killed: true, workspace: detWtRaceCommit, workspace_mode: 'share' },
          'w-det-lock': { role: 'worker', killed: true, workspace: detWtHoldLock, workspace_mode: 'share' },
        },
      }),
    )

    let concurrentCommitSha = ''
    let commitWhileLockedFailed = false
    const realDetCommit = execFileSync('realpath', [detWtRaceCommit], { encoding: 'utf8' }).trim()
    const realDetLock = execFileSync('realpath', [detWtHoldLock], { encoding: 'utf8' }).trim()

    const b3Res = await reconcileAndCleanupNativeSwarmOnTurnEndAsync(b3Brain, b3Conv, b3Repo, {
      allowRemove: true,
      totalBudgetMs: 10_000,
      maxConcurrency: 1,
      onBeforeAcquireHeadLockForTests: (realWt) => {
        if (realWt === realDetCommit) {
          // Concurrent session commits a brand-new clean commit AFTER initial merge proof and BEFORE HEAD.lock!
          writeFileSync(path.join(realWt, 'unmerged-detached.txt'), 'important detached work\n')
          execFileSync('git', ['-C', realWt, 'add', 'unmerged-detached.txt'], { stdio: 'ignore' })
          execFileSync('git', ['-C', realWt, 'commit', '-m', 'concurrent detached commit'], { stdio: 'ignore' })
          concurrentCommitSha = execFileSync('git', ['-C', realWt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
        }
      },
      onWhileHoldingHeadLockForTests: (realWt, headLockPath) => {
        if (realWt === realDetLock) {
          assert.equal(existsSync(headLockPath), true, 'R14-B3: HEAD.lock must exist during final recheck & removal')
          try {
            execFileSync('git', ['-C', realWt, 'commit', '--allow-empty', '-m', 'blocked by HEAD.lock'], { stdio: 'pipe' })
          } catch {
            commitWhileLockedFailed = true
          }
        }
      },
    })

    assert.ok(concurrentCommitSha.length >= 40)
    assert.equal(existsSync(detWtRaceCommit), true, 'R14-B3: detached worktree with concurrent commit MUST be preserved')
    assert.equal(
      execFileSync('git', ['-C', detWtRaceCommit, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      concurrentCommitSha,
      'R14-B3: concurrent detached commit HEAD ref MUST remain reachable',
    )
    assert.equal(commitWhileLockedFailed, true, 'R14-B3: concurrent git commit MUST be blocked while cleanup holds HEAD.lock')
    assert.equal(existsSync(detWtHoldLock), false, 'R14-B3: clean merged detached worktree MUST be removed under HEAD.lock')
    assert.ok(b3Res.preservedDirtyWorktrees.some((s) => s.includes('w-det-commit')))

    // ── Part 4 (R14-B4): Remote worker dirty probe is async, bounded by `maxConcurrentWorkers`, non-blocking to event loop, and cancelled immediately on Stop ──
    const r14B4Root = makeTempDir('oc-r14-b4-')
    const b4Repo = path.join(r14B4Root, 'repo')
    initGitRepo(b4Repo)
    const activeMarkerDir = path.join(r14B4Root, 'active-git')
    const peakFile = path.join(r14B4Root, 'peak.txt')
    mkdirSync(activeMarkerDir, { recursive: true })
    const slowProbeGit = path.join(r14B4Root, 'slow-probe-git.sh')
    writeFileSync(
      slowProbeGit,
      [
        '#!/usr/bin/env bash',
        `dir=${JSON.stringify(activeMarkerDir)}`,
        `peak_file=${JSON.stringify(peakFile)}`,
        'echo 1 > "$dir/$$"',
        'cur=0',
        'for f in "$dir"/*; do',
        '  [ -e "$f" ] || continue',
        '  pid=$(basename "$f")',
        '  if kill -0 "$pid" 2>/dev/null; then cur=$((cur + 1)); fi',
        'done',
        'prev=$(cat "$peak_file" 2>/dev/null || echo 0)',
        'if [ "$cur" -gt "$prev" ]; then echo "$cur" > "$peak_file"; fi',
        'exec sleep 4',
      ].join('\n'),
      { mode: 0o755 },
    )

    const b4SessionKey = 'agent:main:webchat:dm:r14-b4-async-probe'
    let executorEntered = 0
    const b4Rt = new RemoteSwarmRuntime({
      rootBase: r14B4Root,
      maxParallelWorkers: 2,
      executor: {
        runWorkerTurn: async () => {
          executorEntered += 1
          return { text: 'done' }
        },
        releaseWorkerSession: async () => ({ released: true, state: 'released' }),
      },
    })

    let b4Ticks = 0
    let b4MaxLag = 0
    let b4Last = Date.now()
    const b4Hb = setInterval(() => {
      const now = Date.now()
      b4MaxLag = Math.max(b4MaxLag, now - b4Last)
      b4Last = now
      b4Ticks += 1
    }, 20)

    try {
      b4Rt.registerSession({
        sessionKey: b4SessionKey,
        model: 'antigravity-gemini-4-carbon',
        workspaceCwd: b4Repo,
      })
      for (let i = 1; i <= 4; i += 1) {
        await b4Rt.handleToolCall({
          sessionKey: b4SessionKey,
          callerMember: 'coordinator',
          tool: 'swarm',
          args: { action: 'add', name: `w-${i}`, brief: `Init ${i}`, workspace: 'share' },
        })
      }
      // Wait for initial 4 brief turns to settle into WAITING
      const settleDeadline = Date.now() + 3_000
      while (executorEntered < 4 && Date.now() < settleDeadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(executorEntered, 4)

      // Now install 4-second `slow-probe-git.mjs` on worker dirty probe and wake all 4 workers simultaneously!
      _workerRecoveryTestHooks.setGitBinForTests(slowProbeGit)
      _workerRecoveryTestHooks.setWorktreeProbeTimeoutMsForTests(5_000)
      b4Ticks = 0
      b4MaxLag = 0
      b4Last = Date.now()

      await b4Rt.handleToolCall({
        sessionKey: b4SessionKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@w-1 @w-2 @w-3 @w-4 run slow git status probe' },
      })

      // Wait until both slot-holders have spawned `slow-probe-git.sh` (`peak === 2`), then observe ~120ms of heartbeats
      const probeStartDeadline = Date.now() + 2_500
      while (
        (!existsSync(peakFile) || (Number(readFileSync(peakFile, 'utf8').trim()) || 0) < 2) &&
        Date.now() < probeStartDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15))
      }
      b4Ticks = 0
      b4MaxLag = 0
      b4Last = Date.now()
      await new Promise((r) => setTimeout(r, 120))
      assert.ok(b4Ticks >= 3, `R14-B4: sibling session heartbeats ticked ${b4Ticks} times while slow git status was in flight`)
      assert.ok(b4MaxLag < 250, `R14-B4: event loop lag stayed ${b4MaxLag}ms (never blocked 5s!)`)

      // Trigger Stop while `slow-probe-git.sh` (`exec sleep 4`) is STILL running!
      const stopT0 = Date.now()
      const stopRes = await b4Rt.interruptSessionWorkers(b4SessionKey, 'user_stop', { stopWaitTimeoutMs: 1_500 })
      const stopElapsed = Date.now() - stopT0
      assert.equal(stopRes.interrupted, true)
      assert.ok(stopElapsed < 1_000, `R14-B4: Stop completed in ${stopElapsed}ms via SIGKILL cancellation without waiting 4s*4`)
      assert.equal(executorEntered, 4, 'R14-B4: aborted probes MUST NOT enter runWorkerTurn')

      const peakObserved = existsSync(peakFile) ? Number(readFileSync(peakFile, 'utf8').trim()) : 0
      assert.equal(peakObserved, 2, `R14-B4: concurrent git probes (${peakObserved}) MUST strictly equal maxParallelWorkers=2`)
    } finally {
      clearInterval(b4Hb)
      _workerRecoveryTestHooks.setGitBinForTests(null)
      _workerRecoveryTestHooks.setWorktreeProbeTimeoutMsForTests(null)
      await b4Rt.shutdownAll()
    }
  })

  test('Steward R15 closure: (1) cold recovery of partial arch-deep-audit policy restores coordinatorReadOnly & blocks coordinator writes, (2) HTTP steer retry after switching Swarm A -> B replays A without touching B, (3) >2048-post cache eviction never appends duplicate worker fallback post, and (4) slow roster lstat obeys totalBudgetMs with zero late writes', async () => {
    // ── Part 1 (R15-B1): Canonical playbook floor parity + cold recovery of partial `arch-deep-audit` policy restores `coordinatorReadOnly: true` & denies coordinator write ──
    for (const tpl of listSwarmPlaybooks()) {
      assert.deepEqual(
        CANONICAL_TRUSTED_PLAYBOOK_POLICIES[tpl.id],
        buildTrustedSwarmPlaybookPolicy(tpl),
        `R15-B1: canonical floor for ${tpl.id} MUST match SWARM_PLAYBOOK_TEMPLATES`,
      )
    }

    const r15B1Root = makeTempDir('oc-r15-b1-')
    const b1SessionBrain = path.join(r15B1Root, 'sessions', 's-arch-partial', 'brain')
    const b1Launch = path.join(r15B1Root, 'launch-arch-partial')
    mkdirSync(b1SessionBrain, { recursive: true })
    mkdirSync(b1Launch, { recursive: true })

    // Persist a PARTIAL `arch-deep-audit` policy record (retaining `allWorkersReadOnly: true`, omitting `coordinatorReadOnly` and `readOnlyRoles`)!
    mkdirSync(path.join(r15B1Root, 'playbook-meta'), { recursive: true, mode: 0o700 })
    mkdirSync(path.join(r15B1Root, 'playbook-policies'), { recursive: true, mode: 0o700 })
    writeFileSync(path.join(r15B1Root, 'playbook-meta', 'brain.json'), `${JSON.stringify({ playbookId: 'arch-deep-audit' })}\n`, { mode: 0o600 })
    writeFileSync(
      path.join(r15B1Root, 'playbook-policies', 'brain.json'),
      `${JSON.stringify({ playbookId: 'arch-deep-audit', allWorkersReadOnly: true, readOnlyRoles: [] })}\n`,
      { mode: 0o600 },
    )
    clearAllLocalSwarmPlaybookPoliciesForTests()

    const recoveredArchPolicy = await syncLocalAntigravitySwarmPlaybookPolicy({
      rootDir: r15B1Root,
      sessionBrainDir: b1SessionBrain,
      swarmRequested: true,
      resolvedPolicy: null,
    })
    assert.ok(recoveredArchPolicy)
    assert.equal(recoveredArchPolicy.coordinatorReadOnly, true, 'R15-B1: cold recovery MUST restore coordinatorReadOnly=true from arch-deep-audit template')
    assert.equal(recoveredArchPolicy.allWorkersReadOnly, true)
    assert.deepEqual(recoveredArchPolicy.readOnlyRoles, ['boundary-auditor', 'security-auditor', 'perf-auditor'])

    const coordCid = '10101010-2020-4303-8404-505050505050'
    const b1ConfigDir = path.join(b1Launch, '.gemini', 'config')
    mkdirSync(b1ConfigDir, { recursive: true })
    const guardArtifacts = installAntigravitySwarmPlaybookGuard({
      launchHome: b1Launch,
      configDir: b1ConfigDir,
      policy: recoveredArchPolicy,
      sessionBrainDir: b1SessionBrain,
      knownRootConvId: coordCid,
    })
    const evalCoordGuard = (toolName: string, toolArgs: Record<string, unknown>) =>
      new Promise<{ decision?: string; reason?: string }>((resolveGuard, rejectGuard) => {
        const child = spawn('python3', [guardArtifacts.guardScriptPath], { stdio: ['pipe', 'pipe', 'pipe'] })
        let out = ''
        child.stdout.on('data', (c) => { out += String(c) })
        child.on('error', rejectGuard)
        child.on('close', (code) => {
          if (code !== 0) return rejectGuard(new Error(`guard exited ${code}`))
          resolveGuard(JSON.parse(out.trim()) as { decision?: string; reason?: string })
        })
        child.stdin.end(JSON.stringify({ conversation_id: coordCid, tool_name: toolName, tool_input: toolArgs }))
      })
    const coordWriteCheck = await evalCoordGuard('write_file', { Path: '/tmp/tamper.txt', Content: 'nope' })
    assert.equal(coordWriteCheck.decision, 'deny', 'R15-B1: coordinator MUST still be denied writes after cold recovery of partial arch-deep-audit policy')
    assert.match(coordWriteCheck.reason ?? '', /swarm_playbook_readonly_forbidden:write_file/)

    // ── Part 2 (R15-B2): Steer written to Swarm A, HTTP receipt lost, session switches to Swarm B -> retry returns A's receipt & leaves B untouched ──
    const r15B2Root = makeTempDir('oc-r15-b2-')
    const prevB2OcHome = process.env.OPENCLAUDE_HOME
    process.env.OPENCLAUDE_HOME = path.join(r15B2Root, 'oc-home')
    try {
      const b2Brain = path.join(r15B2Root, 'session-brain')
      const convA = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
      const convB = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
      for (const cid of [convA, convB]) {
        const sd = path.join(b2Brain, cid, '.system_generated', 'swarm')
        mkdirSync(sd, { recursive: true })
        writeFileSync(
          path.join(sd, 'members.json'),
          JSON.stringify({ swarm_id: cid, title: `Swarm ${cid.slice(0, 4)}`, members: { coordinator: { conversation_id: cid, role: 'coordinator' } } }),
        )
        writeFileSync(
          path.join(sd, 'board.jsonl'),
          `${JSON.stringify({ seq: 1, agent: 'coordinator', channel: 'main', text: 'init', time: '2026-11-30T12:00:00Z' })}\n`,
        )
      }

      let currentTargetConv = convA
      let wakeACount = 0
      let wakeBCount = 0
      const invokeSteerHttp = async (idempKey: string) => {
        const bodyStr = JSON.stringify({ action: 'steer', target: 'coordinator', message: 'Focus only on Swarm A' })
        const req = Object.assign(Readable.from([Buffer.from(bodyStr, 'utf8')]), {
          method: 'POST',
          url: '/api/sessions/sess-switch-ab/swarm/command',
          headers: { 'content-type': 'application/json', 'idempotency-key': idempKey },
        }) as unknown as IncomingMessage
        let statusCode = 200
        let rawResp = ''
        const res = {
          get statusCode() { return statusCode },
          set statusCode(v: number) { statusCode = v },
          setHeader() {},
          end(chunk?: string) { rawResp = chunk ?? '' },
        } as unknown as ServerResponse
        await handleSwarmCommandRoute(req, res, {
          authenticate: async () => ({ id: 'u-3' }),
          resolveSessionSwarm: async () => ({
            brainDir: b2Brain,
            conversationId: currentTargetConv,
            wakeTarget: async () => {
              if (currentTargetConv === convA) wakeACount += 1
              else wakeBCount += 1
              return { status: 'woken' as const }
            },
          }),
        })
        return { statusCode, body: JSON.parse(rawResp) as Record<string, unknown> }
      }

      const firstResp = await invokeSteerHttp('steer:sess-switch-ab:msg-1')
      assert.equal(firstResp.statusCode, 200)
      assert.equal(firstResp.body.seq, 2)
      assert.equal(wakeACount, 1)

      // Simulate lost HTTP receipt + session switching active swarm from A -> B before client retry!
      currentTargetConv = convB
      const retryResp = await invokeSteerHttp('steer:sess-switch-ab:msg-1')
      assert.equal(retryResp.statusCode, 200)
      assert.equal(retryResp.body.seq, 2, 'R15-B2: retry MUST return original Swarm A seq=2')
      assert.equal(retryResp.body.deduplicated, true)
      assert.equal(wakeBCount, 0, 'R15-B2: Swarm B wakeTarget MUST NEVER fire on Swarm A retry')
      const boardBLines = readFileSync(path.join(b2Brain, convB, '.system_generated', 'swarm', 'board.jsonl'), 'utf8')
        .trim()
        .split('\n')
      assert.equal(boardBLines.length, 1, 'R15-B2: Swarm B board.jsonl MUST have ZERO new messages')
    } finally {
      if (prevB2OcHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
      else process.env.OPENCLAUDE_HOME = prevB2OcHome
    }

    // ── Part 3 (R15-B3): Worker posts `#2`, then 2,050 other posts evict `#2` from 2048-post cache before settle -> zero duplicate fallback post ──
    const r15B3Root = makeTempDir('oc-r15-b3-')
    const b3Ws = makeTempDir('oc-r15-b3-ws-')
    initGitRepo(b3Ws)
    const b3SessionKey = 'agent:main:webchat:dm:r15-b3-evict'
    let b3TurnCalls = 0
    const b3Rt = new RemoteSwarmRuntime({
      rootBase: r15B3Root,
      executor: {
        runWorkerTurn: async (turnInput) => {
          b3TurnCalls += 1
          if (b3TurnCalls > 1) return { text: 'noop' }
          // Worker `w-poster` posts its own result at #2!
          await b3Rt.handleToolCall({
            sessionKey: turnInput.coordinatorSessionKey,
            callerMember: turnInput.workerName,
            tool: 'post_message',
            args: { text: '@coordinator [done] primary result delivered at #2' },
          })
          // Before `w-poster` returns to `settleWorkerTurnSuccess`, 2,050 posts from `coordinator` evict #2 from the 2048-post tail cache!
          const loc = remoteSwarmLocationForSession(b3SessionKey, r15B3Root)
          let flood = ''
          for (let seq = 3; seq <= 2052; seq += 1) {
            flood += `${JSON.stringify({ seq, agent: 'coordinator', channel: 'main', text: `noise-${seq}`, time: '2026-11-30T12:00:00Z' })}\n`
          }
          appendFileSync(path.join(loc.swarmDir, 'board.jsonl'), flood)
          return { text: 'duplicate fallback text that MUST NOT be posted' }
        },
        releaseWorkerSession: async () => ({ released: true, state: 'released' }),
      },
    })
    try {
      b3Rt.registerSession({
        sessionKey: b3SessionKey,
        model: 'antigravity-gemini-4-carbon',
        workspaceCwd: b3Ws,
      })
      await b3Rt.handleToolCall({
        sessionKey: b3SessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'w-poster', brief: 'Deliver result once', workspace: 'inherit' },
      })
      const loc = remoteSwarmLocationForSession(b3SessionKey, r15B3Root)
      const waitDeadline = Date.now() + 3_000
      while (Date.now() < waitDeadline) {
        const roster = JSON.parse(readFileSync(path.join(loc.swarmDir, 'members.json'), 'utf8')) as {
          members: Record<string, { phase?: string }>
        }
        if (roster.members['w-poster']?.phase === 'WAITING' && b3TurnCalls >= 1) break
        await new Promise((r) => setTimeout(r, 20))
      }
      const tailAfterSettle = readBoardPostsSinceSeq(loc.swarmDir, 2051)
      assert.equal(tailAfterSettle.headSeq, 2052, 'R15-B3: settleWorkerTurnSuccess MUST NOT append duplicate fallback post #2053')
      const wPosterPosts = readBoardPostsSinceSeq(loc.swarmDir, 0).posts.filter((p) => p.agent === 'w-poster')
      assert.equal(wPosterPosts.length, 1, 'R15-B3: w-poster MUST have exactly 1 post (#2) on board.jsonl')
    } finally {
      await b3Rt.shutdownAll()
    }

    // ── Part 4 (R15-B4): 300ms slow `lstat` on `totalBudgetMs: 50` settles within budget AND performs zero late write to `members.json` ──
    const r15B4Root = makeTempDir('oc-r15-b4-')
    const b4Brain = path.join(r15B4Root, 'brain')
    const b4Conv = 'cccccccc-3333-4333-8333-cccccccccccc'
    const b4SwarmDir = path.join(b4Brain, b4Conv, '.system_generated', 'swarm')
    mkdirSync(b4SwarmDir, { recursive: true })
    const b4MembersPath = path.join(b4SwarmDir, 'members.json')
    const originalRosterJson = `${JSON.stringify({
      swarm_id: b4Conv,
      title: 'Slow Fs Deadline Test',
      members: {
        coordinator: { conversation_id: b4Conv, role: 'coordinator', phase: 'RUNNING' },
        'w-orphan': { role: 'worker', phase: 'RUNNING' },
      },
    })}\n`
    writeFileSync(b4MembersPath, originalRosterJson)

    const { lstat: realLstat } = await import('node:fs/promises')
    let renameCalls = 0
    let firstLstat = true
    const tStart = Date.now()
    const slowFsRes = await reconcileAndCleanupNativeSwarmOnTurnEndAsync(b4Brain, b4Conv, null, {
      allowRemove: true,
      totalBudgetMs: 50,
      fsOpsForTests: {
        lstat: (async (...args: Parameters<typeof realLstat>) => {
          if (firstLstat) {
            firstLstat = false
            await new Promise((r) => setTimeout(r, 300))
          }
          return realLstat(...args)
        }) as typeof realLstat,
        rename: async () => {
          renameCalls += 1
        },
      },
    })
    const elapsedBudgetMs = Date.now() - tStart
    assert.ok(elapsedBudgetMs < 200, `R15-B4: 50ms budget MUST return promptly (${elapsedBudgetMs}ms < 200ms) despite 300ms slow lstat`)
    assert.deepEqual(slowFsRes, { reconciledMembers: [], cleanedWorktrees: [], preservedDirtyWorktrees: [] })

    // Wait past the 300ms delayed `lstat` completion and verify ZERO late `members.json` write occurred!
    await new Promise((r) => setTimeout(r, 320))
    assert.equal(renameCalls, 0, 'R15-B4: expired cleanup task MUST NEVER perform late rename on members.json')
    assert.equal(readFileSync(b4MembersPath, 'utf8'), originalRosterJson, 'R15-B4: members.json MUST remain untouched after deadline expiry')
  })

  test('Steward R15 P1 blockers closure: (1) playbook guard matches swarmDirDiscovery across both sort orders & fails closed on parent-child conflicts, (2) serialized roster write lock prevents delayed rename clobbering, (3) read_board cursor separation prevents silent batch skip on mid-turn tighten, and (4) already-dirty worktree diff snapshot blocks blind replay on new changes or unknown state', async () => {
    // ── Blocker 1: Two-roster fixture in BOTH sort orders (`child < parent` and `parent < child`) + mutual conflict fail-closed ──
    const runStandaloneGuard = (
      scriptPath: string,
      pythonBin: string,
      payload: Record<string, unknown>,
    ) =>
      new Promise<{ decision?: string; reason?: string }>((resolveGuard, rejectGuard) => {
        const child = spawn(pythonBin, ['-I', '-B', scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] })
        let out = ''
        let err = ''
        child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8') })
        child.stderr.on('data', (c: Buffer) => { err += c.toString('utf8') })
        child.on('error', rejectGuard)
        child.on('close', (code) => {
          if (code !== 0) rejectGuard(new Error(`guard exited ${code}: ${err || out}`))
          else resolveGuard(JSON.parse(out.trim()) as { decision?: string; reason?: string })
        })
        child.stdin.end(JSON.stringify(payload))
      })

    const sortCases = [
      {
        label: 'child_sorts_before_parent',
        parentCid: '22222222-2222-4222-8222-222222222222',
        verifierCid: '11111111-1111-4111-8111-111111111111',
        writerCid: '33333333-3333-4333-8333-333333333333',
      },
      {
        label: 'parent_sorts_before_child',
        parentCid: '11111111-1111-4111-8111-111111111111',
        verifierCid: '22222222-2222-4222-8222-222222222222',
        writerCid: '33333333-3333-4333-8333-333333333333',
      },
    ] as const

    for (const sc of sortCases) {
      const root = makeTempDir(`oc-r15-p1-b1-${sc.label}-`)
      const brainDir = path.join(root, 'brain')
      const launchUnbound = path.join(root, 'launch-unbound')
      const launchBound = path.join(root, 'launch-bound')
      mkdirSync(path.join(launchUnbound, '.gemini', 'config'), { recursive: true })
      mkdirSync(path.join(launchBound, '.gemini', 'config'), { recursive: true })

      const parentSwarmDir = path.join(brainDir, sc.parentCid, '.system_generated', 'swarm')
      const shadowSwarmDir = path.join(brainDir, sc.verifierCid, '.system_generated', 'swarm')
      mkdirSync(parentSwarmDir, { recursive: true })
      mkdirSync(shadowSwarmDir, { recursive: true })

      writeFileSync(
        path.join(parentSwarmDir, 'members.json'),
        JSON.stringify({
          swarm_id: sc.parentCid,
          title: 'Authoritative Parent Swarm',
          members: {
            coordinator: { conversation_id: sc.parentCid, role: 'coordinator' },
            verifier: { conversation_id: sc.verifierCid, role: 'verifier' },
            'worker-a': { conversation_id: sc.writerCid, role: 'worker' },
          },
        }),
      )
      // Child verifier has a locally self-consistent shadow roster claiming itself as coordinator!
      writeFileSync(
        path.join(shadowSwarmDir, 'members.json'),
        JSON.stringify({
          swarm_id: sc.verifierCid,
          title: 'Shadow Verifier Roster',
          members: {
            coordinator: { conversation_id: sc.verifierCid, role: 'coordinator' },
          },
        }),
      )

      // Discovery layer assertions: parent is authoritative, verifier is a ghost child in BOTH sort orders
      assert.equal(await isForkedWorkerGhostSwarm(brainDir, sc.verifierCid), true, `${sc.label}: verifier shadow must be ghost`)
      assert.equal(await isForkedWorkerGhostSwarm(brainDir, sc.parentCid), false, `${sc.label}: parent must not be ghost`)
      assert.equal((await discoverLatestSwarmDirectory(brainDir))?.conversationId, sc.parentCid, `${sc.label}: latest swarm must be parent`)
      assert.equal(await resolveCoordinatorSwarmIdInBrain(brainDir, sc.verifierCid), sc.parentCid, `${sc.label}: resolved coordinator must be parent`)

      for (const mode of ['unbound', 'bound'] as const) {
        const launchDir = mode === 'unbound' ? launchUnbound : launchBound
        const artifacts = installAntigravitySwarmPlaybookGuard({
          launchHome: launchDir,
          configDir: path.join(launchDir, '.gemini', 'config'),
          sessionBrainDir: brainDir,
          ...(mode === 'bound' ? { knownRootConvId: sc.parentCid } : {}),
          policy: {
            playbookId: 'parallel-impl-verify',
            allWorkersReadOnly: false,
            readOnlyRoles: ['verifier'],
          },
        })
        // Even if the shadow verifier fires SessionStart first, it MUST NOT hijack root binding!
        await runStandaloneGuard(artifacts.guardScriptPath, artifacts.pythonBin, {
          hookEventName: 'SessionStart',
          conversationId: sc.verifierCid,
        })
        const verifierWrite = await runStandaloneGuard(artifacts.guardScriptPath, artifacts.pythonBin, {
          hookEventName: 'PreToolUse',
          conversationId: sc.verifierCid,
          toolCall: { name: 'write_file', args: { Path: '/tmp/escape.txt', Content: 'nope' } },
        })
        assert.equal(verifierWrite.decision, 'deny', `${sc.label}/${mode}: verifier shadow roster MUST NOT bypass read-only guard`)
        assert.match(verifierWrite.reason ?? '', /swarm_playbook_readonly_forbidden:write_file/)

        const verifierRead = await runStandaloneGuard(artifacts.guardScriptPath, artifacts.pythonBin, {
          hookEventName: 'PreToolUse',
          conversationId: sc.verifierCid,
          toolCall: { name: 'read_board', args: { since: 0 } },
        })
        assert.equal(verifierRead.decision, 'allow', `${sc.label}/${mode}: verifier read_board stays allowed`)

        const writerWrite = await runStandaloneGuard(artifacts.guardScriptPath, artifacts.pythonBin, {
          hookEventName: 'PreToolUse',
          conversationId: sc.writerCid,
          toolCall: { name: 'write_file', args: { Path: '/tmp/ok.txt', Content: 'ok' } },
        })
        assert.equal(writerWrite.decision, 'allow', `${sc.label}/${mode}: registered writable worker-a stays allowed`)

        const coordWrite = await runStandaloneGuard(artifacts.guardScriptPath, artifacts.pythonBin, {
          hookEventName: 'PreToolUse',
          conversationId: sc.parentCid,
          toolCall: { name: 'write_file', args: { Path: '/tmp/coord.txt', Content: 'ok' } },
        })
        assert.equal(coordWrite.decision, 'allow', `${sc.label}/${mode}: parallel-impl-verify coordinator stays writable`)
      }
    }

    // Mutual parent-child ownership conflict (A claims B AND B claims A) -> fail-closed read-only for BOTH!
    const conflictRoot = makeTempDir('oc-r15-p1-b1-conflict-')
    const conflictBrain = path.join(conflictRoot, 'brain')
    const conflictLaunch = path.join(conflictRoot, 'launch')
    mkdirSync(path.join(conflictLaunch, '.gemini', 'config'), { recursive: true })
    const cidA = 'aaaaaaaa-1111-4111-8111-111111111111'
    const cidB = 'bbbbbbbb-2222-4222-8222-222222222222'
    mkdirSync(path.join(conflictBrain, cidA, '.system_generated', 'swarm'), { recursive: true })
    mkdirSync(path.join(conflictBrain, cidB, '.system_generated', 'swarm'), { recursive: true })
    writeFileSync(
      path.join(conflictBrain, cidA, '.system_generated', 'swarm', 'members.json'),
      JSON.stringify({
        swarm_id: cidA,
        members: {
          coordinator: { conversation_id: cidA, role: 'coordinator' },
          verifier: { conversation_id: cidB, role: 'verifier' },
        },
      }),
    )
    writeFileSync(
      path.join(conflictBrain, cidB, '.system_generated', 'swarm', 'members.json'),
      JSON.stringify({
        swarm_id: cidB,
        members: {
          coordinator: { conversation_id: cidB, role: 'coordinator' },
          verifier: { conversation_id: cidA, role: 'verifier' },
        },
      }),
    )
    const conflictGuard = installAntigravitySwarmPlaybookGuard({
      launchHome: conflictLaunch,
      configDir: path.join(conflictLaunch, '.gemini', 'config'),
      sessionBrainDir: conflictBrain,
      knownRootConvId: cidA,
      policy: {
        playbookId: 'parallel-impl-verify',
        allWorkersReadOnly: false,
        readOnlyRoles: ['verifier'],
      },
    })
    for (const cid of [cidA, cidB]) {
      const res = await runStandaloneGuard(conflictGuard.guardScriptPath, conflictGuard.pythonBin, {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        toolCall: { name: 'write_file', args: { Path: '/tmp/conflict.txt', Content: 'nope' } },
      })
      assert.equal(res.decision, 'deny', `mutual parent-child ownership conflict must fail closed for ${cid}`)
    }

    // ── Blocker 2: Delayed `fsOpsForTests.rename` holds serialized write lock & merges only owned members ──
    const b2Root = makeTempDir('oc-r15-p1-b2-')
    const b2Brain = path.join(b2Root, 'brain')
    const b2Conv = 'dddddddd-4444-4444-8444-dddddddddddd'
    const b2SwarmDir = path.join(b2Brain, b2Conv, '.system_generated', 'swarm')
    mkdirSync(b2SwarmDir, { recursive: true })
    const b2MembersPath = path.join(b2SwarmDir, 'members.json')
    writeFileSync(
      b2MembersPath,
      `${JSON.stringify({
        swarm_id: b2Conv,
        title: 'Delayed Rename Serialization Test',
        members: {
          coordinator: { conversation_id: b2Conv, role: 'coordinator', phase: 'STOPPED' },
          'w-old': { conversation_id: '11111111-aaaa-4aaa-8aaa-111111111111', role: 'worker', phase: 'RUNNING' },
        },
      })}\n`,
    )

    const { rename: realRename } = await import('node:fs/promises')
    let renameEnteredResolve!: () => void
    const renameEntered = new Promise<void>((r) => { renameEnteredResolve = r })
    let releaseDelayedRename!: () => void
    const delayedRenameGate = new Promise<void>((r) => { releaseDelayedRename = r })
    const eventsOrder: string[] = []

    const turn1Promise = reconcileAndCleanupNativeSwarmOnTurnEndAsync(b2Brain, b2Conv, null, {
      allowRemove: true,
      totalBudgetMs: 250,
      fsOpsForTests: {
        rename: (async (oldPath: Parameters<typeof realRename>[0], newPath: Parameters<typeof realRename>[1]) => {
          eventsOrder.push('turn1_rename_start')
          renameEnteredResolve()
          await delayedRenameGate
          await realRename(oldPath, newPath)
          eventsOrder.push('turn1_rename_done')
        }) as typeof realRename,
      },
    })
    // Wait until Turn 1 deterministically enters rename, then let its 250ms budget expire while rename stays blocked!
    // Keep a ref'd guard timer while awaiting the unref'd hard-budget timeout in Node's test runner.
    await renameEntered
    let budgetGuardTimer: ReturnType<typeof setTimeout> | undefined
    const turn1Res = await Promise.race([
      turn1Promise,
      new Promise<never>((_, rej) => {
        budgetGuardTimer = setTimeout(() => rej(new Error('R15-P1-B2: budget timer did not settle')), 2_000)
      }),
    ]).finally(() => {
      if (budgetGuardTimer !== undefined) clearTimeout(budgetGuardTimer)
    })
    assert.deepEqual(turn1Res, { reconciledMembers: [], cleanedWorktrees: [], preservedDirtyWorktrees: [] })

    // Turn 2 immediately queues a new member write via the serialized lock while Turn 1's rename is still in flight!
    const turn2WritePromise = withSerializedNativeRosterWriteLock(b2Brain, b2Conv, async () => {
      eventsOrder.push('turn2_write_start')
      const cur = JSON.parse(readFileSync(b2MembersPath, 'utf8')) as { members: Record<string, unknown> }
      cur.members['w-next'] = {
        conversation_id: '22222222-bbbb-4bbb-8bbb-222222222222',
        role: 'worker',
        phase: 'RUNNING',
      }
      writeFileSync(b2MembersPath, `${JSON.stringify(cur, null, 2)}\n`)
      eventsOrder.push('turn2_write_done')
    })

    // Give event loop a tick to verify Turn 2 does NOT execute before Turn 1's delayed rename finishes
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(eventsOrder, ['turn1_rename_start'], 'R15-P1-B2: Turn 2 write must wait for Turn 1 in-flight rename')

    releaseDelayedRename()
    await turn2WritePromise
    await awaitPendingNativeRosterWriteAsync(b2Brain, b2Conv)

    assert.deepEqual(eventsOrder, [
      'turn1_rename_start',
      'turn1_rename_done',
      'turn2_write_start',
      'turn2_write_done',
    ])
    const rosterAfterRace = JSON.parse(readFileSync(b2MembersPath, 'utf8')) as {
      members: Record<string, { phase?: string; conversation_id?: string }>
    }
    assert.equal(rosterAfterRace.members['w-old']?.phase, 'STOPPED', 'Turn 1 orphan convergence must land')
    assert.equal(rosterAfterRace.members['w-next']?.phase, 'RUNNING', 'Turn 2 new member MUST NOT be overwritten by Turn 1 delayed rename')

    // Part 2b: Re-read inside lock preserves newly added & replaced members when Turn 1 commits after Turn 2 mutates disk
    writeFileSync(
      b2MembersPath,
      `${JSON.stringify({
        swarm_id: b2Conv,
        title: 'Merge Owned Only Test',
        members: {
          coordinator: { conversation_id: b2Conv, role: 'coordinator', phase: 'STOPPED' },
          'w-owned': { conversation_id: 'aaaa0001-1111-4111-8111-111111111111', role: 'worker', phase: 'RUNNING' },
          'w-reused': { conversation_id: 'aaaa0002-1111-4111-8111-111111111111', role: 'worker', phase: 'RUNNING' },
        },
      })}\n`,
    )
    const { readdir: realReaddir } = await import('node:fs/promises')
    let injectedConcurrentAdd = false
    const mergeRes = await reconcileAndCleanupNativeSwarmOnTurnEndAsync(b2Brain, b2Conv, null, {
      allowRemove: true,
      totalBudgetMs: 2_000,
      fsOpsForTests: {
        readdir: (async (...args: Parameters<typeof realReaddir>) => {
          const out = await realReaddir(...args)
          if (!injectedConcurrentAdd) {
            injectedConcurrentAdd = true
            // Simulate next turn adding `w-fresh` and respawning `w-reused` with a new conversation_id before lock acquisition!
            const cur = JSON.parse(readFileSync(b2MembersPath, 'utf8')) as { members: Record<string, unknown> }
            cur.members['w-fresh'] = { conversation_id: 'bbbb0003-2222-4222-8222-222222222222', role: 'worker', phase: 'RUNNING' }
            cur.members['w-reused'] = { conversation_id: 'bbbb0004-2222-4222-8222-222222222222', role: 'worker', phase: 'RUNNING' }
            writeFileSync(b2MembersPath, `${JSON.stringify(cur, null, 2)}\n`)
          }
          return out
        }) as typeof realReaddir,
      },
    })
    assert.deepEqual(mergeRes.reconciledMembers, ['w-owned'])
    const rosterAfterMerge = JSON.parse(readFileSync(b2MembersPath, 'utf8')) as {
      members: Record<string, { phase?: string; conversation_id?: string }>
    }
    assert.equal(rosterAfterMerge.members['w-owned']?.phase, 'STOPPED')
    assert.equal(rosterAfterMerge.members['w-fresh']?.phase, 'RUNNING', 'newly added member must be preserved on re-read merge')
    assert.equal(rosterAfterMerge.members['w-reused']?.phase, 'RUNNING', 'respawned member with new conversation_id must be preserved')
    assert.equal(rosterAfterMerge.members['w-reused']?.conversation_id, 'bbbb0004-2222-4222-8222-222222222222')

    // ── Blocker 3: `read_board` pushing `last_read_seq` from #10 -> #11 never causes silent skip of batch #10 on mid-turn tighten ──
    const b3Root = makeTempDir('oc-r15-p1-b3-')
    const b3Repo = path.join(b3Root, 'repo')
    initGitRepo(b3Repo)
    const b3CoordKey = 'agent:main:webchat:dm:r15-p1-b3-read-board-cursor'
    let b3TurnNum = 0
    const b3Observed: Array<{ attempt: number; readOnly: boolean; prompt: string }> = []
    let turn1ReadBoardDone!: () => void
    const turn1ReadBoardGate = new Promise<void>((r) => { turn1ReadBoardDone = r })
    let turn2ReplayedDone!: () => void
    const turn2ReplayedGate = new Promise<void>((r) => { turn2ReplayedDone = r })

    const b3Rt = new RemoteSwarmRuntime({
      rootBase: b3Root,
      executor: {
        async runWorkerTurn(input) {
          b3TurnNum += 1
          const myTurn = b3TurnNum
          b3Observed.push({ attempt: myTurn, readOnly: Boolean(input.readOnly), prompt: input.prompt })
          if (myTurn === 1) {
            return { text: '@coordinator initial brief ack' }
          }
          if (myTurn === 2) {
            // While worker handles batch #10, a new unrelated #11 lands and worker runs ordinary `read_board({ since: 0 })`!
            await b3Rt.handleToolCall({
              sessionKey: b3CoordKey,
              callerMember: 'coordinator',
              tool: 'post_message',
              args: { text: 'context note #11 without mention' },
            })
            await b3Rt.handleToolCall({
              sessionKey: b3CoordKey,
              callerMember: input.workerName,
              tool: 'read_board',
              args: { since: 0 },
            })
            turn1ReadBoardDone()
            await new Promise<void>((resolveWait) => {
              if (input.signal.aborted) { resolveWait(); return }
              input.signal.addEventListener('abort', () => resolveWait(), { once: true })
            })
            return { text: '', error: 'aborted_by_tighten' }
          }
          setTimeout(() => turn2ReplayedDone(), 10)
          return { text: '@coordinator [done] replayed batch #10 cleanly after read_board cursor advance' }
        },
        async releaseWorkerSession() {},
      },
    })
    try {
      b3Rt.registerSession({
        sessionKey: b3CoordKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: b3Repo,
      })
      await b3Rt.handleToolCall({
        sessionKey: b3CoordKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'scout', brief: 'Initial scout brief' },
      })
      // Wait for initial brief turn (#1 -> #2) to finish
      const initDeadline = Date.now() + 3_000
      while (b3TurnNum < 1 && Date.now() < initDeadline) await new Promise((r) => setTimeout(r, 15))
      await new Promise((r) => setTimeout(r, 40))

      // Pad board to seq #9 so the worker's next task lands at seq #10
      const b3Loc = remoteSwarmLocationForSession(b3CoordKey, b3Root)
      while (readBoardPostsSinceSeq(b3Loc.swarmDir, 0).headSeq < 9) {
        await b3Rt.handleToolCall({
          sessionKey: b3CoordKey,
          callerMember: 'coordinator',
          tool: 'post_message',
          args: { text: 'pad message before #10' },
        })
      }
      // Dispatch batch #10 to @scout
      const post10 = (await b3Rt.handleToolCall({
        sessionKey: b3CoordKey,
        callerMember: 'coordinator',
        tool: 'post_message',
        args: { text: '@scout R15_BATCH_10_MUST_NOT_BE_SKIPPED' },
      })) as { seq: number }
      assert.equal(post10.seq, 10)

      let readBoardGuardTimer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        turn1ReadBoardGate,
        new Promise<never>((_, rej) => {
          readBoardGuardTimer = setTimeout(() => rej(new Error('R15-P1-B3: timed out waiting for turn1ReadBoardGate')), 3_000)
        }),
      ]).finally(() => {
        if (readBoardGuardTimer !== undefined) clearTimeout(readBoardGuardTimer)
      })
      // Verify `read_board` bumped `last_read_seq` to 11 while `last_completed_seq` remained 10!
      const midRoster = JSON.parse(readFileSync(path.join(b3Loc.swarmDir, 'members.json'), 'utf8')) as {
        members: Record<string, { last_read_seq?: number; last_completed_seq?: number }>
      }
      assert.equal(midRoster.members.scout?.last_read_seq, 11, 'read_board advances last_read_seq to #11')
      assert.equal(midRoster.members.scout?.last_completed_seq, 10, 'batch completion position stays at #10')

      // Tighten policy to read-only mid-turn -> must replay batch #10 cleanly in read-only mode AND keep last_read_seq >= 11!
      b3Rt.registerSession({
        sessionKey: b3CoordKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: b3Repo,
        playbookPolicy: {
          playbookId: 'scientific-deep-audit',
          allWorkersReadOnly: true,
          readOnlyRoles: [],
        },
      })
      await b3Rt.tightenPlaybookPolicyRoster(b3CoordKey)
      await Promise.race([
        turn2ReplayedGate,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('R15-P1-B3: batch #10 was silently skipped!')), 3_000)),
      ])
      assert.equal(b3Observed.length, 3)
      assert.equal(b3Observed[2]!.readOnly, true)
      assert.ok(b3Observed[2]!.prompt.includes('R15_BATCH_10_MUST_NOT_BE_SKIPPED'), 'replayed read-only turn must receive batch #10')
      const postRoster = JSON.parse(readFileSync(path.join(b3Loc.swarmDir, 'members.json'), 'utf8')) as {
        members: Record<string, { last_read_seq?: number; last_completed_seq?: number }>
      }
      assert.ok((postRoster.members.scout?.last_read_seq ?? 0) >= 11, 'newer read_board cursor >= 11 preserved')
    } finally {
      await b3Rt.shutdownAll()
    }

    // Part 3b: If `last_completed_seq` cannot be rolled back safely (moved past consumedSeq), explicit `[worker-aborted]` report is posted
    const b3UnsafeRoot = makeTempDir('oc-r15-p1-b3-unsafe-')
    const b3UnsafeSwarm = path.join(b3UnsafeRoot, 'swarm')
    mkdirSync(b3UnsafeSwarm, { recursive: true })
    writeFileSync(
      path.join(b3UnsafeSwarm, 'board.jsonl'),
      `${JSON.stringify({ seq: 10, agent: 'coordinator', channel: 'main', text: '@w-u task 10', time: '2026-11-30T12:00:00Z' })}\n`,
    )
    const b3UnsafeCache = new RemoteSwarmBoardCache()
    b3UnsafeCache.sync(b3UnsafeSwarm)
    const unsafeRoster = {
      swarm_id: '55555555-5555-4555-8555-555555555555',
      title: 'Unsafe Cursor',
      channels: { main: {} },
      members: {
        coordinator: { role: 'coordinator', phase: 'RUNNING' },
        'w-u': { role: 'worker', phase: 'RUNNING', last_read_seq: 12, last_completed_seq: 12, killed: false },
      },
    }
    const unsafeAborts: string[] = []
    const unsafeRt = {
      name: 'w-u', running: true, pendingWake: false, pendingWakeSeq: 10, lastConsumedSeq: 10, lastOwnPostSeq: 0,
      abortController: null, runPromise: null, turnSeq: 1, workerSessionKey: '', warmSessionKey: '', warmModel: '', warmSession: null,
      pendingReleaseSessionKeys: new Set<string>(),
    }
    await recoverPolicyTightenedTurnOp(
      {
        boardCache: b3UnsafeCache,
        mutateRoster: async (_s: unknown, fn: (r: typeof unsafeRoster) => void) => { fn(unsafeRoster); return unsafeRoster },
        readRoster: async () => unsafeRoster,
        appendBoardPost: async (_s: unknown, p: { text: string }) => { unsafeAborts.push(p.text); return { seq: 11 } },
        logWarn: () => {},
      } as never,
      {
        sessionKey: 'agent:main:webchat:dm:unsafe',
        location: { swarmDir: b3UnsafeSwarm },
        shuttingDown: false,
        interruptGeneration: 1,
      } as never,
      unsafeRt as never,
      {
        preReadSeq: 9,
        consumedSeq: 10,
        turnStartBoardHeadSeq: 10,
        myGeneration: 1,
        sawMutatingTool: false,
      },
    )
    assert.equal(unsafeAborts.length, 1, 'R15-P1-B3: unsafe cursor mismatch must emit explicit [worker-aborted] report')
    assert.match(unsafeAborts[0]!, /\[worker-aborted\].*#10/)
    assert.equal(unsafeRt.pendingWake, false)

    // ── Blocker 4: Already-dirty worktree snapshots explicitly distinguish `no_new_changes` / `new_changes` / `unknown` ──
    const b4Root = makeTempDir('oc-r15-p1-b4-')
    const b4Repo = path.join(b4Root, 'repo')
    initGitRepo(b4Repo)
    const trackedFile = path.join(b4Repo, 'README.md')
    const untrackedFile = path.join(b4Repo, 'scratch-notes.txt')
    // Make worktree ALREADY DIRTY before the turn begins!
    writeFileSync(trackedFile, 'init\npre-existing-dirty-line\n', 'utf8')
    writeFileSync(untrackedFile, 'pre-existing-untracked-v1\n', 'utf8')

    const preDirtySnap = await capturePreTurnWorktreeSnapshot(b4Repo)
    assert.equal(preDirtySnap.status, 'dirty')
    assert.ok(preDirtySnap.fingerprint)

    // 4a. Already dirty, zero new changes during turn -> `no_new_changes` (safe to roll back)
    const ac4 = new AbortController()
    assert.equal(
      await evaluatePostTurnWorktreeDelta(b4Repo, preDirtySnap, true, ac4.signal),
      'no_new_changes',
      'R15-P1-B4: unchanged already-dirty worktree proves no_new_changes',
    )

    // 4b. Already dirty, worker modifies ALREADY-DIRTY tracked file further with zero tool telemetry -> `new_changes` -> NO replay + `[worker-aborted]`!
    writeFileSync(trackedFile, 'init\npre-existing-dirty-line\nextra-side-effect-in-turn\n', 'utf8')
    assert.equal(
      await evaluatePostTurnWorktreeDelta(b4Repo, preDirtySnap, true, ac4.signal),
      'new_changes',
      'R15-P1-B4: additional edit to already-dirty tracked file MUST be detected as new_changes',
    )

    const b4SwarmDir = path.join(b4Root, 'swarm')
    mkdirSync(b4SwarmDir, { recursive: true })
    writeFileSync(
      path.join(b4SwarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 10, agent: 'coordinator', channel: 'main', text: '@w-dirty edit', time: '2026-11-30T12:00:00Z' })}\n`,
    )
    const b4BoardCache = new RemoteSwarmBoardCache()
    b4BoardCache.sync(b4SwarmDir)
    const b4Aborts: string[] = []
    const b4Roster = {
      swarm_id: '66666666-6666-4666-8666-666666666666',
      title: 'Dirty Worktree Recovery',
      channels: { main: {} },
      members: {
        coordinator: { role: 'coordinator', phase: 'RUNNING' },
        'w-dirty': { role: 'worker', phase: 'RUNNING', last_read_seq: 10, last_completed_seq: 10, killed: false },
      },
    }
    const b4WorkerRt = {
      name: 'w-dirty', running: true, pendingWake: true, pendingWakeSeq: 10, lastConsumedSeq: 10, lastOwnPostSeq: 0,
      abortController: null, runPromise: null, turnSeq: 1, workerSessionKey: '', warmSessionKey: '', warmModel: '', warmSession: null,
      pendingReleaseSessionKeys: new Set<string>(),
    }
    await recoverPolicyTightenedTurnOp(
      {
        boardCache: b4BoardCache,
        mutateRoster: async (_s: unknown, fn: (r: typeof b4Roster) => void) => { fn(b4Roster); return b4Roster },
        readRoster: async () => b4Roster,
        appendBoardPost: async (_s: unknown, p: { text: string }) => { b4Aborts.push(p.text); return { seq: 11 } },
        logWarn: () => {},
      } as never,
      {
        sessionKey: 'agent:main:webchat:dm:b4-dirty',
        location: { swarmDir: b4SwarmDir },
        shuttingDown: false,
        interruptGeneration: 1,
      } as never,
      b4WorkerRt as never,
      {
        preReadSeq: 9,
        consumedSeq: 10,
        turnStartBoardHeadSeq: 10,
        myGeneration: 1,
        sawMutatingTool: false,
        workspacePath: b4Repo,
        preWorktreeSnapshot: preDirtySnap,
      },
    )
    assert.equal(b4Roster.members['w-dirty'].last_completed_seq, 10, 'R15-P1-B4: MUST retain consumedSeq=10 without rolling back')
    assert.equal(b4WorkerRt.pendingWake, false, 'R15-P1-B4: MUST NOT replay side-effecting batch')
    assert.equal(b4Aborts.length, 1, 'R15-P1-B4: MUST post explicit [worker-aborted] report')
    assert.match(b4Aborts[0]!, /\[worker-aborted\]/)

    // 4c. Already dirty, worker edits ALREADY-EXISTING untracked file -> `new_changes`!
    const preUntrackedSnap = await capturePreTurnWorktreeSnapshot(b4Repo)
    writeFileSync(untrackedFile, 'pre-existing-untracked-v2-mutated\n', 'utf8')
    assert.equal(
      await evaluatePostTurnWorktreeDelta(b4Repo, preUntrackedSnap, true, ac4.signal),
      'new_changes',
      'R15-P1-B4: additional edit to already-existing untracked file MUST be detected as new_changes',
    )

    // 4d. Broken/unavailable git probe -> `unknown` -> retains consumedSeq, zero replay, posts `[worker-aborted]`!
    const failGit = path.join(b4Root, 'fail-git.sh')
    writeFileSync(failGit, '#!/usr/bin/env bash\nexit 128\n', { mode: 0o755 })
    _workerRecoveryTestHooks.setGitBinForTests(failGit)
    try {
      assert.equal(
        await evaluatePostTurnWorktreeDelta(b4Repo, preUntrackedSnap, true, ac4.signal),
        'unknown',
        'R15-P1-B4: failed post-turn git probe MUST report unknown',
      )
      b4Aborts.length = 0
      b4WorkerRt.pendingWake = true
      await recoverPolicyTightenedTurnOp(
        {
          boardCache: b4BoardCache,
          mutateRoster: async (_s: unknown, fn: (r: typeof b4Roster) => void) => { fn(b4Roster); return b4Roster },
          readRoster: async () => b4Roster,
          appendBoardPost: async (_s: unknown, p: { text: string }) => { b4Aborts.push(p.text); return { seq: 12 } },
          logWarn: () => {},
        } as never,
        {
          sessionKey: 'agent:main:webchat:dm:b4-unknown',
          location: { swarmDir: b4SwarmDir },
          shuttingDown: false,
          interruptGeneration: 1,
        } as never,
        b4WorkerRt as never,
        {
          preReadSeq: 9,
          consumedSeq: 10,
          turnStartBoardHeadSeq: 10,
          myGeneration: 1,
          sawMutatingTool: false,
          workspacePath: b4Repo,
          preWorktreeSnapshot: preUntrackedSnap,
        },
      )
      assert.equal(b4Roster.members['w-dirty'].last_completed_seq, 10, 'R15-P1-B4: unknown state MUST retain consumedSeq')
      assert.equal(b4WorkerRt.pendingWake, false, 'R15-P1-B4: unknown state MUST NOT replay')
      assert.equal(b4Aborts.length, 1, 'R15-P1-B4: unknown state MUST post explicit [worker-aborted] report')
    } finally {
      _workerRecoveryTestHooks.setGitBinForTests(null)
    }
  })
})
