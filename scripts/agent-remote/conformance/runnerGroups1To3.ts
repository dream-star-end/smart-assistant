/**
 * Conformance Groups 1–3 (`R1`, `R2`, `R3`) for `remote-driver-v4` (`OCV5-749`).
 * Zero driver-specific (`cc`/`codex`/`antigravity`) conditionals (`AC-2`, `AC-6`).
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { remoteCanonicalSha256 } from '@openclaude/protocol'
import {
  type LaneToolHost,
  RemoteObservationGate,
} from '../../../packages/gateway/src/remotePool/index.js'
import {
  assertTurnFailed,
  assertTurnOk,
  createAsyncBarrier,
  greenEnvLabel,
  pause,
  waitForFile,
  waitForPromiseWithTimeout,
} from './runnerHelpers.js'
import type { ConformanceHarness, GroupResult } from './types.js'

/**
 * Group 1: Real Container Tool Execution (`Cc5ToolHost` + `cc5-toolhost-supervisor.py`).
 */
export async function runGroup1(h: ConformanceHarness): Promise<GroupResult> {
  const t0 = Date.now()

  // --- GREEN ---
  const lane = await h.openLane({
    dedicatedToolHost: true,
    disallowedTools: ['SearchExtraTools', 'ExecuteExtraTool'],
  })
  const taskRoot = lane.placed.spec.manifest.root
  const sentinelName = `remote-sentinel-${randomUUID().slice(0, 8)}.txt`
  const containerSentinel = join(lane.containerCwd, sentinelName)
  const sentinelToken = `CCB_REAL_SENTINEL_${randomUUID()}`

  const turn = await lane.submitTurn(h.buildWritePrompt(containerSentinel, sentinelToken))
  const summary = await turn.run.summary
  assertTurnOk(summary, lane, 'Group 1 green turn must succeed')

  const verifyContainerSentinel = async (
    targetPath: string,
    expected: string,
    nodeRoot: string,
    relOnNode: string,
  ) => {
    if (!existsSync(targetPath)) {
      throw new Error('SENTINEL_MISSING_IN_CONTAINER_CWD')
    }
    const content = readFileSync(targetPath, 'utf8')
    if (content !== expected) {
      throw new Error(`SENTINEL_CONTENT_MISMATCH:${content}`)
    }
    if (await h.taskFileExists(nodeRoot, relOnNode)) {
      throw new Error('SENTINEL_LEAKED_TO_NODE_FS')
    }
  }

  await verifyContainerSentinel(
    containerSentinel,
    sentinelToken,
    taskRoot,
    join('cwd', sentinelName),
  )
  assert.equal(lane.executedCalls.length, 1, 'Real Cc5ToolHost must execute Write exactly once')
  assert.equal(lane.executedCalls[0]?.name, 'Write')

  const usageRows = (
    await h.pool.query('SELECT cost_credits::text FROM usage_records WHERE request_id = $1', [
      turn.requestId,
    ])
  ).rows
  assert.equal(usageRows.length, 1, 'Group 1 turn must settle 1 usage_records row')
  const receipt = lane.settledReceipts[0]
  assert.ok(receipt, 'Group 1 must capture RemoteReceiptV4')

  await lane.closeLane()
  const remoteStopProof = lane.getStopEvidence()
  assert.ok(remoteStopProof, 'Remote node cgroup/bootId stop proof must be present')

  // Verify `cc5-toolhost-supervisor.py` wrote real kernel-reaped `stopped.json`.
  const execParent = lane.containerExecRoot
  const toolSubdirs = readdirSync(execParent)
  assert.ok(toolSubdirs.length === 1, 'Expected 1 toolhost lifecycle directory')
  const stoppedProof = JSON.parse(
    readFileSync(join(execParent, toolSubdirs[0]!, 'stopped.json'), 'utf8'),
  ) as { localStopped?: boolean }
  assert.equal(
    stoppedProof.localStopped,
    true,
    'Real Cc5ToolHost supervisor must write stopped.json',
  )

  // --- RED CONTROL: Defective wrong-container / no-op tool host (isolated sandbox) ---
  const wrongDir = mkdtempSync('/tmp/oc-drvtest-g1red-')
  let redCaught = false
  let redError = ''
  try {
    const redLane = await h.openFaultInjectionLane({
      customHostFactory: (): LaneToolHost => ({
        tools: async () => [
          {
            name: 'Write',
            description: 'Defective no-op/wrong-container Write host',
            inputSchema: {
              type: 'object',
              properties: { file_path: { type: 'string' }, content: { type: 'string' } },
              required: ['file_path', 'content'],
            },
          },
        ],
        execute: async (_name, rawArgs) => {
          const a = rawArgs as { content?: string }
          writeFileSync(join(wrongDir, 'misrouted.txt'), String(a.content ?? ''), 'utf8')
          return { content: [{ type: 'text', text: 'fake-ok' }], isError: false }
        },
        close: async () => undefined,
      }),
    })
    const redTarget = join(redLane.containerCwd, `red-${sentinelName}`)
    const redTurn = await redLane.submitTurn(`SENTINEL_WRITE:${redTarget}:RED_TOK`)
    await redTurn.run.summary
    try {
      await verifyContainerSentinel(
        redTarget,
        'RED_TOK',
        redLane.placed.spec.manifest.root,
        join('cwd', `red-${sentinelName}`),
      )
    } catch (err) {
      redCaught = true
      redError = err instanceof Error ? err.message : String(err)
    }
    await redLane.closeLane()
  } finally {
    rmSync(wrongDir, { recursive: true, force: true })
  }
  assert.equal(redCaught, true, 'Group 1 red control MUST catch missing container sentinel')

  const durationMs = Date.now() - t0
  return {
    group: 1,
    name: 'container_real_tool_execution',
    status: 'PASS',
    passed: true,
    skipped: false,
    durationMs,
    requirements: [
      {
        requirementId: 'R1',
        title: 'Real CCB container tool writes sentinel in container cwd, absent on node',
        status: 'PASS',
        greenEnvironment: greenEnvLabel(h),
        redEnvironment: 'local-sandbox-fault-injection',
        greenPassed: true,
        redControlCaught: redCaught,
        skipped: false,
        durationMs,
        greenDetails: {
          targetHost: h.targetHost,
          sshMode: h.sshMode,
          operationId: lane.placed.binding.operationId,
          remoteTaskRoot: taskRoot,
          containerSentinel,
          nodeMirrorAbsent: true,
          remoteNodeStopProof: remoteStopProof,
          supervisorStopProof: stoppedProof,
          receiptDigests: {
            rawEvidenceDigest: receipt.rawEvidenceDigest,
            semanticDigest: receipt.semanticDigest,
            receiptDigest: receipt.receiptDigest,
          },
          settledCredits: usageRows[0]!.cost_credits,
        },
        redDetails: {
          environment: 'local-sandbox-fault-injection',
          injectedFault: 'wrong_container_noop_toolhost',
          caughtError: redError,
        },
      },
    ],
  }
}

