/**
 * Fast structural part of check:pool-behavior. This is NOT a simulation of
 * either driver. Actual adapter tests run in the gateway/master unit shards.
 * A single change in shared code is fine: never require a second file edit.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

const gateway = 'packages/gateway/src/'
const tests = `${gateway}remotePool/__tests__/`
const masterTests = 'packages/commercial/src/__tests__/'
const model = 'packages/protocol/src/inference-pool/contracts.ts'
const adapter = `${gateway}engine/engineAdapter.ts`
const interfaces = {
  LogicalModelCapability: model,
  RequiredTurnCapabilities: model,
  EngineCapabilities: `${gateway}contracts/engineProfiles.ts`,
  EngineAdapter: adapter,
  TurnParams: adapter,
}
type Contract = keyof typeof interfaces

// Ownership index, not a second list of capability VALUES. Static checks
// enforce exhaustive field ownership; runtime tests assert the behavior.
export const behaviorCases = [
  [`${tests}poolBehaviorCapabilities.test.ts`, {
    LogicalModelCapability: 'logicalModel upstreamModelId supportsVision supportedEfforts defaultEffort supportedServiceTiers supportsReadOnly supportsConsultTurn supportsHermeticNoTools supportsSwarm supportsAdaptiveThinking contextWindow',
    RequiredTurnCapabilities: 'needsVision reasoningEffort serviceTier readOnly consultTurn hermeticNoTools needsSwarm',
  }],
  [`${tests}poolBehaviorContext.test.ts`, {
    EngineCapabilities: 'historyMode resumeKind maxPromptBytes supportsNativeCompact nativeCompactMode promptSlotProfile supportsLiteratureSlot',
    EngineAdapter: 'supportsScopedMemoryHints hasNativeConversationHistory bindTurnRecall compactForHandoff hasNativeFollowupRoom readCompactionHandoffSince setGoalState getBoundRepoBinding',
  }],
  [`${tests}poolBehaviorTools.test.ts`, {
    EngineCapabilities: 'permissionModel emitsToolInputDeltas supportsDisconnectedAskUserDetach',
    EngineAdapter: 'toolsets executionTarget permissionModeDegradation pendingToolCalls waitingForUserInput preheat retireIdleForTurn setToolsets setExecutionTarget sendPermissionResponse updateConfig',
    TurnParams: 'permissionMode toolUseIdToName toolMessageIdFactory',
  }],
  [`${tests}poolBehaviorAdvisor.test.ts`, {
    EngineCapabilities: 'supportsAdvisor advisorConsultKind',
    TurnParams: 'readOnly consultTurn collabAgentPolicy antigravitySwarmCompaction',
  }],
  [`${masterTests}poolBehaviorVision.test.ts`, {
    EngineCapabilities: 'multimodalInput',
    TurnParams: 'input modelAuthority',
  }],
  [`${masterTests}poolBehaviorOptions.test.ts`, {
    EngineCapabilities: 'supportsEffort',
    EngineAdapter: 'model effortLevel setModel setEffortLevel requiresReopenForModel',
    TurnParams: 'serviceTier',
  }],
  [`${tests}unsubmittedToolReconcile.test.ts`, {
    EngineCapabilities: 'billingMode emitsCallUsage needsServerRequestId',
    TurnParams: 'creditBudgetFen requestId turnKey usageAttribution sessionTotals',
  }],
  [`${tests}remoteStreamAndReuse.test.ts`, {
    EngineAdapter: 'engineId capabilities executionBackend nativeWriterNeverStarted nativeSessionId isRunning hasWarmProcess lastActivityAt idleWatchdogActivityAt restingUntil toolWaitUntil start submitTurn interrupt shutdown beginPlannedShutdown detachSupersededGeneration detachForSameBackendReplacement waitForOutputDrain clearSessionId setResumeSessionId isResumeIdCompatible isUserCancellationResult getPartialSnapshot writeDelegateTerminal setTraceId',
    TurnParams: 'onEngineFailure queueTurn grokExecutionDescriptor traceId timingDispatch engineAttempt assistantMessageId thinkingMessageId nextDurableEventOrdinal automaticRetryState onEvent onPostTerminalRuntimeEvent',
  }],
] as const satisfies readonly (readonly [string, Partial<Record<Contract, string>>])[]

function hasExecutableCase(source: ts.SourceFile): boolean {
  function check(node: ts.Node): boolean {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        (node.expression.text === 'test' || node.expression.text === 'it') && node.arguments.length >= 2) {
      const fn = node.arguments.at(-1)
      if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return false
      return !ts.isBlock(fn.body) || fn.body.statements.some(s => !ts.isEmptyStatement(s))
    }
    return ts.forEachChild(node, check) === true
  }
  return check(source)
}

export function checkPoolBehavior(read = (file: string) => readFileSync(file, 'utf8')): string[] {
  const errors: string[] = []
  const source = (path: string) => ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true)
  const owner = new Map<string, string>()
  for (const [file, fields] of behaviorCases) {
    if (!hasExecutableCase(source(file))) errors.push(`${file}: missing executable behavior case`)
    for (const [contract, names] of Object.entries(fields)) {
      for (const name of names.split(' ')) {
        const key = `${contract}.${name}`
        if (owner.has(key)) errors.push(`${key}: duplicate scenario owner`)
        owner.set(key, file)
      }
    }
  }
  const requiredMethods = new Set<string>()
  for (const [contract, file] of Object.entries(interfaces)) {
    for (const decl of source(file).statements) {
      if (!ts.isInterfaceDeclaration(decl) || decl.name.text !== contract) continue
      for (const member of decl.members) {
        const name = member.name?.getText()
        const key = `${contract}.${name}`
        if (!owner.delete(key)) errors.push(`${key}: add a local/remote scenario or a tested restriction`)
        if (contract === 'EngineAdapter' && name && ts.isMethodSignature(member) && !member.questionToken) requiredMethods.add(name)
      }
    }
  }
  for (const key of owner.keys()) errors.push(`${key}: stale scenario mapping`)
  for (const [name, file] of [
    ['CodexAdapter', 'engine/codexAdapter.ts'],
    ['AntigravityAdapter', 'engine/antigravityAdapter.ts'],
    ['RemoteEngineAdapter', 'remotePool/remoteEngineAdapter.ts'],
  ] as const) {
    const decl = source(gateway + file).statements.find(s => ts.isClassDeclaration(s) && s.name?.text === name)
    if (!decl || !ts.isClassDeclaration(decl)) {
      errors.push(`${file}: adapter not found`)
      continue
    }
    for (const method of decl.members) {
      if (!ts.isMethodDeclaration(method) || !method.body) continue
      if (method.body.statements.some(s => !ts.isEmptyStatement(s) && !(ts.isReturnStatement(s) && !s.expression))) continue
      const id = method.name.getText()
      // V4 has no process-level trace sink: correlation stays on the turn.
      if (name === 'RemoteEngineAdapter' && id === 'setTraceId') continue
      if (requiredMethods.has(id)) errors.push(`${name}.${id}: required method has an empty body`)
    }
  }
  return errors
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const errors = checkPoolBehavior()
  if (errors.length) {
    console.error(`[pool-behavior] ${errors.join('\n')}`)
    process.exitCode = 1
  } else {
    console.log('[pool-behavior] contract coverage OK; run npm run check:pool-behavior for offline adapter tests')
  }
}
