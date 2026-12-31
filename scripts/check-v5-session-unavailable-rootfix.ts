import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertPreparationLaneCoverage } from './lib/preparationLaneCoverage.js'
import { assertRejectedDispatchFailureHelper, assertTurnDispatchReceiptCoverage } from './lib/turnDispatchReceiptCoverage.js'
import { createProofTsxCache } from './lib/proofTsxCache.js'

const root = process.cwd()
const bridge = readFileSync(join(root, 'packages/commercial/src/ws/userChatBridge.ts'), 'utf8')
// userChatBridge.ts plus modules split out of it (OCV5-821: cronOriginInject.ts).
const bridgeSource = [
  bridge,
  readFileSync(join(root, 'packages/commercial/src/ws/cronOriginInject.ts'), 'utf8'),
].join('\n')
const reconciler = readFileSync(
  join(root, 'packages/commercial/src/dispatch/turnDispatchReconciler.ts'),
  'utf8',
)
// Gateway source set: server.ts plus the modules split out of it (FINDINGS §7.5–7.6: route tables,
// agent/skill handlers, delegate runtime/callbacks/supervision). Source guards below read this so a
// verbatim move between these files keeps them meaningful.
const gatewaySource = [
  'server.ts',
  'gatewayApplication.ts',
  'gatewayBindings.ts',
  'turnHost.ts',
  'turnDecisions.ts',
  'delegateGatewayWork.ts',
  'routes/containerBridgeRoutes.ts',
  'routes/preAuth.ts',
  'routes/platform.ts',
  'routes/system.ts',
  'routes/appConfig.ts',
  'routes/agents.ts',
  'routes/workspaceApi.ts',
  'agentHandlers.ts',
  'skillHandlers.ts',
  'delegateRuntime.ts',
  'delegateCallbacks.ts',
  'delegateSupervision.ts',
  'advisorHandlers.ts',
  'askUserPermissions.ts',
  'cronTaskWebhook.ts',
  'httpMiscHandlers.ts',
  'channelHandlers.ts',
  'inboundDispatch.ts',
  'wsConnection.ts',
  'gatewayFilePolicy.ts',
  'localExecution.ts',
  'routeOverrides.ts',
  'turnFrames.ts',
  'askUserSanitize.ts',
  'gatewayTypes.ts',
  'gatewayLifecycle.ts',
  'gatewayHttp.ts',
  'sessionRepoBinding.ts',
  'turnDispatch.ts',
  'promptQueueDispatch.ts',
  'delegateGuard.ts',
  'skillTrainRuns.ts',
  'agentMessage.ts',
  'delegatePolicy.ts',
  'wechatInboundCompensate.ts',
  'autoDreamSchedule.ts',
  'httpUploadStatic.ts',
]
  .map((f) => readFileSync(join(root, 'packages/gateway/src', f), 'utf8'))
  .join('\n')
// sessionManager.ts plus the modules split out of it (FINDINGS §7.6 M1: sessionTurnRunner.ts).
const sessionManager = ['sessionManager.ts', 'sessionTurnRunner.ts', 'sessionSubmit.ts', 'sessionTail.ts', 'sessionAgentGroups.ts', 'sessionLifecycle.ts', 'sessionTypes.ts', 'sessionTurnOutcome.ts']
  .map((f) => readFileSync(join(root, 'packages/gateway/src', f), 'utf8'))
  .join('\n')
const memoryDir = readFileSync(join(root, 'packages/storage/src/memoryDir.ts'), 'utf8')

const timeout = bridge.match(
  /DEFAULT_PROMPT_QUEUE_PREPARATION_TIMEOUT_MS\s*=\s*([0-9_]+)/,
)
const timeoutMs = timeout ? Number(timeout[1]!.replaceAll('_', '')) : 0
if (timeoutMs < 30_000) {
  throw new Error('[session-unavailable-rootfix] preparation budget is shorter than PG')
}
if (bridge.includes('terminalizeAllEnriching("client_disconnected_before_enrichment_transfer")')) {
  throw new Error('[session-unavailable-rootfix] browser detach still terminalizes enrichment')
}
assertPreparationLaneCoverage(bridge)
assertTurnDispatchReceiptCoverage(bridge,
  readFileSync(join(root, 'packages/commercial/src/ws/turnDispatchReceipt.ts'), 'utf8'))
assertRejectedDispatchFailureHelper(
  readFileSync(join(root, 'packages/commercial/src/dispatch/attachmentTotalFailure.ts'), 'utf8'))
for (const marker of [
  'getExecutors: () => availableExecutors(uidToCronOriginExecutors.get(input.uid.toString()))',
  'if (admit.kind === "already_owned") return { kind: "in_flight" };',
  'forwardInboundFrame(frameData, frameIsBinary, frameLength, dispatchRecord, onWireOutcome)',
]) {
  if (!bridgeSource.includes(marker)) {
    throw new Error(`[session-unavailable-rootfix] missing bridge invariant: ${marker}`)
  }
}
const rejected = reconciler.indexOf("if (res.state === 'rejected')")
const ageGate = reconciler.indexOf('if (age < stuckMs && !hasDeadEvidence) continue', rejected)
if (rejected < 0 || ageGate < 0 || rejected > ageGate) {
  throw new Error('[session-unavailable-rootfix] rejected tombstone is still behind the age gate')
}
if (!sessionManager.includes('totalBudgetMs: 60_000')) {
  throw new Error('[session-unavailable-rootfix] foreground memory barrier retry budget is missing')
}
for (const marker of ['class MemoryBarrierTimeoutError', 'while (quiesceAttempts < 3)']) {
  if (!memoryDir.includes(marker)) {
    throw new Error(`[session-unavailable-rootfix] missing memory barrier invariant: ${marker}`)
  }
}

// INC-20260906-COMMERCIAL-UNIT-HANG-DEFAULT-CODEX-MODEL (updated by OCV5-1053):
// teamMode:true preserves an explicit user model, and falls back to DEFAULT_CODEX_ENGINE_MODEL
// via resolveBridgeTeamLeaderModel when no model is specified. The model-authorization test must
// assert DEFAULT_CODEX_ENGINE_MODEL (never a model literal) for the fallback path and must bound
// its container-frame wait, otherwise a stub assertion failure becomes SESSION_PERSIST_UNAVAILABLE
// + an unbounded await that hangs commercial-unit until the 30 min CI timeout (PR #557, 2026-09-06).
const bridgeTests = readFileSync(
  join(root, 'packages/commercial/src/__tests__/userChatBridge.test.ts'),
  'utf8',
)
if (!/import \{[^}]*DEFAULT_CODEX_ENGINE_MODEL[^}]*\} from "@openclaude\/protocol"/.test(bridgeTests)) {
  throw new Error('[session-unavailable-rootfix] userChatBridge.test.ts must import DEFAULT_CODEX_ENGINE_MODEL')
}
if (!/model: DEFAULT_CODEX_ENGINE_MODEL,\s*teamMode: true,/.test(bridgeTests)) {
  throw new Error('[session-unavailable-rootfix] teamMode:true fallback routing assertion must use DEFAULT_CODEX_ENGINE_MODEL, not a literal')
}
if (!bridgeTests.includes('container never received the forwarded turn within 5s')) {
  throw new Error('[session-unavailable-rootfix] persisted-before-history test lost its bounded container wait')
}
if (!bridge.includes('resolveBridgeTeamLeaderModel(pricing, checker)')) {
  throw new Error('[session-unavailable-rootfix] bridge no longer resolves teamMode fallback leader via resolveBridgeTeamLeaderModel')
}

console.log(
  '[session-unavailable-rootfix] PASS — detach drain, durable cron receipt, rejected convergence and bounded memory retry are locked',
)
console.log('[session-unavailable-rootfix] PASS — INC-20260906-COMMERCIAL-UNIT-HANG-DEFAULT-CODEX-MODEL team-leader default-model test contract is locked')

// INC-20260926-BOX-STAGE-UNKNOWN source regression guard, not end-to-end proof.
// The Box tests and real account canary must separately prove cleanup and
// cross-HTTP business outcomes before its model catalog entry is enabled.
const boxPrelaunch = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxPrelaunchControl.ts'), 'utf8')
const boxJournal = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxDurableJournal.ts'), 'utf8')
const boxFetch = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxToolFetch.ts'), 'utf8')
const boxEgress = readFileSync(join(root,
  'packages/commercial/src/egress/main.ts'), 'utf8')
for (const [source, markers] of [
  [boxPrelaunch, ['fcntl.flock', 'OWNED_RUN', 'OWNED_PROJECT', 'CLOSED', 'CLEANED']],
  [boxJournal, ['boxLaunchPermit', 'markGuardedPrestartStopped',
    'listPrelaunchRecoveryCandidates']],
  [boxFetch, ['reconcilePrelaunchRecovery', 'makeBoxPrelaunchCleanup']],
  [boxEgress, ['boxRecoveryTimer', 'reconcilePrelaunchRecovery(10)']],
] as const) {
  for (const marker of markers) {
    if (!source.includes(marker)) throw new Error(`[box-stage-unknown] missing ${marker}`)
  }
}
console.log('INC-20260926-BOX-STAGE-UNKNOWN source regression guard, not end-to-end proof')

// INC-20260926-BOX-IDLE-WAKE source regression guard, not end-to-end proof.
// The real HIBERNATED→no-paid Box capability probe and signed user-container
// business turn are separate acceptance evidence; never infer them from text.
const boxProvision = readFileSync(join(root,
  'packages/commercial/src/account-pool/cursorSandProvision.ts'), 'utf8')