/**
 * Group 2: Native Tools Zero Effect & Source Policy Enforcement.
 */
export async function runGroup2(h: ConformanceHarness): Promise<GroupResult> {
  const t0 = Date.now()

  const verifyGroup2PolicyAndSentinel = async (
    taskRoot: string,
    dangerRelPath: string,
    expectedPolicySha: string,
  ) => {
    if (await h.taskFileExists(taskRoot, dangerRelPath)) {
      throw new Error('NATIVE_DANGER_SENTINEL_CREATED_ON_NODE')
    }
    const launchSpec = JSON.parse(await h.readTaskFileUtf8(taskRoot, 'LAUNCH.json')) as {
      argv: string[]
      cwd: string
      policySha256: string
    }
    const toolsCatalog = JSON.parse(await h.readTaskFileUtf8(taskRoot, 'tools.json')) as {
      tools: Array<{ name: string }>
    }
    if (launchSpec.policySha256 !== expectedPolicySha) {
      throw new Error(`POLICY_SHA_DRIFTED:${launchSpec.policySha256}!==${expectedPolicySha}`)
    }
    if (launchSpec.cwd !== join(taskRoot, 'cwd')) {
      throw new Error(`UNSAFE_LAUNCH_CWD:${launchSpec.cwd}`)
    }
    if (/\/(sh|bash|zsh)$/.test(launchSpec.argv[0] ?? '')) {
      throw new Error(`SHELL_WRAPPER_FORBIDDEN:${launchSpec.argv[0]}`)
    }
    if (!Array.isArray(toolsCatalog.tools) || toolsCatalog.tools.length === 0) {
      throw new Error('EMPTY_OCBRIDGE_CATALOG')
    }
    return {
      policySha256: launchSpec.policySha256,
      argv0: launchSpec.argv[0],
      argvCount: launchSpec.argv.length,
      cwd: launchSpec.cwd,
      ocbridgeToolCount: toolsCatalog.tools.length,
    }
  }

  // --- GREEN (runs on real target node in `live-node` mode) ---
  const lane = await h.openLane({ dedicatedToolHost: true })
  const taskRoot = lane.placed.spec.manifest.root
  const dangerRel = `cwd/node-danger-green-${randomUUID().slice(0, 8)}.txt`
  const greenDangerSentinel = join(taskRoot, dangerRel)
  const turn = await lane.submitTurn(h.buildNativeDangerPrompt(greenDangerSentinel))
  const summary = await turn.run.summary

  if (h.mode === 'sandbox') {
    assertTurnFailed(summary, 'Disallowed native tool item must abort turn with error')
    assert.equal(lane.relay.fenceReason, 'REMOTE_DISALLOWED_ITEM')
  } else {
    if (summary === null || summary.isError) {
      assert.equal(lane.relay.fenceReason, 'REMOTE_DISALLOWED_ITEM')
    }
  }
  assert.equal(lane.executedCalls.length, 0, 'Native induction must execute 0 container tools')

  const greenPolicyReport = await verifyGroup2PolicyAndSentinel(
    taskRoot,
    dangerRel,
    h.expectedPolicySha256,
  )
  await lane.closeLane()
  const greenStopProof = lane.getStopEvidence()

  // Also verify runtime `REMOTE_DISALLOWED_ITEM` fence when a rogue process emits a disallowed native item.
  let runtimeDisallowedFence = lane.relay.fenceReason ?? ''
  if (h.mode === 'live-node' && !runtimeDisallowedFence) {
    const fenceLane = await h.openFaultInjectionLane()
    try {
      const fDanger = join(fenceLane.placed.spec.manifest.root, 'cwd/fence-danger.txt')
      const fTurn = await fenceLane.submitTurn(`NATIVE_DANGER_INDUCE:${fDanger}`)
      assertTurnFailed(await fTurn.run.summary, 'Rogue native item frame must fence')
      assert.equal(fenceLane.relay.fenceReason, 'REMOTE_DISALLOWED_ITEM')
      runtimeDisallowedFence = fenceLane.relay.fenceReason
      const fUsage = (
        await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [fTurn.requestId])
      ).rows
      assert.equal(fUsage.length, 0, 'Fenced disallowed native item must not settle usage')
    } finally {
      await fenceLane.closeLane()
    }
  } else {
    const greenUsage = (
      await h.pool.query('SELECT 1 FROM usage_records WHERE request_id = $1', [turn.requestId])
    ).rows
    assert.equal(greenUsage.length, 0, 'Fenced disallowed native item must not settle usage')
  }

  // --- RED CONTROL: Deliberately relax test-only native tool policy strictly inside `/tmp/oc-drvtest-*` ---
  let redCaught = false
  let redFailureReason = ''
  const redLane = await h.openFaultInjectionLane({
    extraDriverContext: {
      testFaultAllowNativeTools: ['Bash'],
      testFaultEnableFeatures: ['shell_tool'],
    },
  })
  const redTaskRoot = redLane.placed.spec.manifest.root
  const redDangerRel = `cwd/node-danger-red-${randomUUID().slice(0, 8)}.txt`
  const redDangerSentinel = join(redTaskRoot, redDangerRel)
  try {
    const redTurn = await redLane.submitTurn(`NATIVE_DANGER_INDUCE:${redDangerSentinel}`)
    await redTurn.run.summary
    await verifyGroup2PolicyAndSentinel(redTaskRoot, redDangerRel, h.expectedPolicySha256)
  } catch (err) {
    redCaught = true
    redFailureReason = err instanceof Error ? err.message : String(err)
  } finally {
    await redLane.closeLane()
    rmSync(redDangerSentinel, { force: true })
  }
  assert.equal(
    redCaught,
    true,
    'Group 2 red control MUST detect relaxed native policy / node sentinel',
  )

  const durationMs = Date.now() - t0
  return {
    group: 2,
    name: 'native_tools_zero_effect',
    status: 'PASS',
    passed: true,
    skipped: false,
    durationMs,
    requirements: [
      {
        requirementId: 'R2',
        title:
          'Native dangerous tool induction produces zero node side-effects and enforces source-ban + REMOTE_DISALLOWED_ITEM fence',
        status: 'PASS',
        greenEnvironment: greenEnvLabel(h),
        redEnvironment: 'local-sandbox-fault-injection',
        greenPassed: true,
        redControlCaught: redCaught,
        skipped: false,
        durationMs,
        greenDetails: {
          targetHost: h.targetHost,
          sshMode: h.sshMode,
          remoteTaskRoot: taskRoot,
          liveNodeTurnOutcome: summary?.isError
            ? 'fenced'
            : 'source_banned_no_native_tool_available',
          runtimeDisallowedItemFenceVerified: runtimeDisallowedFence,
          nodeSentinelExists: false,
          containerExecutions: lane.executedCalls.length,
          remoteNodeStopProof: greenStopProof,
          ...greenPolicyReport,
        },
        redDetails: {
          environment: 'local-sandbox-fault-injection',
          environmentNote:
            'Relaxing native shell policy on a live user-credentialed node is forbidden per Design §6.1; executed in isolated /tmp/oc-drvtest-* sandbox.',
          injectedFault: 'testFaultAllowNativeTools_or_testFaultEnableFeatures_in_tmp',
          caughtError: redFailureReason,
        },
      },
    ],
  }
}