const boxResolver = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxAccountResolver.ts'), 'utf8')
for (const [source, markers] of [
  [boxProvision, ['allowWakeIfHibernated', 'BOX_WAKE_UNPROVEN',
    'SAND_BOX_RUN_STATE_HIBERNATED']],
  [boxResolver, ['allowWakeIfHibernated?: boolean',
    'allowWakeIfHibernated: args.allowWakeIfHibernated === true']],
  [boxFetch, ['allowWakeIfHibernated: true', 'reconcilePrelaunchRecovery']],
  [boxEgress, ['allowWakeIfHibernated: true', 'boxRecoveryTimer']],
] as const) {
  for (const marker of markers) {
    if (!source.includes(marker)) throw new Error(`[box-idle-wake] missing ${marker}`)
  }
}
console.log('INC-20260926-BOX-IDLE-WAKE source regression guard, not end-to-end proof')

// INC-20260927-BOX-HOOK-RESUME source regression guard, not end-to-end proof.
// The focused real-shape tests and authenticated Box canary are separate proof;
// this only locks the shared fold-before-budget entry used by both routes.
const boxCache = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxCacheAnnotations.ts'), 'utf8')
const boxGate = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxRequestGate.ts'), 'utf8')
const stripAt = boxCache.indexOf('export function stripBoxCcbToolBudgetTail(')
const stripEnd = boxCache.indexOf('export function normalizeBoxSemanticBody(', stripAt)
const foldAt = boxCache.indexOf('const effective = foldBoxCcbHookContext(body);', stripAt)
const budgetAt = boxCache.indexOf('const kept = effective.messages.filter(', foldAt)
if (stripAt < 0 || stripEnd <= stripAt || foldAt <= stripAt
  || foldAt >= stripEnd || budgetAt <= foldAt || budgetAt >= stripEnd
  || !boxGate.includes('classifyBoxContinuation(body)')
  || !boxFetch.includes('continuation_candidate')) {
  throw new Error('[box-hook-resume] shared fold-before-budget continuation path missing')
}
console.log('INC-20260927-BOX-HOOK-RESUME source regression guard, not end-to-end proof')

// INC-20260928-BOX-MULTITOOL-CONTINUATION source regression guard, not end-to-end proof.
if (!boxCache.includes('function bareHookBeforeBudget(')
  || !boxCache.includes('const BARE_HOOK =')
  || !boxCache.includes('const BARE_BUDGET =')
  || !boxCache.includes('const PROGRESS_SENTENCE =')
  || !boxCache.includes('function rejectUnapprovedToolBoundary(')) {
  throw new Error('[box-multitool-continuation] unwrapped hook-plus-budget fold missing')
}
console.log('INC-20260928-BOX-MULTITOOL-CONTINUATION source regression guard, not end-to-end proof')
if (!boxCache.includes('function foldProvenImageCaption(')
  || !boxCache.includes('const current = foldProvenImageCaption(message, assistant);')
  || !boxCache.includes('80x2200>73x2000@1.10')
  || !boxCache.includes('1290x2796>923x2000@1.40')
  || !boxCache.includes('export function strictBoxImageBlock(')) {
  throw new Error('[box-image-continuation] proven caption fold is not on the shared hook path')
}
const preparedSrc = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxPreparedContinuation.ts'), 'utf8')
const preparedGate = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxRequestGate.ts'), 'utf8')
const preparedFetch = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxToolFetch.ts'), 'utf8')
const preparedEgress = readFileSync(join(root,
  'packages/commercial/src/egress/main.ts'), 'utf8')
for (const marker of [
  'export function decisionMayPublish',
  'export function resumeMayPublish',
  'export function authoritiesBind',
  'export function classifyBoxContinuation',
  'export function consumePrepared',
]) {
  if (!preparedSrc.includes(marker)) {
    throw new Error(`[box-prepared-continuation] missing ${marker}`)
  }
}
const preparedPublish = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxToolResumePublish.ts'), 'utf8')
const preparedJournal = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxDurableJournal.ts'), 'utf8')
const preparedClaim = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxToolResumeClaim.ts'), 'utf8')
if (!preparedGate.includes('classifyBoxContinuation')
  || !preparedFetch.includes('continuation_candidate')
  || !preparedEgress.includes('continuation_candidate')
  || !preparedPublish.includes('resumeMayPublish(')
  || !preparedJournal.includes('return claimBoundBoxToolResume(')
  || !preparedClaim.includes('matchPreparedToolResults(')
  || !preparedClaim.includes('consumePrepared(')
  || !preparedSrc.includes('fingerprintOfPrepared')) {
  throw new Error('[box-prepared-continuation] gate, fetch, or egress does not consume the prepared class')
}
console.log('INC-20260928-BOX-MULTITOOL-CONTINUATION image coordinate caption folds on every tool boundary')
const editEcho = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxToolInputEcho.ts'), 'utf8')
const editJournal = `${preparedJournal}\n${preparedClaim}`
const editFinger = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxCallFingerprint.ts'), 'utf8')
if (!editEcho.includes('export function editReplaceAllFalseDefault(')
  || !editEcho.includes('export function selectStoredToolInput(')
  || !editJournal.includes('comparableAssistantContent(')
  || !editJournal.includes('incomingAssistantAccepted(')
  || editJournal.includes('hashAssistantClaimViews(')
  || editFinger.includes('function hashAssistantClaimViews')) {
  throw new Error('[box-edit-default] comparison alias is not on the claim path')
}
console.log('INC-20260928-BOX-MULTITOOL-CONTINUATION edit-default comparison guard')
// INC-20260928-BOX-TOOL-SUCCESS-RECOVERY source regression guard, not end-to-end proof.
// Chunked catalog reads and the terminal-only winner check are source locks.
// They are not a live Box call, a browser journey, or a production ledger proof.
const boxCatalogRead = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxStagedCatalogRead.ts'), 'utf8')
const boxTerminalRecovery = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxToolTerminalRecovery.ts'), 'utf8')
const boxCleanup = readFileSync(join(root,
  'packages/commercial/src/http/proxy/boxRemoteCleanupWorker.ts'), 'utf8')
const boxIndex = readFileSync(join(root, 'packages/commercial/src/index.ts'), 'utf8')
if (!boxCatalogRead.includes('const CHUNK_BYTES = 262_144')
  || !boxCatalogRead.includes('const FILE_MAX_BYTES = 1_048_576')
  || !boxCatalogRead.includes('os.O_NOFOLLOW')
  || boxCatalogRead.includes('maxResponseBytes: 2_097_152')) {
  throw new Error('[box-tool-success-recovery] catalog read no longer uses a bounded chunk under the 1MiB frame cap')
}
if (!boxTerminalRecovery.includes('winner.boxState === "terminal" && winner.proofReason === "worker_complete"')
  || !boxTerminalRecovery.includes('winner.proofReason !== "worker_complete"')) {
  throw new Error('[box-tool-success-recovery] winner check no longer requires a parsed Box terminal proof')
}
const boxBootSettings = readFileSync(join(root, 'packages/commercial/src/configRegistry/bootSettings.ts'), 'utf8')
if (!boxCleanup.includes('allowWakeIfHibernated: false')
  || !boxCleanup.includes('readBoxStagedToolCatalog')
  || !boxIndex.includes('writeRecoveryMessage: createBoxReplayRecoveryWriter(platformRoot())')
  || !/^import \{[^}]*\bplatformRoot\s*\} from "\.\/configRegistry\/bootSettings\.js";$/m.test(boxIndex)
  || !/^export function platformRoot\(env: NodeJS\.ProcessEnv = process\.env\): string \| undefined \{\s*return env\.OC_PLATFORM_ROOT\s*\}$/m.test(boxBootSettings)) {
  throw new Error('[box-tool-success-recovery] cleanup worker no longer reuses the no-wake recovery writer')
}
console.log('INC-20260928-BOX-TOOL-SUCCESS-RECOVERY source regression guard, not end-to-end proof')

// INC-20260907-MEDIA-CURSOR-PRECISION: source regression guard, not end-to-end proof.
// The mediaGeneration integration suite separately verifies real PostgreSQL ordering.
const mediaStore = readFileSync(join(root, 'packages/commercial/src/media-generation/store.ts'), 'utf8')
for (const [name, next, column, rows] of [
  ['listJobs', 'queuePosition', 'created_at', 'jobs'],
  ['listProjects', 'getProject', 'updated_at', 'projects'],
] as const) {
  const start = mediaStore.indexOf(`export async function ${name}(`)
  const end = mediaStore.indexOf(`export async function ${next}(`, start)
  const body = start >= 0 && end > start ? mediaStore.slice(start, end) : ''
  for (const marker of [
    `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at`,
    `const last = result.rows[${rows}.length - 1]`,
    'encodeDateCursor(last.cursor_at, last.id)',
  ]) {
    if (!body.includes(marker)) {
      throw new Error(`[media-cursor-rootfix] ${name} precise keyset contract missing: ${marker}`)
    }
  }
  if (name === 'listProjects' && !body.includes('result.rows.map(({ cursor_at: _cursorAt, ...project }) => project)')) {
    throw new Error('[media-cursor-rootfix] listProjects must strip the private cursor column')
  }
}
const mediaEncoder = mediaStore.slice(mediaStore.indexOf('function encodeDateCursor('), mediaStore.indexOf('function decodeCursor('))
if (!mediaEncoder.includes('JSON.stringify([timestamp, id])') || mediaEncoder.includes('toISOString')) {
  throw new Error('[media-cursor-rootfix] cursor encoder must preserve the raw PostgreSQL timestamp')
}
console.log('[media-cursor-rootfix] PASS — INC-20260907-MEDIA-CURSOR-PRECISION source contracts locked')

// INC-20260921-SAND-UOR-LOOP: source regression guard, not end-to-end proof.
const sandLifecycleSrc = readFileSync(join(root, 'packages/commercial/src/account-pool/cursorSandLifecycle.ts'), 'utf8')
if (sandLifecycleSrc.includes('if (this.now() - op.startedAt > 15 * 60_000) throw new SandProvisionError("UNKNOWN_OPERATION_RESULT")')) {
  throw new Error('[sand-uor-loop] stale in-flight still throws UNKNOWN_OPERATION_RESULT without resetting the operation')
}
if (!sandLifecycleSrc.includes('Stale in-flight must not loop on UNKNOWN_OPERATION_RESULT')) {
  throw new Error('[sand-uor-loop] missing stale in-flight reset contract')
}
if (!/if \(op\.agentId\) \{\s*op\.nonce = nonce\(\);\s*op\.phase = "created";/.test(sandLifecycleSrc)) {
  throw new Error('[sand-uor-loop] stale submitted must rotate nonce then retry sendPrompt on the owned agent')
}
console.log('[sand-uor-loop] PASS — INC-20260921-SAND-UOR-LOOP: source regression guard, not end-to-end proof.')

// INC-20260921-SAND-INSTALL-RETRY: Box sendPrompt is idempotent on nonce+"-install";
// the maintenance bot must exec the heredoc, not invent INSTALLER_B64_MISSING.
const sandInstallerSrc = readFileSync(join(root, 'packages/commercial/src/account-pool/cursorSandInstaller.ts'), 'utf8')
if (!sandInstallerSrc.includes('Do not spawn a subagent')) {
  throw new Error('[sand-install-retry] installer prompt must forbid spawning a subagent')
}
if (!sandInstallerSrc.includes('INSTALLER_B64_MISSING')) {
  throw new Error('[sand-install-retry] installer prompt must forbid invented INSTALLER_B64_MISSING')
}
if (!sandInstallerSrc.includes('execute the exact python3 heredoc below once in THIS Bot')) {
  throw new Error('[sand-install-retry] installer prompt must require executing the heredoc in this Bot')
}
console.log('[sand-install-retry] PASS — INC-20260921-SAND-INSTALL-RETRY: source regression guard, not end-to-end proof.')

// INC-20260921-CCB-TRANSIENT-CONTINUE: source regression guard, not end-to-end proof.
const sessionManagerSrc = sessionManager // sessionManager.ts + sessionTurnRunner.ts + sessionSubmit.ts
if (!sessionManagerSrc.includes('export function isNativeEngineTransientContinuationSafe(')) {
  throw new Error('[ccb-transient-continue] missing native continuation predicate')
}
if (!sessionManagerSrc.includes('turnPermissionCount === 0 && (checkpointSafe || nativeContinuationSafe)')) {
  throw new Error('[ccb-transient-continue] transient continuation must OR native session resume with read-only checkpoint')
}
if (!sessionManagerSrc.includes('TRANSIENT_RETRY_INPUT resumes')) {
  throw new Error('[ccb-transient-continue] missing native-continuation-is-not-replay contract')
}
console.log('[ccb-transient-continue] PASS — INC-20260921-CCB-TRANSIENT-CONTINUE: source regression guard, not end-to-end proof.')

// INC-20260921-CLAUDE-IDENTITY-GUARD: source regression guard, not end-to-end proof.
const identityGuardSrc = readFileSync(
  join(root, 'packages/commercial/src/http/proxy/claudeIdentityGuard.ts'),
  'utf8',
)
const identityCoreSrc = readFileSync(join(root, 'packages/commercial/src/http/proxy/core.ts'), 'utf8')
if (!identityGuardSrc.includes('export async function assertClaudeOAuthIdentity(')) {
  throw new Error('[claude-identity-guard] missing assertClaudeOAuthIdentity')
}
if (!identityCoreSrc.includes('await assertClaudeOAuthIdentity({')) {
  throw new Error('[claude-identity-guard] core.ts must call assertClaudeOAuthIdentity before fetch')
}
if (!identityCoreSrc.includes('EGRESS_IDENTITY_MISMATCH')) {
  throw new Error('[claude-identity-guard] mismatch must fail-closed with EGRESS_IDENTITY_MISMATCH')
}
console.log('[claude-identity-guard] PASS — INC-20260921-CLAUDE-IDENTITY-GUARD: source regression guard, not end-to-end proof.')

// INC-20260923-CCB-FOREGROUND-BASH-CALLBACK: source regression guard, not end-to-end proof.
const foregroundBashCallbackSrc = readFileSync(join(root, 'packages/gateway/src/ccbLocalAgentCallback.ts'), 'utf8')
const foregroundBashServerSrc = gatewaySource
const foregroundBashCardsSrc = readFileSync(join(root, 'packages/web-react/src/components/chat/cards.tsx'), 'utf8')
if (!foregroundBashCallbackSrc.includes('export function finalizeCcbLocalAgentPendingInjections(')) {
  throw new Error('[ccb-foreground-bash] flush predicate missing from ccbLocalAgentCallback.ts')
}
if (!foregroundBashCallbackSrc.includes('foreground_bash_tool_result_already_delivered')) {
  throw new Error('[ccb-foreground-bash] drop reason missing')
}
if (!foregroundBashCallbackSrc.includes("if (!toolUseId || !ids.has(toolUseId)) continue")) {
  throw new Error('[ccb-foreground-bash] missing tool_use_id must still inject')
}
if (!foregroundBashServerSrc.includes('finalizeCcbLocalAgentPendingInjections(session.sessionKey)')) {
  throw new Error('[ccb-foreground-bash] server finalize flush must call the predicate')
}
if (!foregroundBashServerSrc.includes('noteForegroundBashToolResult({')) {
  throw new Error('[ccb-foreground-bash] server must record parser tool_result blocks')
}
if (!foregroundBashCardsSrc.includes('const hideOrphanSilentMeta = suppressErrorAlert && !hasDisplayableBody && !positiveCharge')) {
  throw new Error('[ccb-foreground-bash] empty silent waived rows must skip MetaRow')
}
console.log('[ccb-foreground-bash] PASS — INC-20260923-CCB-FOREGROUND-BASH-CALLBACK: source regression guard, not end-to-end proof.')

// INC-20260907-DELEGATE-LEDGER-REAP: source regression guard, not end-to-end proof.
// The delegateDurable unit suite separately exercises real SQLite retire/prune and
// a real-interval cron heartbeat; this gate only stops the contracts regressing.
const delegateDurableSrc = readFileSync(join(root, 'packages/gateway/src/delegateDurable.ts'), 'utf8')
const delegateJobsSrc = readFileSync(join(root, 'packages/gateway/src/delegateJobs.ts'), 'utf8')
const delegateServerSrc = gatewaySource
const delegateCronSrc = `${readFileSync(join(root, 'packages/gateway/src/cron.ts'), 'utf8')}\n${readFileSync(join(root, 'packages/gateway/src/cronScheduler.ts'), 'utf8')}\n${readFileSync(join(root, 'packages/gateway/src/cronTickRuntime.ts'), 'utf8')}\n${readFileSync(join(root, 'packages/gateway/src/cronJobRunner.ts'), 'utf8')}\n${readFileSync(join(root, 'packages/gateway/src/cronRecovery.ts'), 'utf8')}`

// Retired rows must stay invisible to every runtime read/CAS. If this count drops,
// some statement started seeing audit-only rows and the ledger stopped being
// behaviourally equivalent to the old physical DELETE.
const retiredGuards = (delegateDurableSrc.match(/retired_at IS NULL/g) ?? []).length
if (retiredGuards < 10) {
  throw new Error(
    `[delegate-ledger-reap] expected >=10 "retired_at IS NULL" guards in delegateDurable.ts, found ${retiredGuards}`,
  )
}
if (!delegateDurableSrc.includes('WHERE idempotency_key IS NOT NULL AND retired_at IS NULL')) {
  throw new Error(
    '[delegate-ledger-reap] idempotency unique index must stay partial on retired_at, or a retired cron occurrence key can no longer be reused',
  )
}
for (const marker of ['casRetire(', 'prunePastRetention(', 'DELEGATE_LEDGER_RETENTION_MS', 'retired_at INTEGER']) {
  if (!delegateDurableSrc.includes(marker)) {
    throw new Error(`[delegate-ledger-reap] delegateDurable.ts lost retention contract: ${marker}`)
  }
}
for (const marker of ['reapStaleRunning(', "'heartbeat_timeout'", 'DELEGATE_HEARTBEAT_TIMEOUT_MS', 'persistRetire(']) {
  if (!delegateJobsSrc.includes(marker)) {
    throw new Error(`[delegate-ledger-reap] delegateJobs.ts lost reaper contract: ${marker}`)
  }
}
// idleSec must be captured before fail() rewrites last_activity_at.
if (!delegateJobsSrc.includes('reaped.push({ job: snap, idleSec })')) {
  throw new Error('[delegate-ledger-reap] reapStaleRunning must report the pre-reap idle span')
}
if (!delegateServerSrc.includes('_armDelegateReaper(')) {
  throw new Error('[delegate-ledger-reap] server.ts lost the reaper interval wiring')
}
// Settling the ledger row does not stop the child; the interrupt is what keeps
// "ledger failed" and "subprocess running" from diverging.
if (!delegateServerSrc.includes('delegate_heartbeat_timeout_reaped')) {
  throw new Error('[delegate-ledger-reap] server.ts lost the reap log event')
}
if (!/interrupted = this\.sessions\.interrupt\(job\.sessionKey\) === true/.test(delegateServerSrc)) {
  throw new Error('[delegate-ledger-reap] reaped rows must interrupt their child session')
}
// Protocol events are not a heartbeat (tool_use_detected never reaches onEvent),
// so the cron row needs a timer beat between claim and settle.
if (!delegateCronSrc.includes('startCronDelegateHeartbeat(')) {
  throw new Error('[delegate-ledger-reap] cron.ts lost the claimed-occurrence heartbeat')
}
if (!delegateCronSrc.includes('cronHeartbeat?.stop()')) {
  throw new Error('[delegate-ledger-reap] cron heartbeat must be stopped on every execution path')
}
console.log('[delegate-ledger-reap] PASS — INC-20260907-DELEGATE-LEDGER-REAP source contracts locked')

// INC-20260908-GROK-POOL-NO-COOLDOWN: source regression guard, not end-to-end proof.
// Unit suites (internalGrokRelay / cursorExternalSettle) exercise the classifier,
// the recorder ordering and the last_error contract; this gate only stops the
// production wiring from silently reverting to the counter-only recorder.
const grokRelaySrc = readFileSync(join(root, 'packages/commercial/src/http/internalGrokRelay.ts'), 'utf8')
const commercialIndexSrc = readFileSync(join(root, 'packages/commercial/src/index.ts'), 'utf8')
const cursorSettleSrc = readFileSync(join(root, 'packages/commercial/src/billing/cursorExternalSettle.ts'), 'utf8')
for (const marker of ['export function classifyGrokRelayStatus(', 'export function makeGrokRelayHealthRecorder(', 'health.onFailure(accountId, `grok_http_${statusCode}`)']) {
  if (!grokRelaySrc.includes(marker)) {
    throw new Error(`[grok-pool-cooldown] internalGrokRelay.ts lost health-feedback contract: ${marker}`)
  }
}
// 5xx must stay an 'upstream' outcome (visible, not a strike): a global xAI
// outage cooling every Grok account for 10 minutes would be worse than the
// bug this fixes. If someone folds 5xx back into 'failure', this fires.
if (!/if \(status >= 500\) return 'upstream'/.test(grokRelaySrc)) {
  throw new Error("[grok-pool-cooldown] classifyGrokRelayStatus must map 5xx to 'upstream', never to a health strike")
}
// The relay must be constructed with the tracker-backed recorder; the bare
// counter fallback inside makeGrokRelayHandler is for tracker-less callers only.
if (!/makeGrokRelayHandler\(\{[\s\S]{0,600}?recordStatus: makeGrokRelayHealthRecorder\(\{ health: healthTracker \}\)/.test(commercialIndexSrc)) {
  throw new Error('[grok-pool-cooldown] index.ts must wire makeGrokRelayHealthRecorder({ health: healthTracker }) into makeGrokRelayHandler')
}
// Cursor rows stay OFF the health tracker (materializer whitelist), but the
// failure path must keep writing last_error so the admin table shows it.
if (!cursorSettleSrc.includes('export function planCursorAccountUsageBump(')) {
  throw new Error('[grok-pool-cooldown] cursorExternalSettle.ts lost planCursorAccountUsageBump')
}
if (!/last_error = \$2/.test(cursorSettleSrc) || !/last_error = NULL/.test(cursorSettleSrc)) {
  throw new Error('[grok-pool-cooldown] cursor settle must write last_error on failure and clear it on success')
}
if (/health\.on(Success|Failure)\(/.test(cursorSettleSrc)) {
  throw new Error('[grok-pool-cooldown] cursor settle must not call AccountHealthTracker (materializer whitelist depends on health/status/cooldown)')
}
console.log('[grok-pool-cooldown] PASS — INC-20260908-GROK-POOL-NO-COOLDOWN source contracts locked')

// --- OCV5-180 C data-safety proof (post-201; B1 must append after this block) ---
// Helper-chain source checks first, then real node:test TAP. Do not comment-cheat
// SET LOCAL back into liveFrameClassification.ts — timeout lives in the helper.

const candidateRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const classifySrc = readFileSync(join(candidateRoot, 'packages/commercial/src/db/liveFrameClassification.ts'), 'utf8')
const helperSrc = readFileSync(join(candidateRoot, 'packages/commercial/src/db/boundedReadOnly.ts'), 'utf8')
const healthSrc = readFileSync(join(candidateRoot, 'packages/commercial/src/admin/businessHealth.ts'), 'utf8')
const retentionSrc = readFileSync(join(candidateRoot, 'packages/commercial/src/admin/auditRetention.ts'), 'utf8')
if (!classifySrc.includes('withBoundedReadOnly')) {
  throw new Error('[live-frame-classify] classification must call withBoundedReadOnly')
}
if (!classifySrc.includes('isBoundedReadTimeout')) {
  throw new Error('[live-frame-classify] classification must map helper timeouts via isBoundedReadTimeout')
}
if (!classifySrc.includes('export async function classifyRetiredLiveJournals(')) {
  throw new Error('[live-frame-classify] classifyRetiredLiveJournals export missing')
}
if (!classifySrc.includes('unknown: true')) {
  throw new Error('[live-frame-classify] unknown classification arm missing')
}
if (classifySrc.includes('SET LOCAL statement_timeout')) {
  throw new Error(
    '[live-frame-classify] statement_timeout must stay in boundedReadOnly.ts, not be copied into classifySrc',
  )
}
if (!helperSrc.includes('SET LOCAL statement_timeout')) {
  throw new Error('[live-frame-classify] boundedReadOnly.ts lost SET LOCAL statement_timeout')
}
if (!/BEGIN READ ONLY/.test(helperSrc)) {
  throw new Error('[live-frame-classify] boundedReadOnly.ts lost BEGIN READ ONLY')
}
if (/\bDELETE FROM client_session_live_/.test(classifySrc) || /\bDELETE FROM client_session_live_/.test(helperSrc)) {
  throw new Error('[live-frame-classify] classification must not DELETE live frames')
}
if (!healthSrc.includes('backupFreshness: "not_in_scope"') || healthSrc.includes('ok:')) {
  throw new Error('[live-frame-classify] business health must stay off /healthz.ok and mark backup not_in_scope')
}
if (!retentionSrc.includes('"model_pricing_0903_cw_backup"')) {
  throw new Error('[live-frame-classify] model_pricing_0903_cw_backup must stay on the permanent ledger')
}

const C_FULL_LEAVES = [
  'pricing miss throws and never closes the audit row',
  'settle commits before the audit row closes (query order)',
  'close UPDATE failure keeps usage committed; retry is idempotent and closes',
  'concurrent settlers share one committed usage and close the audit once',
  'audit user mismatch refuses to settle against the foreign wallet',
  'live overrides keep unavailable status, live terminalCode and verified accountId',
  "tick scans only status='pending' and performs no writes when none are pending",
  'settle failure keeps the audit pending; the next tick settles and closes exactly once',
  'connection refusal must remain unknown in the business-health snapshot',
  'a stalled pool acquisition must not outlive the bounded health check',
  'opens BEGIN READ ONLY and never sets default_transaction_read_only on the current txn',
  'query timeout destroys the client and does not hang',
  'late connect success releases once and does not run fn',
  'late connect reject is consumed with no unhandledRejection',
  'timeout then a later call recovers',
  'query timeout on one count stays unknown and the snapshot still settles',
  'retention alone hanging still reports unknown without blocking other items',
  'classifies inflight / tapeRecoverable / uniqueCopy without DELETE',
  'timeout returns unknown with null counts, never fake 0',
  'dry-run restore samples tape reachable vs replay_live and writes nothing',
  'model_pricing_0903_cw_backup is a permanent ledger and never a TTL table',
  'live coverage reports unregistered names; timeout/error is unknown not empty-green',
  'business health snapshot has no ok field and preserves unknown',
  'M4 stops only failed automatic continuations with no answer or tool progress',
  'classifies every frontend-visible retryable code into automatic recovery or an explicit unsafe transport/admission exclusion',
  'includes transient execution failures but excludes user/action and admission failures',
  'normalizes every deployed unexpected runner label to one recovery policy',
  'normalizes backend new-session-required codes and keeps automatic recovery disabled',
  'requires a checkpoint for ambiguous process-loss errors',
  'mints one protocol-valid deterministic identity per source turn',
  'derives the monotonic retry counter from raw controls or compacted terminal stamps',
  'resets one first-event silent recovery, then persistently pauses the same no-progress lineage',
  'pauses a runner-loss lineage after two zero-progress attempts, not one',
  'refuses leftover SERVICE_RESTART checkpoint recovery once the tape already produced output',
  'refuses leftover SERVICE_RESTART when progress is only on leftover frames',
  'refuses SERVICE_RESTART recovery when the turn already billed successful usage',
  'keeps the ordinary retry budget once model, tool, or token progress exists',
  'derives checkpoint safety from exact process and external-action states',
  'resends the original text when an engine_error tape is only a synthetic refusal',
  'accepts the Box refusal code even when the gateway has not normalized it',
  'does not replay when a tool, permission, real answer, or this-turn tokens exist',
  'fails closed on a stringified tool_use payload',
  'does not replay runner-loss, a recovery child, or a turn that already billed output',
  'resends the original text for a CLI session-limit record',
  'keeps the pre-execution allowlist unchanged',
] as const

const C_SESSION_DELETED_LEAVES = [
  'session_deleted persist is SESSION_DELETED, not retryable, and never starts container work',
  'session_deleted admit is SESSION_DELETED, not retryable, and never starts container work',
] as const

const C_FULL_FILES = [
  'packages/commercial/src/__tests__/durableCursorBilling.test.ts',
  'packages/commercial/src/__tests__/boundedReadOnly.test.ts',
  'packages/commercial/src/__tests__/liveFrameClassification.test.ts',
  'packages/protocol/src/__tests__/turnErrorTaxonomy.test.ts',
] as const

const C_SESSION_DELETED_FILES = [
  'packages/commercial/src/__tests__/userChatBridge.test.ts',
  'packages/commercial/src/__tests__/modelAuthorityBridge.test.ts',
] as const

function resolveTsx(fromRoot: string): string {
  try {
    return createRequire(join(fromRoot, 'package.json')).resolve('tsx')
  } catch (first) {
    const snapshot = '/opt/openclaude/node_modules/tsx/dist/loader.mjs'
    if (existsSync(snapshot)) return snapshot
    throw first
  }
}

function summaryValue(tap: string, key: string): number {
  const values = [...tap.matchAll(new RegExp(`^# ${key} (\\d+)\\r?$`, 'gm'))].map((m) => Number(m[1]))
  assert.equal(values.length, 1, `TAP ${key} must appear exactly once`)
  return values[0]!
}

function parseLeafLine(line: string, leafIndent: 4 | 8 | 0 = 4): { ok: boolean; name: string; skip: string | null; todo: boolean } | null {
  const match = new RegExp(`^( {${leafIndent}})(not )?ok \\d+ - (.+)$`).exec(line)
  if (!match) return null
  const rest = match[3]!
  const directive = /^(.*?)\s+#\s*(SKIP|TODO)\b(.*)$/i.exec(rest)
  if (!directive) return { ok: !match[2], name: rest.trim(), skip: null, todo: false }
  const kind = directive[2]!.toUpperCase()
  const reason = directive[3]!.replace(/^\s*:\s*/, '').trim()
  return {
    ok: !match[2],
    name: directive[1]!.trim(),
    skip: kind === 'SKIP' ? reason : null,
    todo: kind === 'TODO',
  }
}

function assertExactLeaves(actual: string[], expected: readonly string[], label: string): void {
  const counts = new Map<string, number>()
  for (const name of actual) counts.set(name, (counts.get(name) ?? 0) + 1)
  for (const name of expected) {
    assert.equal(counts.get(name), 1, `${label}: leaf must appear exactly once: ${name}`)
    counts.delete(name)
  }
  assert.equal(counts.size, 0, `${label}: unexpected leaves ${[...counts.keys()].join(', ')}`)
}

function assertFullTap(tap: string, expected: readonly string[], label: string, leafIndent: 4 | 8 = 4): void {
  assert.equal((tap.match(/^TAP version 13\r?$/gm) ?? []).length, 1, `${label}: missing TAP header`)
  assert.equal((tap.match(/^1\.\.\d+\r?$/gm) ?? []).length, 1, `${label}: missing complete root plan`)
  assert.doesNotMatch(tap, /^\s*not ok\b|^\s*Bail out!/gm)
  const leaves: string[] = []
  for (const line of tap.split(/\r?\n/)) {
    const parsed = parseLeafLine(line, leafIndent)
    if (!parsed) continue
    if (!parsed.ok || parsed.todo || parsed.skip) {
      throw new Error(`${label}: leaf must pass without skip/todo: ${line}`)
    }
    leaves.push(parsed.name)
  }
  assertExactLeaves(leaves, expected, label)
  assert.equal(summaryValue(tap, 'tests'), expected.length, `${label}: tests`)
  assert.equal(summaryValue(tap, 'pass'), expected.length, `${label}: pass`)
  assert.equal(summaryValue(tap, 'fail'), 0, `${label}: fail`)
  assert.equal(summaryValue(tap, 'cancelled'), 0, `${label}: cancelled`)
  assert.equal(summaryValue(tap, 'skipped'), 0, `${label}: skipped`)
  assert.equal(summaryValue(tap, 'todo'), 0, `${label}: todo`)
  assert.equal((tap.match(/^# duration_ms [0-9.]+\r?$/gm) ?? []).length, 1, `${label}: missing TAP completion summary`)
}

function assertSelectedTap(tap: string, expected: readonly string[], label: string, leafIndent: 4 | 8 = 4): void {
  assert.equal((tap.match(/^TAP version 13\r?$/gm) ?? []).length, 1, `${label}: missing TAP header`)
  assert.equal((tap.match(/^1\.\.\d+\r?$/gm) ?? []).length, 1, `${label}: missing complete root plan`)
  assert.doesNotMatch(tap, /^\s*not ok\b|^\s*Bail out!/gm)
  const selected: string[] = []
  let filteredSkips = 0
  for (const line of tap.split(/\r?\n/)) {
    let parsed = parseLeafLine(line, leafIndent)
    if (!parsed) {
      // 顶层 it() 缩进为 0；只收 namePattern 过滤 SKIP，避免把 suite 汇总行当叶子。
      const top = parseLeafLine(line, 0)
      if (top?.skip === 'test name does not match pattern') parsed = top
    }
    if (!parsed) continue
    const wanted = (expected as readonly string[]).includes(parsed.name)
    if (wanted) {
      if (!parsed.ok || parsed.todo || parsed.skip) {
        throw new Error(`${label}: selected leaf must pass: ${line}`)
      }
      selected.push(parsed.name)
      continue
    }
    if (parsed.todo) throw new Error(`${label}: unexpected TODO: ${line}`)
    if (!parsed.ok) throw new Error(`${label}: unexpected failure: ${line}`)
    if (parsed.skip !== 'test name does not match pattern') {
      throw new Error(`${label}: non-selected skip must be runner filter: ${line}`)
    }
    filteredSkips += 1
  }
  assertExactLeaves(selected, expected, label)
  assert.equal(summaryValue(tap, 'fail'), 0, `${label}: fail`)
  assert.equal(summaryValue(tap, 'cancelled'), 0, `${label}: cancelled`)
  assert.equal(summaryValue(tap, 'todo'), 0, `${label}: todo`)
  assert.equal(summaryValue(tap, 'pass'), expected.length, `${label}: selected pass`)
  assert.equal(summaryValue(tap, 'skipped'), filteredSkips, `${label}: filtered skips`)
  assert.equal(summaryValue(tap, 'tests'), expected.length + filteredSkips, `${label}: tests`)
  assert.equal((tap.match(/^# duration_ms [0-9.]+\r?$/gm) ?? []).length, 1, `${label}: missing TAP completion summary`)
}

const proofTsxCache = createProofTsxCache()

async function runTapProof(opts: {
  fromRoot: string
  files: readonly string[]
  expected: readonly string[]
  label: string
  timeoutMs: number
  namePattern?: string
  leafIndent?: 4 | 8
}): Promise<void> {
  for (const rel of opts.files) {
    const abs = join(opts.fromRoot, rel)
    if (!existsSync(abs)) throw new Error(`${opts.label}: missing fixture ${rel}`)
    readFileSync(abs)
  }
  const tsx = resolveTsx(opts.fromRoot)
  const home = mkdtempSync(join(tmpdir(), 'oc-c-data-safety-proof-'))
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TZ', 'SystemRoot']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  for (const dir of ['home', 'state', 'tmp']) mkdirSync(join(home, dir))
  env.HOME = join(home, 'home')
  env.OPENCLAUDE_HOME = join(home, 'state')
  env.TMPDIR = join(home, 'tmp')
  env.NO_COLOR = '1'
  const args = ['--import', tsx, '--test', '--test-reporter=tap']
  if (opts.namePattern) args.push(`--test-name-pattern=${opts.namePattern}`)
  args.push(...opts.files.map((rel) => join(opts.fromRoot, rel)))
  try {
    proofTsxCache.linkInto(env.TMPDIR)
    const tap = await new Promise<string>((resolveProof, rejectProof) => {
      const child = spawn(process.execPath, args, {
        cwd: opts.fromRoot,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let bytes = 0
      let failure: Error | undefined
      const stop = (reason: string): void => {
        failure ??= new Error(reason)
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ESRCH') failure = err as Error
          }
        }
      }
      const onInterrupt = (): void => stop(`${opts.label} interrupted`)
      process.on('SIGINT', onInterrupt)
      process.on('SIGTERM', onInterrupt)
      const timer = setTimeout(() => stop(`${opts.label} timed out`), opts.timeoutMs)
      const capture = (target: 'stdout' | 'stderr', data: Buffer): void => {
        bytes += data.length
        if (bytes > 8 * 1024 * 1024) {
          stop(`${opts.label} exceeded output bound`)
          return
        }
        if (target === 'stdout') stdout += data.toString('utf8')
        else stderr += data.toString('utf8')
      }
      child.stdout.on('data', (data: Buffer) => capture('stdout', data))
      child.stderr.on('data', (data: Buffer) => capture('stderr', data))
      child.on('error', (err) => {
        failure ??= err
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        process.off('SIGINT', onInterrupt)
        process.off('SIGTERM', onInterrupt)
        if (failure || code !== 0 || signal !== null) {
          rejectProof(
            new Error(`${failure?.message ?? `${opts.label} exit=${code} signal=${signal}`}\n${stdout}\n${stderr}`),
          )
          return
        }
        resolveProof(stdout)
      })
    })
    if (opts.namePattern) assertSelectedTap(tap, opts.expected, opts.label, opts.leafIndent)
    else assertFullTap(tap, opts.expected, opts.label, opts.leafIndent)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

// OCV5-179: preserve every original engine lane and the new identity work lane.
// OCV5-415: the Antigravity admission is a seventh tracked lane.
// OCV5-1197: the Pi admission is an eighth tracked lane.
// Independent exact leaves make missing/filtered negative controls fail this same entrypoint.
await runTapProof({
  fromRoot: candidateRoot,
  files: ['scripts/__tests__/preparationLaneCoverage.test.ts'],
  expected: [
    'accepts the eight production preparation lanes',
    'ignores formatting and comment or string decoys',
    ...['cursor', 'zcode', 'antigravity', 'pi', 'annotated', 'codex-grok', 'ccb', 'identity'].flatMap((lane) => [
      `rejects untracked ${lane} work`,
      `rejects empty tracking substituted for ${lane}`,
      `rejects ${lane} work hidden in an uncalled function`,
    ]),
    'rejects an extra tracked callback',
    'rejects a duplicate lane replacing another lane',
    'rejects a non-async tracking callback',
    'rejects malformed source instead of accepting a partial parse',
  ],
  label: 'preparation-lane-coverage',
  timeoutMs: 120_000,
})
console.log('[preparation-lane-coverage] PASS — all eight lanes and 30 exact positive/negative cases, zero skip/cancel')

await runTapProof({
  fromRoot: candidateRoot, files: ['scripts/__tests__/turnDispatchReceiptCoverage.test.ts'],
  expected: [
    'accepts the production bridge connection and extracted receipt handler',
    'ignores whitespace and comment/string decoys',
    'rejects an import of a different module',
    'rejects a disconnected handler even if its old invocation is left in a comment',
    'rejects a disconnected admitted-record lookup context',
    'rejects a handler result that no longer consumes internal receipts',
    'rejects classifier markers hidden in comments or strings',
    'rejects a lost rejected-receipt branch',
    'rejects a lost durable rejection convergence',
    'rejects a definitive container rejection being released to the same recovery identity',
    'rejects weakening a terminal rejection into a different recovery outcome',
    'still accepts the historical terminal failure code literal',
    'rejects an attachment helper call that does not forward the receipt code',
    'accepts the production attachment-total failure helper',
    'rejects a helper that returns an arbitrary string',
    'requires a confirmed, exact, imported PROMPT_PRIVACY_UNAVAILABLE refusal',
    'requires a confirmed, exact, imported SESSION_COMPACT_IN_PROGRESS refusal',
    'rejects an attachment code that is not the parsed byte count',
    'rejects a historical return hidden after an unconditional return',
    'rejects a local function shadowing the protocol helper',
    'rejects a local function shadowing parseIdleRecoveryPending',
    'rejects an idle-recovery template literal that does not interpolate the parsed minutes',
    'rejects an enrichment fence that no longer stops a terminalized turn',
    'rejects malformed source instead of accepting a partial parse',
  ],
  label: 'turn-dispatch-receipt-coverage', timeoutMs: 120_000,
})
console.log('[turn-dispatch-receipt-coverage] PASS — extracted receipt wiring, rejection convergence and enrichment fence; 24 exact cases')

await runTapProof({
  fromRoot: candidateRoot,
  files: C_FULL_FILES,
  expected: C_FULL_LEAVES,
  label: 'c-data-safety-full',
  timeoutMs: 120_000,
})
await runTapProof({
  fromRoot: candidateRoot,
  files: C_SESSION_DELETED_FILES,
  expected: C_SESSION_DELETED_LEAVES,
  label: 'c-session-deleted',
  timeoutMs: 60_000,
  namePattern: 'session_deleted (persist|admit) is SESSION_DELETED',
})

console.log('[cursor-audit-settle-gap] PASS — INC-20260908-CURSOR-AUDIT-SETTLE-GAP executed settle-before-close unique-23505 and COMMIT-before-close')
// Retired in OCV5-1082 (ChatGPT proxy completely removed); keep incident anchor in comment:
// INC-20260908-CHATGPT-CONNECT-CAP executed pending+active reservation transport proof
console.log('[session-deleted-wire] PASS — INC-20260908-SESSION-DELETED-WIRE executed admit+persist SESSION_DELETED transport proof')
console.log('[live-frame-classify] PASS — INC-20260908-LIVE-FRAME-CLASSIFY executed bounded helper classify/unknown/connect/query proof')

// INC-20260908-LATE-DELEGATE-OWNER: source regression guard, not end-to-end proof.
// Isolated unit suites cover seal/sink-pending/T2 isolation, validator,
// materialize stamp, persist owner-merge, and the read-only historical planner.
const lateDelegateHelperSrc = readFileSync(join(root, 'packages/gateway/src/delegateLateCompletion.ts'), 'utf8')
const lateSessionManagerSrc = sessionManager // sessionManager.ts + split-out modules (OCV5-480)
const lateServerSrc = gatewaySource
const lateTapeFacadeSrc = readFileSync(join(root, 'packages/commercial/src/http/losslessTurnTape.ts'), 'utf8')
const lateTapeSrc = `${lateTapeFacadeSrc}\n${readFileSync(join(root, 'packages/commercial/src/db/sessions/losslessTurnTapeCore.ts'), 'utf8')}\n${readFileSync(join(root, 'packages/commercial/src/db/sessions/losslessTurnTapeParse.ts'), 'utf8')}`
const latePersistSrc = `${readFileSync(join(root, 'packages/web-react/src/lib/persist.ts'), 'utf8')}\n${readFileSync(join(root, 'packages/client-core/src/persist.ts'), 'utf8')}`
const lateSocketSrc = [
  'packages/web-react/src/lib/chat/socket.ts',
  'packages/client-core/src/chat/socket/serverHistoryMerge.ts',
  'packages/client-core/src/chat/socketCore/sessionLifecycleOps.ts',
]
  .map((rel) => readFileSync(join(root, rel), 'utf8'))
  .join('\n')
const latePgSrc = readFileSync(join(root, 'packages/commercial/src/db/pgSessionsBackend.ts'), 'utf8')
const latePlannerSrc = readFileSync(join(root, 'scripts/ops/requeue-failed-tape-jobs.ts'), 'utf8')
for (const [name, src, marker] of [
  ['delegateLateCompletion.ts', lateDelegateHelperSrc, 'export function lateDelegateLogicalRunKey('],
  ['sessionManager.ts', lateSessionManagerSrc, 'deliverLateDelegateAgentGroup('],
  ['sessionManager.ts', lateSessionManagerSrc, 'this._sealOwnerTurn(session, turnKey)'],
  ['sessionManager.ts', lateSessionManagerSrc, 'private _admitExactOwnerRun('],
  ['sessionManager.ts', lateSessionManagerSrc, "if (rec.state === 'buffered' || rec.state === 'inflight') continue"],
  ['server.ts', lateServerSrc, 'delegate card dropped: missing frozen owner locator'],
  ['losslessTurnTape.ts', lateTapeFacadeSrc, '../db/sessions/losslessTurnTapeCore.js'],
  ['losslessTurnTape.ts', lateTapeSrc, 'const groupBillingOwnerTurnKey = continuationOfTurnKey ?? turnKey'],
  ['persist.ts', latePersistSrc, 'export function reconcileLateDelegateAgentGroups('],
  ['socket.ts', lateSocketSrc, 's.messages = reconcileLateDelegateAgentGroups(s.messages)'],
  ['pgSessionsBackend.ts', latePgSrc, '{ continuationOfTurnKey: header.continuationOfTurnKey }'],
  ['pgSessionsBackend.ts', latePgSrc, 't.continuation_of_turn_key'],
  ['pgSessionsBackend.ts', latePgSrc, '{ continuationOfTurnKey: extras?.continuationOfTurnKey }'],
  ['requeue-failed-tape-jobs.ts', latePlannerSrc, 'oc-late-delegate-plan-v2\\0'],
  ['requeue-failed-tape-jobs.ts', latePlannerSrc, 'partial_request_fence'],
] as const) {
  if (!src.includes(marker)) {
    throw new Error(`[late-delegate-owner] ${name} lost exact-owner contract: ${marker}`)
  }
}
const lateIdentitySrc = readFileSync(join(root, 'packages/gateway/src/contracts/lateDelegateIdentity.ts'), 'utf8')
const lateIdentityFunction = lateIdentitySrc.match(/export function deriveLateDelegateRunKey\([\s\S]*?\n\}/)?.[0]
if (!lateDelegateHelperSrc.includes("import { deriveLateDelegateRunKey, type DelegateOwnerTurnLocator } from './contracts/lateDelegateIdentity.js'")
  || !lateDelegateHelperSrc.includes('return deriveLateDelegateRunKey(owner, runId)')
  || !lateIdentityFunction?.includes("return createHash('sha256')\n    .update('oc-late-delegate-run-v1\\0')\n    .update(owner.parentTurnKey)\n    .update('\\0')\n    .update(runId)\n    .digest('hex')")) {
  throw new Error('[late-delegate-owner] tape key must derive from the logical run, not the content hash')
}
console.log('[late-delegate-owner] PASS — INC-20260908-LATE-DELEGATE-OWNER: source regression guard, not end-to-end proof.')

// Execute reviewed B1 behavior with exact leaf names/counts; no production DB.
const B1_OWNER_LEAVES = [
  "identity is deterministic and insertion-order insensitive",
  "locator validation is strict",
  "continuation args carry owner locator, empty text, deterministic 64-hex tape key",
  "seal-before: matching current turn buffers and drains with that turn",
  "sealed owner rejects re-buffer; the caller must use the late path",
  "cross-turn owner is rejected: a T1 group never buffers onto T2",
  "drain(turnKey) never takes another turn’s late entries",
  "invalid locator is rejected before touching the buffer",
  "absent parent session returns false (caller persists via frozen locator)",
  "same owner/run is idempotent in the ordinary buffer; conflict is visible",
  "cross-session owner locator is rejected even when turnKey matches",
  "writes one restricted continuation; retry is idempotent; conflict suppressed",
  "cross-session sessionKey/peer mismatch never schedules a write",
  "invalid locator never schedules a write",
  "queued outcome is reliable waiting, not a drop: retry keeps one card",
  "stageDurable failure does not cache-swallow the same payload retry",
  "concurrent same-payload late deliveries merge into one inflight write",
  "session_deleted is terminal and does not resurrect",
  "acked root run stays unique after FIFO eviction of the admission map",
  "root drain claims the logical run so late does not mint a second card",
  "256 sequential ACK of other owners cannot duplicate a live buffered run",
  "sink-pending inflight survives other-owner ACK churn; late does not mint a second card",
  "fresh manager stages a late completion without relying on local root state",
  "root persist drop is not durable: late retry of the same run is allowed",
  "seal-after path: one continuation card for T1, zero pollution in T2, no duplicate",
  "seal-before contrast: the same group buffered mid-turn rides the owner tape",
  "freezes the exact owner at launch and passes it to the buffer",
  "routes to the persistent late path when the exact-owner buffer rejects",
  "falls back to ownerless buffering when no webchat progress target exists",
  "512 capacity-rejected attempts cannot evict a live frozen owner onto T2"
] as const
await runTapProof({
  fromRoot: candidateRoot,
  files: ["packages/gateway/src/__tests__/delegateLateCompletion.test.ts"],
  expected: B1_OWNER_LEAVES,
  label: "b1-owner",
  timeoutMs: 120_000,
  leafIndent: 8,
})

const B1_SHUTDOWN_LEAVES = [
  "shutdown waits for the real durable receipt before clearing the sink, not for a local root lookup",
  "a missing managed sink rejection is consumed and releases admission for a later durable retry"
] as const
await runTapProof({
  fromRoot: candidateRoot,
  files: ["packages/gateway/src/__tests__/lateDelegateShutdown.test.ts"],
  expected: B1_SHUTDOWN_LEAVES,
  label: "b1-shutdown",
  timeoutMs: 120_000,
  leafIndent: 4,
})

const B1_ROOT_LEAVES = [
  "fingerprint changes when transcript/status change and ignores ordinal",
  "inspect: same published records are idempotent; different content conflicts; parts stay deleted",
  "inspect: missing root, incomplete records, or lookup EIO are retryable",
  "inspect: ready root without the run proceeds; other user retry; envelope session mismatch rejects",
  "prepare skips materialize when root already has the same run",
  "finalize HTTP path is idempotent and does not run Phase A visible publish",
  "finalize retries when owner records are incomplete, not when parts were legally deleted",
  "finalize conflicts when root run content differs",
  "leader: same run cannot ACK before the root is durable and visible",
  "leader: idempotent root hit must not bypass payload/envelope locator check",
  "inspect: unready root is retry; header/record identity mismatch is retry",
  "ordinary root finalize does not extra-read all parts before admission",
  "same run on purged-parts root ACKs 200 and drains",
  "no-run purged-parts root publishes Phase A and dequeues",
  "root clientMessageId stamp ACKs the same run and real drain never quarantines",
  "legacy unstamped root does not acquire a later header clientMessageId stamp",
  "root header versus published origin mismatch is an immutable conflict",
  "late group cannot hide its conflicting origin under the trusted root stamp",
  "different published content is 409 fatal, not a durable retry loop",
  "unready root queues then drains after visible+finalized records appear",
  "EIO then restore published records drains the real queue"
] as const
await runTapProof({
  fromRoot: candidateRoot,
  files: ["packages/commercial/src/__tests__/lateDelegateRootAuthority.test.ts"],
  expected: B1_ROOT_LEAVES,
  label: "b1-root",
  timeoutMs: 120_000,
  leafIndent: 4,
})

const B1_DIRECT_LEAVES = [
  "hydrateDirectTapePage deferred locator carries header owner, not a pre-stamped fixture",
  "listTurnTapeRecordsImpl forward and before stamp continuation owner from header SELECT"
] as const
await runTapProof({
  fromRoot: candidateRoot,
  files: ["packages/commercial/src/__tests__/directTapePageOwner.test.ts"],
  expected: B1_DIRECT_LEAVES,
  label: "b1-direct",
  timeoutMs: 120_000,
  leafIndent: 4,
})

const B1_PLANNER_LEAVES = [
  "parseRequeueArgs defaults to dry-run",
  "late-delegate planner: exact owner → continuation; missing root is retryable skip",
  "snapshot planner emits missing/unchecked instead of empty plans[]",
  "planner group hash covers transcript/result/status and fence is per-requestId",
  "CLI snapshot path prints per-group plans and refuses execute",
  "stage 1 requeues materialization; stage 2 skips when settlement is unverified",
  "complete materialization is not requeued",
  "verified matching billing job is kind-precise requeued",
  "verified mismatched authority stops at manual_reconcile",
  "job authority prefers column then payload",
  "waiver jobs must match turnKey and reason, not only billingAnchorId",
  "any manual_reconcile settlement blocks every settlement requeue on that tape",
  "production target matches env-file source and host, not only exact db name",
  "resolveTapeIdentities refuses tape_id LIMIT 1 collisions",
  "execute re-reads under composite FOR UPDATE in the same transaction"
] as const
await runTapProof({
  fromRoot: candidateRoot,
  files: ["scripts/__tests__/requeueFailedTapeJobs.test.ts"],
  expected: B1_PLANNER_LEAVES,
  label: "b1-planner",
  timeoutMs: 120_000,
  leafIndent: 4,
})

await runTapProof({
  fromRoot: candidateRoot,
  files: ['packages/gateway/src/__tests__/v3MasterSink.test.ts'],
  expected: ["late agent-group continuation defers visible until after parts+finalize"],
  label: 'b1-visible-order',
  timeoutMs: 60_000,
  namePattern: "late\\ agent\\-group\\ continuation\\ defers\\ visible\\ until\\ after\\ parts\\+finalize",
})
console.log("[late-delegate-owner] PASS — INC-20260908-LATE-DELEGATE-OWNER executed exact-owner seal, durable retry, root records, origin stamp and read-only planner")

// OCV5-188 A append: reviewed fixed contract; existing proofs above are unchanged.
// OCV5-188 A: no-PG FS/relay artifact proof. Final ledger assertions run in PR-2.
const A_EXTERNAL_FILES = [
  "packages/commercial/src/__tests__/cursorExternalApiOutbox.test.ts",
  "packages/commercial/src/__tests__/cursorExternalCancel.unit.test.ts",
  "packages/commercial/src/__tests__/cursorExternalErrorEvidence.test.ts"
] as const;
const A_EXTERNAL_LEAVES = [
  "only selfhost gets the explicit StateDirectory path; commercial never defaults",
  "intent then ready, seal-once does not rewrite, unlink removes",
  "intent cannot replace an existing ready",
  "corrupt / unknown / oversized files are observed and do not starve later ready",
  "classified terminalCode is persisted without the raw error message",
  "writeAllSync resumes after a short write and fails closed on zero progress",
  "unwritable directory fails open and does not fall back to the selfhost path",
  "live timer continues after the first completed empty batch",
  "second batch still runs after a non-empty first scan, then stop drains and restart works",
  "scanOnce failure does not pin inFlight; the next tick retries",
  "listBatch stops at the file limit without requiring a full sorted listing",
  "bounded batches eventually visit every retained record regardless of dirent order",
  "a later ready behind long-lived intent/unknown/corrupt becomes visible",
  "new files are visited and deleted files do not stall the cursor",
  "scanOnce does not starve a later ready when the first settle exceeds the batch budget",
  "OS RLIMIT_FSIZE short write fails intent and does not clobber an existing ready",
  "native: hang-up after positive output seals USER_CANCELLED reported partial",
  "native: hang-up after explicit zero output is USER_CANCELLED reported zero",
  "native: hang-up before any usage keeps intent/unobserved",
  "buffered: hang-up after positive output seals USER_CANCELLED reported partial",
  "buffered: hang-up after explicit zero output is USER_CANCELLED reported zero",
  "buffered: hang-up before any usage keeps intent/unobserved",
  "nonstream: hang-up after positive output seals USER_CANCELLED reported partial",
  "nonstream: hang-up after explicit zero output is USER_CANCELLED reported zero",
  "nonstream: hang-up before any usage keeps intent/unobserved",
  "native: reported error frame persists only stable evidence and preserves wire error",
  "buffered: reported error frame persists only stable evidence and preserves wire error",
  "nonstream: reported error frame persists only stable evidence and preserves wire error"
] as const;
const { createHash: hashAProof } = await import('node:crypto');
const { realpathSync: realAProof } = await import('node:fs');
for (const pkg of ['commercial', 'gateway', 'protocol', 'kernel', 'storage']) {
  assert.equal(realAProof(join(candidateRoot, 'node_modules/@openclaude', pkg)),
    realAProof(join(candidateRoot, 'packages', pkg)), `A proof workspace escaped candidate: ${pkg}`);
}
const aSourceFiles = [...A_EXTERNAL_FILES,
  'packages/commercial/src/billing/cursorExternalApiOutbox.ts',
  'packages/commercial/src/http/proxy/cursorExternal.ts',
  'packages/commercial/src/http/proxy/cursorExternalPool.ts',
  'packages/gateway/src/catalogBoundSandRelay.ts',
  'packages/gateway/src/engine/cursorSandRelay.ts',
  'packages/gateway/src/engine/cursorSandInference.proto',
  'packages/commercial/src/__tests__/helpers/cursorExternalApiShortwrite.worker.ts'];
const aSource = Object.fromEntries(aSourceFiles.map((rel) => [rel,
  hashAProof('sha256').update(readFileSync(join(candidateRoot, rel))).digest('hex')]));
console.log(JSON.stringify({ contractId: 'A-external-FS-relay-start', root: candidateRoot,
  node: process.version, modules: process.versions.modules, source: aSource,
  expected: { leaves: A_EXTERNAL_LEAVES, count: A_EXTERNAL_LEAVES.length, skipped: 0 } }));
await runTapProof({ fromRoot: candidateRoot, files: A_EXTERNAL_FILES,
  expected: A_EXTERNAL_LEAVES, label: 'a-external-FS-relay', timeoutMs: 120_000, leafIndent: 4 });
console.log(JSON.stringify({ contractId: 'A-external-FS-relay', source: aSource,
  result: 'existing runTapProof verified all 28 fixed leaves exactly once, child exit0, zero skip/todo/fail',
  boundary: 'real FS/scanner/shortwrite and relay cancel/error evidence; no PG or retry claim' }));
console.log('[cursor-external-billing] PASS — exact 28 no-PG FS/relay leaves; ledger/restart/retry verified separately in PR-2');

// OCV5-407: Codex "Selected model is at capacity. Please try a different model."
// is a capacity burst. It must classify as model_capacity and get the bounded
// silent retry (original + five retries) on both delivery shapes; only wording without any
// capacity word stays model_not_available (1 attempt, switch-model card).
const CODEX_CAPACITY_CLASSIFY_LEAVES = [
  'OCV5-407: Codex at-capacity + try a different model is model_capacity (bare + JSON wrap)',
  'OCV5-407: any capacity word keeps try a different model on model_capacity',
] as const
await runTapProof({
  fromRoot: candidateRoot,
  files: ['packages/gateway/src/__tests__/errorClassify.test.ts'],
  expected: CODEX_CAPACITY_CLASSIFY_LEAVES,
  label: 'codex-capacity-classify',
  timeoutMs: 120_000,
  namePattern: 'OCV5-407',
  leafIndent: 4,
})
const CODEX_CAPACITY_RETRY_LEAVES = [
  'model_capacity: 两种投递形态都恰好 6 次尝试',
  'model_not_available: 两种投递形态都恰好 1 次尝试',
] as const
await runTapProof({
  fromRoot: candidateRoot,
  files: ['packages/gateway/src/__tests__/terminalErrorSurfaceMatrix.test.ts'],
  expected: CODEX_CAPACITY_RETRY_LEAVES,
  label: 'codex-capacity-retry',
  timeoutMs: 120_000,
  namePattern: '^(model_capacity|model_not_available): ',
  leafIndent: 4,
})
console.log(
  '[codex-capacity-retry] PASS — INC-20261013-CODEX-CAPACITY-NOT-AVAILABLE executed at-capacity classify and 6-attempt silent retry on throw and resolved shapes',
)

// OCV5-655: exact catalog/emitter/switch leaves reject missing engines and skipped tests; runners are synthetic.
const PRESENTATION_CONTRACT_LEAVES = [
  'every catalog error has safe Chinese copy, known actions and a valid wire envelope',
  'compaction admission rejection has an exact durable code and only an explicit retry',
  'account verification requires action, not automatic continuation',
  'display aliases do not modify billing or automatic recovery policy',
  'HTTP and WS envelopes preserve all legacy fields and never interpolate raw errors',
  'retry presentation distinguishes queued, accepted, exhausted and unknown legacy limits',
  'real HTTP error emitter adds public copy without changing guidance or internal identifiers',
  'bridge rejection keeps routing and retry denial while adding safe catalog metadata',
  'accepted recovery status uses persisted actual limit and has no prompt or internal request id',
  ...['ccb', 'codex', 'grok', 'cursor', 'zcode', 'antigravity'].flatMap((from) =>
    ['ccb', 'codex', 'grok', 'cursor', 'zcode', 'antigravity'].map((to) =>
      `engine matrix ${from} -> ${to}: isolate state, retain text/image/tool history, no notice flood`)),
]
await runTapProof({
  fromRoot: candidateRoot,
  files: [
    'packages/protocol/src/__tests__/userErrorCatalog.test.ts',
    'packages/commercial/src/__tests__/userErrorPresentation.test.ts',
    'packages/gateway/src/__tests__/modelSwitchMatrix.test.ts',
  ],
  expected: PRESENTATION_CONTRACT_LEAVES,
  label: 'user-errors-engine-switch', timeoutMs: 120_000,
})
console.log(`[user-errors-engine-switch] PASS — INC-20261028-ERRORS-ENGINE-SWITCH executed all 43 catalog, emitter and six-engine switch leaves without paid calls plus account verification and compaction admission (${PRESENTATION_CONTRACT_LEAVES.length} total)`)

await runTapProof({
  fromRoot: candidateRoot,
  files: ['packages/gateway/src/__tests__/antigravityAdapter.test.ts'],
  expected: ['multimodal switch history fits the actual stdin envelope and retains the current text'],
  namePattern: '^multimodal switch history fits the actual stdin envelope',
  label: 'multimodal-history-envelope',
  timeoutMs: 120_000,
})
console.log('[multimodal-history-envelope] PASS — actual Antigravity fake-CLI stdin fits after multimodal history trimming')

await runTapProof({
  fromRoot: candidateRoot,
  files: ['packages/commercial/src/__tests__/containerApiProxy.test.ts'],
  expected: [
    'OCV5-659 body read failures are connection errors and never forwarded',
    'OCV5-659 complete request at the byte cap still reaches container lookup',
    'rejects oversized request bodies before dispatch',
  ],
  namePattern: 'OCV5-659|rejects oversized request bodies before dispatch',
  label: 'container-request-body-errors',
  timeoutMs: 120_000,
})
console.log('[container-request-body-errors] PASS — aborted reads never become size errors or forward partial bytes; 512KiB cap remains enforced')

await runTapProof({
  fromRoot: candidateRoot,
  files: ['packages/commercial/src/__tests__/antigravityRelay.test.ts'],
  expected: [
    'OCV5-659 relay stream failures do not become size errors or reserve credits',
    'OCV5-659 relay metadata and generate byte caps still reject before billing',
  ],
  namePattern: 'OCV5-659',
  label: 'relay-request-body-errors',
  timeoutMs: 120_000,
})
console.log('[relay-request-body-errors] PASS — relay read errors never reserve credits or become 413; metadata and generate byte caps remain enforced')

// INC-20261104-ANTIGRAVITY-DELIVERY: real subprocess -> runner -> SQLite reopen.
// This is an executed local durability proof, not production PG or wallet proof.
await runTapProof({
  fromRoot: candidateRoot,
  files: ['packages/gateway/src/__tests__/antigravityDeliveryPersistence.test.ts'],
  expected: [
    'terminal-response-only survives SQLite reopen (1 terminal frames, one delivery/settlement)',
    'terminal-response-only survives SQLite reopen (3 terminal frames, one delivery/settlement)',
    'native-only survives SQLite reopen (1 terminal frames, one delivery/settlement)',
    'native-only survives SQLite reopen (3 terminal frames, one delivery/settlement)',
    'completed Studio export survives a masked generation 413 (one CLI, no resubmit, durable partial answer)',
  ],
  label: 'antigravity-durable-delivery',
  timeoutMs: 120_000,
})
console.log('[antigravity-durable-delivery] PASS — terminal/native fallback and Studio partial delivery after masked 413, one side effect/settlement and durable SQLite reopen')

// INC-20261112-AGY-ROUTE-LIFETIME: actual adapter/process keepalive and Stop.
await runTapProof({
  fromRoot: candidateRoot,
  files: ['packages/gateway/src/__tests__/antigravityAdapter.test.ts'],
  expected: ['INC-20261112-AGY-ROUTE-LIFETIME: live silent tool renews exact route and Stop ends heartbeat'],
  namePattern: 'INC-20261112-AGY-ROUTE-LIFETIME',
  label: 'antigravity-route-heartbeat',
  timeoutMs: 120_000,
})
console.log('[antigravity-route-heartbeat] PASS — executed live silent tool heartbeat and Stop; local process proof, not paid live inference')

// INC-20260920-CC-BETA-FALLBACK-CREDIT: real loopback HTTP through the proxy.
await runTapProof({
  fromRoot: candidateRoot,
  files: ['packages/commercial/src/__tests__/anthropicProxy.integ.test.ts'],
  expected: ['INC-20260920-CC-BETA-FALLBACK-CREDIT: HTTP beta forwarding delivers SSE and rejects unknown beta'],
  namePattern: 'INC-20260920-CC-BETA-FALLBACK-CREDIT',
  label: 'cc-fallback-beta-http',
  timeoutMs: 120_000,
})
console.log('[cc-fallback-beta-http] PASS — loopback HTTP delivers SSE with allowed beta and blocks unknown beta; repositories are fixtures, not production ledger proof')