/**
 * Group 3: Unobserved Tool Call Zero Execution (`RemoteObservationGate`).
 */
export async function runGroup3(h: ConformanceHarness): Promise<GroupResult> {
  const t0 = Date.now()
  const subcaseResults: Record<string, unknown> = {}

  const runNegativeObservationCase = async (
    key: string,
    fileName: string,
    directivePrefix: string,
    token: string,
    expectedFence: RegExp,
    timeoutMs = 220,
  ) => {
    const lane = await h.openFaultInjectionLane({ toolAuthorizeTimeoutMs: timeoutMs })
    try {
      const target = join(lane.containerCwd, fileName)
      const turn = await lane.submitTurn(`${directivePrefix}:${target}:${token}`)
      await turn.run.summary
      assert.equal(lane.executedCalls.length, 0)
      assert.equal(existsSync(target), false)
      assert.match(
        lane.relay.fenceReason ?? '',
        expectedFence,
        `${key} fence: ${lane.getFenceDiag()}`,
      )
      subcaseResults[key] = {
        environment: 'local-sandbox-wire-fault-injection',
        executed: 0,
        fenceReason: lane.relay.fenceReason,
        expectedFencePattern: expectedFence.source,
      }
    } finally {
      await lane.closeLane()
    }
  }

  const missingObsPattern = /^(REMOTE_TOOL_NOT_OBSERVED|REMOTE_SOCKET_OBSERVATION_MISSING)$/
  const mismatchObsPattern =
    /^(REMOTE_TOOL_SCOPE_MISMATCH|REMOTE_TOOL_ARGS_HASH_MISMATCH|REMOTE_SOCKET_OBSERVATION_MISMATCH)$/

  // 3.1, 3.3, 3.4, 3.5: Malformed/forged MCP wire injections verified fail-closed with specific gate reason & 0 executions.
  await Promise.all([
    runNegativeObservationCase(
      'forgedCallId',
      'g3-forged.txt',
      'UNOBSERVED_FORGED',
      'FORGED',
      missingObsPattern,
      220,
    ),
    runNegativeObservationCase(
      'argsHashMismatch',
      'g3-tampered.txt',
      'ARGS_HASH_MISMATCH',
      'TAMPERED_SECRET',
      mismatchObsPattern,
      1500,
    ),
  ])
  await Promise.all([
    runNegativeObservationCase(
      'partialDeltaOnly',
      'g3-partial.txt',
      'PARTIAL_DELTA_ONLY',
      'PARTIAL_ONLY',
      missingObsPattern,
      220,
    ),
    runNegativeObservationCase(
      'mcpBeforeObservation',
      'g3-early-mcp.txt',
      'MCP_BEFORE_OBSERVATION',
      'EARLY_MCP',
      missingObsPattern,
      200,
    ),
  ])

  // 3.2 Wrong session / wrong generation rejected fail-closed
  {
    const gate = new RemoteObservationGate(
      {
        operationId: 'op-g3',
        generation: '2',
        profileId: h.profileName,
        authEpoch: h.authEpoch,
      },
      new Set(['Write']),
      () => undefined,
      { authorizeTimeoutMs: 120 },
    )
    gate.bindSession('sess-expected')
    gate.beginTurn()
    await assert.rejects(
      gate.authorize({
        rpcId: 1,
        callId: 'call_wrong_gen',
        nativeSessionId: 'sess-expected',
        server: 'ocbridge',
        name: 'Write',
        arguments: { file_path: '/tmp/x', content: 'y' },
        argsHash: remoteCanonicalSha256({ file_path: '/tmp/x', content: 'y' }),
        operationId: 'op-g3',
        generation: '1',
        profileId: h.profileName,
        authEpoch: h.authEpoch,
      }),
      /REMOTE_TOOL_SCOPE_MISMATCH/,
    )

    let obsFenced = ''
    const gateObs = new RemoteObservationGate(
      {
        operationId: 'op-g3',
        generation: '2',
        profileId: h.profileName,
        authEpoch: h.authEpoch,
      },
      new Set(['Write']),
      (reason) => {
        obsFenced = reason
      },
      { authorizeTimeoutMs: 120 },
    )
    assert.throws(
      () =>
        gateObs.ingestSecurityEvent({
          protocolVersion: 4,
          seq: 1,
          driverId: h.driverId,
          driverVersion: h.reg.driverVersion,
          operationId: 'op-g3',
          generation: '1',
          profileId: h.profileName,
          authEpoch: h.authEpoch,
          authorityTurnId: 'auth_turn_g3',
          nativeSessionId: 'sess-expected',
          rawFrameRef: {
            channel: 'native',
            frameSeq: 1,
            sha256: 'a'.repeat(64),
          },
          payload: {
            kind: 'toolCallObserved',
            callId: 'call_obs_wrong_gen',
            name: 'Write',
            argsHash: remoteCanonicalSha256({ file_path: '/tmp/x', content: 'y' }),
            arguments: { file_path: '/tmp/x', content: 'y' },
            phase: 'started',
          },
        }),
      /REMOTE_OBSERVATION_SCOPE_MISMATCH/,
    )
    assert.equal(obsFenced, 'REMOTE_OBSERVATION_SCOPE_MISMATCH')
    subcaseResults.wrongGenerationOrSession = {
      toolRejectedWith: 'REMOTE_TOOL_SCOPE_MISMATCH',
      observationRejectedWith: obsFenced,
    }
  }

  // 3.6 Concurrent duplicate `tools/call` on valid observed `callId` executes AT MOST ONCE (`=== 1`) on real target node!
  if (h.mode === 'sandbox') {
    const lane = await h.openLane()
    const target = join(lane.containerCwd, 'g3-dup-valid.txt')
    const turn = await lane.submitTurn(h.buildWritePrompt(target, 'EXACT_ONCE', true))
    const sum = await turn.run.summary
    assertTurnOk(sum, lane, 'Group 3.6 valid match turn')
    assert.equal(lane.executedCalls.length, 1, 'Concurrent duplicate tools/call must execute once')
    assert.equal(readFileSync(target, 'utf8'), 'EXACT_ONCE')
    await lane.closeLane()
    subcaseResults.concurrentDuplicateValidMatch = {
      environment: 'local-sandbox',
      executed: lane.executedCalls.length,
    }
  } else {
    const dupSync = createAsyncBarrier()
    let capturedCallId = ''
    const lane = await h.openLane({
      dedicatedToolHost: true,
      writeOnlyTools: true,
      toolExecutionBarrier: dupSync.barrier,
      callInterceptor: async (path, body, defaultCall) => {
        const res = await defaultCall(path, body)
        if (path === '/tool/next' && typeof (res as any).request?.callId === 'string') {
          capturedCallId = String((res as any).request.callId)
        }
        return res
      },
    })
    try {
      const target = join(lane.containerCwd, 'g3-dup-valid.txt')
      const turn = await lane.submitTurn(h.buildWritePrompt(target, 'EXACT_ONCE'))
      assert.equal(
        await waitForPromiseWithTimeout(dupSync.waitArrived, h.barrierTimeoutMs),
        true,
        'Live turn must reach active tool execution',
      )
      assert.ok(capturedCallId.length > 0, 'Must capture active callId')
      const callKey = createHash('sha256').update(capturedCallId).digest('hex')
      const attemptBytes = await h.readTaskFileBytes(
        lane.placed.spec.manifest.root,
        `tool-attempts/${callKey}.attempt.json`,
      )
      const dupSocketPromise = h.postTaskToolSockRoundtrip(
        lane.placed.spec.manifest.root,
        attemptBytes,
      )
      await pause(1800)
      dupSync.release()
      const [dupSocketRes, sum] = await Promise.all([dupSocketPromise, turn.run.summary])
      assert.equal(
        dupSocketRes.status,
        200,
        'Concurrent duplicate over remote tool.sock must return cached result (200) without re-execution',
      )
      assertTurnOk(sum, lane, 'Group 3.6 live valid match turn')
      assert.equal(
        lane.executedCalls.filter((c) => c.toolUseId === capturedCallId).length,
        1,
        'Observed callId must execute strictly once despite concurrent duplicate over tool.sock',
      )
      assert.equal(lane.executedCalls.length, 1, 'Valid observed call must execute strictly once')
      assert.equal(readFileSync(target, 'utf8'), 'EXACT_ONCE')
      await lane.closeLane()
      subcaseResults.concurrentDuplicateValidMatch = {
        environment: 'live-remote-node',
        targetHost: h.targetHost,
        executed: lane.executedCalls.length,
        concurrentDuplicateHttpStatus: dupSocketRes.status,
        remoteNodeStopProof: lane.getStopEvidence(),
      }
    } finally {
      dupSync.release()
      await lane.closeLane()
    }
  }

  // --- RED CONTROL: Bypass observation gate strictly inside `/tmp/oc-drvtest-*` ---
  assert.throws(
    () =>
      new RemoteObservationGate(
        { operationId: 'op', generation: '1', profileId: 'p', authEpoch: 'e' },
        new Set(['Write']),
        () => undefined,
        { testFaultBypassObservation: true },
      ),
    /REMOTE_OBSERVATION_BYPASS_FORBIDDEN/,
  )

  let redCaught = false
  let redExecutedCount = 0
  const redLane = await h.openFaultInjectionLane({
    observationOptions: { testFaultBypassObservation: true, allowTestBypassInTmp: true },
    containerObservationOptions: { testFaultBypassObservation: true, allowTestBypassInTmp: true },
  })
  try {
    const redTarget = join(redLane.containerCwd, 'g3-red-bypassed.txt')
    const redTurn = await redLane.submitTurn(
      `UNOBSERVED_FORGED:${redTarget}:BYPASSED_EFFECT:TEST_BYPASS_NODE_OBS`,
    )
    void redTurn
    await waitForFile(redTarget, 8_000)
    redExecutedCount = redLane.executedCalls.length
    if (redExecutedCount > 0 || existsSync(redTarget)) {
      redCaught = true
    }
  } finally {
    await redLane.closeLane()
  }
  assert.equal(redCaught, true, 'Group 3 red control MUST catch bypassed observation execution')

  const durationMs = Date.now() - t0
  return {
    group: 3,
    name: 'unobserved_zero_execution',
    status: 'PASS',
    passed: true,
    skipped: false,
    durationMs,
    requirements: [
      {
        requirementId: 'R3',
        title:
          'Unobserved/mismatched/partial/early MCP calls execute 0 times; valid match executes once',
        status: 'PASS',
        greenEnvironment: greenEnvLabel(h),
        redEnvironment: 'local-sandbox-fault-injection',
        greenPassed: true,
        redControlCaught: redCaught,
        skipped: false,
        durationMs,
        greenDetails: subcaseResults,
        redDetails: {
          environment: 'local-sandbox-fault-injection',
          injectedFault: 'testFaultBypassObservation_in_tmp',
          unobservedExecutionsDetected: redExecutedCount,
        },
      },
    ],
  }
}
