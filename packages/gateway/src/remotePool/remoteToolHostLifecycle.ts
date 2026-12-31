/**
 * ToolHost prewarm/standby lifecycle, platform context construction, multimodal turn
 * content extraction/materialization, permission prompt bridging, and broker attachment
 * for `RemoteContainerLane`.
 */
import {
  desktopNativeProbeSettings, desktopToolHostEnvironment, laneStandbySelection, standbyToolHostInheritance,
} from '../gatewayRuntimeSettings.js'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  AuthorityKeyring,
  ModelAuthorityPayload,
  PromptPrivacyPolicy,
  RemoteControlReply,
  RemoteDriverTurnContentBlock,
  RemotePresentationItem,
  RemoteReceiptV4,
  RemoteSecurityEvent,
  ToolTerminationReason,
} from '@openclaude/protocol'
import type { ToolBrokerTransport } from '@openclaude/protocol/exec-env'
import type { Cc5FinanceTerminalOutcome } from '../cc5Finance.js'
import type { TurnParams } from '../engine/engineAdapter.js'
import type { PermissionRequest } from '../engine/engineEvents.js'
import { resolveEngineRemoteContextBuilder, type EngineCreateOpts } from '../engine/registry.js'
import { isDesktopTurnWorkspace } from '../engineCwd.js'
import { desktopComputerPort, type DesktopComputerPort } from '../execEnv/desktopComputer.js'
import { isEffectiveSwarmReadOnlyTurn } from './swarmReadOnlyLeasePolicy.js'
import {
  DesktopNodeToolHost,
  isDesktopExecEnvEnabled,
  resolveDesktopExecutionRoot,
} from '../execEnv/desktopNodeToolHost.js'
import {
  getSharedStandbyToolHostPool,
  type StandbyRemoteToolHostPool,
} from '../execEnv/remoteToolHostPool.js'
import type { IntelligentUiApplied } from '../promptSlots.js'
import { SubprocessRunner } from '../subprocessRunner.js'
import {
  createDefaultLaneBroker,
  resolveSelfhostRemoteLaneBroker,
  type ExternalCapabilityTokenSupplier,
  type RemoteLaneToolBroker,
  type SelfhostRemoteLaneBrokerBinding,
} from './containerLaneBroker.js'
import {
  isVisionTransportSupportedForDriver,
  normalizeRemoteServiceTierFromContract,
} from './driverContract.js'
import {
  DEFAULT_MAX_IMAGE_BYTES,
  inferImageMimeFromPath,
  materializeRemoteTurnContentBlocks,
  resolveTrustedMediaRoots,
} from './remoteMediaMaterializer.js'
import type { RemotePoolHttpTarget, RemotePoolStreamOpener } from './remotePoolTransport.js'
import {
  Cc5ToolHost,
  REMOTE_V4_TOOL_INPUT_MAX_BYTES,
  REMOTE_V4_TOOL_RESULT_MAX_BYTES,
  compileCc5ToolCatalog,
  privateDirAsync,
  syncDirAsync,
  type Cc5HostProfile,
  type Cc5ToolCatalog,
  type Cc5ToolResult,
} from './toolCatalog.js'
import { remotePoolNeed, type RemotePoolBinding } from './types.js'

const inferredMimeBlocks = new WeakSet<RemoteDriverTurnContentBlock>()
const optionalImageBlocks = new WeakSet<RemoteDriverTurnContentBlock>()

export type LaneToolHost = Pick<Cc5ToolHost, 'tools' | 'execute' | 'close'> &
  Partial<Pick<Cc5ToolHost, 'cancel' | 'closed'>>

export interface PlatformToolContext {
  profile: Cc5HostProfile
  env: NodeJS.ProcessEnv
  refreshMcpCaller?: import('../callerIdentity.js').RemoteMcpCallerRefresh
  refreshBrokerHook?: (opts?: { readonly force?: boolean; readonly readOnly?: boolean }) => Promise<void>
  revokeBrokerHook?: () => void
  platformPrompt?: string
  promptCwd?: string
  promptPolicyFingerprint?: string
  promptIntelligentUi?: IntelligentUiApplied
  cleanup: () => void
}

export interface RemoteContainerLaneOptions {
  readonly executionRoot?: string
  readonly standbyPool?: StandbyRemoteToolHostPool | false
  readonly hostFactory?: (
    root: string,
    lifecycleId: string,
    profile: Cc5HostProfile,
    env: NodeJS.ProcessEnv,
    onPermission?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) => LaneToolHost
  readonly toolContextFactory?: (input?: {
    readonly promptPolicy?: PromptPrivacyPolicy
    readonly promptOnly?: boolean
  }) => Promise<PlatformToolContext>
  readonly binding?: Readonly<RemotePoolBinding>
  readonly socketPath?: string
  readonly httpRelayTarget?: RemotePoolHttpTarget
  readonly call?: (
    path: string,
    body: Readonly<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>>
  readonly openStream?: RemotePoolStreamOpener
  readonly streamHeartbeatMs?: number
  readonly keyring?: AuthorityKeyring
  readonly renewLease?: typeof import('../masterTurnLease.js').renewTurnLease
  readonly leaseRenewAfterMs?: number
  readonly toolAuthorizeTimeoutMs?: number
  readonly platformPrompt?: string
  readonly brokerTransport?: ToolBrokerTransport
  readonly enableDefaultBroker?: boolean
  readonly execEnvLeaseId?: string
  readonly fencingTokenProvider?: () => { fencingToken: string; brainGen: number }
  readonly issueCapabilityToken?: ExternalCapabilityTokenSupplier
  readonly blobResolver?: (
    blobId: string,
  ) => Promise<{ readonly mimeType: string; readonly data: string }>
  readonly trustedMediaRoots?: readonly string[]
  readonly maxImageBytes?: number
  readonly observationOptions?: {
    readonly testFaultBypassObservation?: boolean
    readonly testFaultAllowDuplicateClaim?: boolean
    readonly allowTestBypassInTmp?: boolean
    readonly toolInputSchemas?: ReadonlyMap<string, Record<string, unknown>>
  }
}

export interface RemoteTurnHandlers {
  readonly onRenewalFailure?: (error: unknown) => void
  readonly onNativeSession: (nativeSessionId: string) => void
  readonly onAdmittedBaseline?: (countersBaseline: Readonly<Record<string, number>>) => void
  readonly onSubmitted: () => void
  readonly onSecurityEvent: (event: RemoteSecurityEvent) => void
  readonly onPresentationItem: (item: RemotePresentationItem) => void
  readonly onPermissionRequest?: (request: PermissionRequest) => Promise<Record<string, unknown>>
  readonly onControlReply?: (reply: RemoteControlReply) => void
  readonly onToolExecuting?: (info: {
    readonly callId: string
    readonly clientToolName: string
    readonly remoteAlias: string
    readonly arguments: Readonly<Record<string, unknown>>
    readonly queueMs?: number
  }) => void
  readonly onToolExecuted?: (info: {
    readonly callId: string
    readonly clientToolName: string
    readonly remoteAlias: string
    readonly result: Cc5ToolResult
    readonly queueMs?: number
    readonly execMs?: number
    readonly terminationReason?: ToolTerminationReason
    readonly cancelReason?: string
  }) => void
}

export type RemoteContainerTurnOutcome =
  | {
      readonly kind: 'settled'
      readonly receipt: RemoteReceiptV4
      readonly outcome: Cc5FinanceTerminalOutcome
      readonly nativeSessionId: string
    }
  | {
      readonly kind: 'abandoned'
      readonly nativeSessionId: string
    }

export interface ActiveLaneTurn {
  readonly consult?: import('../callerIdentity.js').RemoteConsultBinding
  readonly turnKey: string
  readonly authority: string
  readonly authorityTurnId: string
  readonly payload: ModelAuthorityPayload
  readonly lease: { leaseEnvelope: string }
  readonly readOnly: boolean
  readonly onPermission?: (request: PermissionRequest) => Promise<Record<string, unknown>>
  nativeSessionId?: string
  dispatched: boolean
  cancelRequested: boolean
  interruptSent: boolean
  stopLease?: () => void
  readonly abort: AbortController
}

export function normalizeRemoteServiceTier(
  tier: unknown,
): 'standard' | 'fast' | 'ultrafast' | undefined {
  return normalizeRemoteServiceTierFromContract(tier)
}

export function extractRemoteTurnPrompt(input: TurnParams['input']): string {
  if (typeof input === 'string') return input
  return input
    .filter((block) => !(block.optional === true && block.type !== 'text'))
    .map((block) => (typeof block.text === 'string' ? block.text : `[${block.type}]`))
    .join('\n')
}

function firstNonEmptyString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function asBlockSource(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined
}

function parseMediaContentBlock(block: Record<string, unknown>): RemoteDriverTurnContentBlock {
  const source = asBlockSource(block.source)
  const explicitMime = firstNonEmptyString(
    block.mimeType,
    block.media_type,
    source?.media_type,
    source?.mimeType,
  )
  const data = firstNonEmptyString(block.data, source?.data)
  const blobId = firstNonEmptyString(block.blobId)
  const path = firstNonEmptyString(block.path, source?.path)
  const rawMime = explicitMime ?? (path ? inferImageMimeFromPath(path) : 'image/png')
  remotePoolNeed(
    rawMime.length > 0 && (data !== undefined || blobId !== undefined || path !== undefined),
    block.type === 'image' ? 'REMOTE_CONTENT_BLOCK_INVALID' : 'REMOTE_IMAGE_BLOB_UNRESOLVED',
  )
  const normalizedBlock: RemoteDriverTurnContentBlock = {
    type: 'image',
    mimeType: rawMime,
    ...(data ? { data } : {}),
    ...(blobId ? { blobId } : {}),
    ...(path ? { path } : {}),
  }
  if (explicitMime === undefined && path !== undefined) {
    inferredMimeBlocks.add(normalizedBlock)
  }
  if (block.optional === true) {
    optionalImageBlocks.add(normalizedBlock)
  }
  return normalizedBlock
}

export function extractRemoteTurnContent(
  input: TurnParams['input'],
): RemoteDriverTurnContentBlock[] | undefined {
  if (!Array.isArray(input)) return undefined
  const hasMedia = input.some(
    (b) => b.type === 'image' || b.type === 'blob_ref' || b.type === 'image_ref',
  )
  if (!hasMedia) return undefined
  const blocks: RemoteDriverTurnContentBlock[] = []
  for (const block of input) {
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image' || block.type === 'blob_ref' || block.type === 'image_ref') {
      blocks.push(parseMediaContentBlock(block))
    }
  }
  return blocks.some((b) => b.type === 'image') ? blocks : undefined
}

export async function resolveRemoteTurnVisionContent(input: {
  readonly content?: readonly RemoteDriverTurnContentBlock[]
  readonly supportsVision?: boolean
  readonly driverId: string
  readonly authorityEngine: string
  readonly opts: EngineCreateOpts
  readonly laneOptions: RemoteContainerLaneOptions
  readonly resolvedPromptCwd?: string
}): Promise<RemoteDriverTurnContentBlock[] | undefined> {
  if (!input.content) return undefined
  const hasImageContent = input.content.some((b) => b.type === 'image')
  if (!hasImageContent) return [...input.content]

  const hasRequiredImageContent = input.content.some(
    (b) => b.type === 'image' && !optionalImageBlocks.has(b),
  )
  const visionTransportSupported =
    input.supportsVision === true &&
    isVisionTransportSupportedForDriver(input.driverId, input.authorityEngine)
  if (!visionTransportSupported) {
    remotePoolNeed(!hasRequiredImageContent, 'REMOTE_VISION_CONTENT_UNSUPPORTED')
    return undefined
  }
  const repoSnap = input.opts.sessionId
    ? input.opts.getRepoSnapshot?.(input.opts.sessionId)
    : null
  const trustedMediaRoots = resolveTrustedMediaRoots({
    trustedMediaRoots: input.laneOptions.trustedMediaRoots,
    agentBaseDir: input.opts.agentBaseDir,
    promptCwd: input.resolvedPromptCwd,
    repoWorkspaceDir: repoSnap?.workspaceDir ?? undefined,
  })
  const materialized = await materializeRemoteTurnContentBlocks(input.content, {
    trustedMediaRoots,
    maxImageBytes: input.laneOptions.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
    blobResolver: input.laneOptions.blobResolver,
    isInferredMimeBlock: (block) => inferredMimeBlocks.has(block),
    isOptionalBlock: (block) => optionalImageBlocks.has(block),
  })
  return materialized.some((b) => b.type === 'image') ? materialized : undefined
}

export { isDesktopExecEnvEnabled, resolveDesktopExecutionRoot }

/** Resolve from the trusted process, not the merged per-agent environment. */
export function desktopComputerPortForTurn(
  opts: EngineCreateOpts,
  laneOptions: RemoteContainerLaneOptions,
  readOnly: boolean | undefined,
  env: NodeJS.ProcessEnv,
  port?: DesktopComputerPort,
): DesktopComputerPort | undefined {
  if (env.OPENCLAUDE_DESKTOP_EXEC_ENV !== '1' || opts.agentId !== 'main' ||
      !/^agent:main:webchat:dm:[A-Za-z0-9_.-]+$/.test(opts.sessionKey) ||
      opts.permissionMode === 'plan' || opts.hermeticNoTools || opts.advisorExecutionLock || opts.skillEvalMode || opts.skillTrainRunId ||
      opts.workload || opts.delegationDepth || laneOptions.hostFactory || laneOptions.brokerTransport ||
      isEffectiveSwarmReadOnlyTurn(readOnly, opts.sessionKey)) return
  return desktopComputerPort(env, port)
}

export function resolveLaneStandbyPool(
  laneOptions: RemoteContainerLaneOptions,
  env: NodeJS.ProcessEnv,
): StandbyRemoteToolHostPool | undefined {
  if (laneOptions.hostFactory || laneOptions.standbyPool === false) return undefined
  if (isDesktopExecEnvEnabled(env)) return undefined
  if (laneOptions.standbyPool) return laneOptions.standbyPool
  const raw = env.OC_CC5_TOOLHOST_STANDBY?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return undefined
  return getSharedStandbyToolHostPool()
}

export async function buildLanePlatformContext(input: {
  readonly opts: EngineCreateOpts
  readonly laneOptions: RemoteContainerLaneOptions
  readonly authorityEngine: string
  readonly supportsVision: boolean | undefined
  readonly frozenPolicy: PromptPrivacyPolicy | undefined
  readonly promptOnly: boolean
}): Promise<PlatformToolContext> {
  if (input.laneOptions.toolContextFactory) {
    return await input.laneOptions.toolContextFactory({
      promptPolicy: input.frozenPolicy,
      promptOnly: input.promptOnly,
    })
  }
  const registered = resolveEngineRemoteContextBuilder(input.authorityEngine)
  if (registered) {
    return await registered({
      opts: input.opts,
      supportsVision: input.supportsVision,
      promptPolicy: input.frozenPolicy,
      promptOnly: input.promptOnly,
    })
  }
  const sub = new SubprocessRunner(input.opts)
  if (input.frozenPolicy !== undefined) {
    sub.setPromptPrivacy(input.frozenPolicy)
  }
  const fallback = await sub.prepareRemoteToolContext({
    supportsVision: input.supportsVision,
    promptOnly: input.promptOnly,
  })
  const platformPrompt = fallback.learning.extraPromptFile
    ? await readFile(fallback.learning.extraPromptFile, 'utf8')
    : ''
  if (input.promptOnly) {
    fallback.cleanup()
    return {
      profile: fallback.profile,
      env: fallback.env,
      platformPrompt,
      promptCwd: fallback.profile.cwd,
      promptPolicyFingerprint: sub.promptPolicyFingerprint,
      promptIntelligentUi: sub.promptIntelligentUi,
      cleanup: () => {
        // Prompt-only build already cleaned up temporary context resources above.
      },
    }
  }
  return {
    profile: fallback.profile,
    env: fallback.env,
    platformPrompt,
    promptCwd: fallback.profile.cwd,
    promptPolicyFingerprint: sub.promptPolicyFingerprint,
    promptIntelligentUi: sub.promptIntelligentUi,
    refreshMcpCaller: fallback.refreshMcpCaller,
    refreshBrokerHook: fallback.refreshBrokerHook,
    revokeBrokerHook: fallback.revokeBrokerHook,
    cleanup: fallback.cleanup,
  }
}

export async function spawnOrClaimLaneToolHost(input: {
  readonly computerPort?: DesktopComputerPort
  readonly executionRoot: string
  readonly driverId: string
  readonly laneOptions: RemoteContainerLaneOptions
  readonly standbyPool?: StandbyRemoteToolHostPool
  readonly profile: Cc5HostProfile
  readonly env: NodeJS.ProcessEnv
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly onPermission: (raw: Record<string, unknown>) => Promise<Record<string, unknown>>
}): Promise<{ root: string; host: LaneToolHost }> {
  if (input.laneOptions.hostFactory) {
    await privateDirAsync(input.executionRoot)
    const lifecycleId = randomUUID()
    const root = join(input.executionRoot, `remotev4-${input.driverId}-${lifecycleId}`)
    await privateDirAsync(root)
    await syncDirAsync(input.executionRoot)
    const host = input.laneOptions.hostFactory(
      root,
      lifecycleId,
      input.profile,
      input.env,
      input.onPermission,
    )
    return { root, host }
  }
  if (isDesktopExecEnvEnabled(input.baseEnv ?? desktopNativeProbeSettings()) || isDesktopExecEnvEnabled(input.env)) {
    const lifecycleId = randomUUID()
    const root = join(input.executionRoot, `remotev4-${input.driverId}-${lifecycleId}`)
    await mkdir(root, { recursive: true })
    const desktopEnv = desktopToolHostEnvironment(input.env, input.baseEnv)
    // Never redirect an isolated session's relative writes to the first
    // authorized folder just because the device also has a legacy default.
    const turnCwd = isDesktopTurnWorkspace(input.profile.cwd, desktopEnv) ? input.profile.cwd : undefined
    const host = new DesktopNodeToolHost(input.profile, input.onPermission, desktopEnv, {
      computerPort: input.computerPort,
      maxResultBytes: REMOTE_V4_TOOL_RESULT_MAX_BYTES,
      ...(turnCwd ? { cwd: turnCwd } : {}),
    })
    return { root, host }
  }
  if (input.standbyPool) {
    const claimed = await input.standbyPool.claim({
      executionRoot: input.executionRoot,
      driverId: input.driverId,
      profile: input.profile,
      env: input.env,
      onPermission: input.onPermission,
      options: {
        maxInputBytes: REMOTE_V4_TOOL_INPUT_MAX_BYTES,
        maxResultBytes: REMOTE_V4_TOOL_RESULT_MAX_BYTES,
      },
      baseEnvForReplenish: standbyToolHostInheritance(input.baseEnv),
    })
    return { root: claimed.root, host: claimed.host }
  }
  await privateDirAsync(input.executionRoot)
  const lifecycleId = randomUUID()
  const root = join(input.executionRoot, `remotev4-${input.driverId}-${lifecycleId}`)
  await privateDirAsync(root)
  await syncDirAsync(input.executionRoot)
  const host = new Cc5ToolHost(
    root,
    lifecycleId,
    input.profile,
    input.onPermission,
    input.env,
    {
      maxInputBytes: REMOTE_V4_TOOL_INPUT_MAX_BYTES,
      maxResultBytes: REMOTE_V4_TOOL_RESULT_MAX_BYTES,
    },
  )
  return { root, host }
}

export function resolveLaneBrokerBindings(input: {
  readonly operationId: string
  readonly sessionKey: string
  readonly laneRoot: string
  readonly laneOptions: RemoteContainerLaneOptions
  readonly existingSelfhostBinding?: SelfhostRemoteLaneBrokerBinding
  readonly existingDefaultBroker?: RemoteLaneToolBroker
  readonly onHostResetNeeded: (abortedHost: LaneToolHost) => void
  readonly getPermissionHandler: () =>
    | ((request: PermissionRequest) => Promise<Record<string, unknown>>)
    | undefined
}): {
  readonly selfhostBrokerBinding?: SelfhostRemoteLaneBrokerBinding
  readonly defaultBroker?: RemoteLaneToolBroker
} {
  const laneBrokerReq = {
    operationId: input.operationId,
    sessionKey: input.sessionKey,
    laneRoot: input.laneRoot,
    leaseId: input.laneOptions.execEnvLeaseId,
    onHostResetNeeded: input.onHostResetNeeded,
    getPermissionHandler: input.getPermissionHandler,
  }
  const selfhostBrokerBinding =
    input.existingSelfhostBinding ?? resolveSelfhostRemoteLaneBroker(laneBrokerReq) ?? undefined
  let defaultBroker = input.existingDefaultBroker
  if (!input.laneOptions.brokerTransport && !defaultBroker) {
    if (selfhostBrokerBinding?.broker) {
      defaultBroker = selfhostBrokerBinding.broker
    } else if (input.laneOptions.enableDefaultBroker === true) {
      defaultBroker = createDefaultLaneBroker(laneBrokerReq)
    }
  }
  return { selfhostBrokerBinding, defaultBroker }
}

export function extractCatalogSchemas(compiled: Cc5ToolCatalog): {
  readonly aliases: string[]
  readonly schemas: Array<[string, Record<string, unknown>]>
} {
  const aliases = Object.keys(compiled.clientNameByRemoteName).map((remoteName) =>
    remoteName.slice('mcp__ocbridge__'.length),
  )
  const parsedCompiled = JSON.parse(compiled.json) as {
    tools: Array<{ name: string; inputSchema?: Record<string, unknown> }>
  }
  const schemas: Array<[string, Record<string, unknown>]> = []
  for (const tool of parsedCompiled.tools) {
    if (
      tool.inputSchema &&
      typeof tool.inputSchema === 'object' &&
      !Array.isArray(tool.inputSchema)
    ) {
      schemas.push([tool.name, tool.inputSchema])
    }
  }
  return { aliases, schemas }
}

export function buildWireCatalogTools(
  catalog: Cc5ToolCatalog,
): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  const parsed = JSON.parse(catalog.json) as {
    tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>
  }
  return parsed.tools.map((t) => ({
    name: t.name,
    description: typeof t.description === 'string' ? t.description : t.name,
    inputSchema: t.inputSchema,
  }))
}

export async function handleLaneHostPermission(input: {
  readonly raw: Record<string, unknown>
  readonly turn: Pick<ActiveLaneTurn, 'abort' | 'cancelRequested' | 'onPermission'> | undefined
  readonly isStopping: () => boolean
}): Promise<Record<string, unknown>> {
  const { raw, turn } = input
  if (
    !turn ||
    turn.cancelRequested ||
    turn.abort.signal.aborted ||
    input.isStopping() ||
    !turn.onPermission
  ) {
    throw new Error('REMOTE_PERMISSION_PROMPT_UNSUPPORTED')
  }
  const toolName =
    typeof raw.tool_name === 'string' && raw.tool_name.length > 0
      ? raw.tool_name
      : 'AskUserQuestion'
  const toolUseId =
    typeof raw.tool_use_id === 'string' && raw.tool_use_id.length > 0
      ? raw.tool_use_id
      : undefined
  const toolInput =
    raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input)
      ? (raw.input as Record<string, unknown>)
      : {}
  const permissionSuggestions = Array.isArray(raw.permission_suggestions)
    ? raw.permission_suggestions
    : undefined
  const request: PermissionRequest = {
    requestId: `perm-${randomUUID()}`,
    toolName,
    ...(toolUseId ? { toolUseId } : {}),
    input: toolInput,
    ...(permissionSuggestions ? { permissionSuggestions } : {}),
  }

  const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
    if (turn.abort.signal.aborted || input.isStopping()) {
      reject(new Error('REMOTE_PERMISSION_ABORTED'))
      return
    }
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      turn.abort.signal.removeEventListener('abort', onAbort)
      reject(new Error('REMOTE_PERMISSION_ABORTED'))
    }
    turn.abort.signal.addEventListener('abort', onAbort, { once: true })
    turn.onPermission!(request).then(
      (res) => {
        if (settled) return
        settled = true
        turn.abort.signal.removeEventListener('abort', onAbort)
        resolve(res)
      },
      (err) => {
        if (settled) return
        settled = true
        turn.abort.signal.removeEventListener('abort', onAbort)
        reject(err instanceof Error ? err : new Error('REMOTE_PERMISSION_REJECTED'))
      },
    )
  })

  return toolUseId && reply.toolUseID === undefined ? { ...reply, toolUseID: toolUseId } : reply
}

export function propagateLaneToolCancel(input: {
  readonly callId: string
  readonly reason: string
  readonly externalTransport?: ToolBrokerTransport
  readonly defaultBroker?: RemoteLaneToolBroker
  readonly host?: LaneToolHost
}): void {
  if (input.externalTransport) {
    void input.externalTransport.cancel(input.callId, input.reason).catch((err) => {
      console.warn('[remoteToolHostLifecycle] externalTransport.cancel failed:', err)
    })
  }
  if (input.defaultBroker) {
    void input.defaultBroker.cancelCall(input.callId, input.reason).catch((err) => {
      console.warn('[remoteToolHostLifecycle] defaultBroker.cancelCall failed:', err)
    })
  }
  if (input.host && typeof input.host.cancel === 'function') {
    input.host.cancel(input.callId, input.reason)
  }
}

export function cancelLaneInflightTools(input: {
  readonly reason: string
  readonly activeBrokerCallIds: ReadonlySet<string>
  readonly externalTransport?: ToolBrokerTransport
  readonly defaultBroker?: RemoteLaneToolBroker
  readonly host?: LaneToolHost
}): void {
  for (const callId of [...input.activeBrokerCallIds]) {
    if (input.externalTransport) {
      void input.externalTransport.cancel(callId, input.reason).catch((err) => {
        console.warn('[remoteToolHostLifecycle] cancelLaneInflightTools externalTransport.cancel failed:', err)
      })
    }
    if (input.host && typeof input.host.cancel === 'function') {
      input.host.cancel(callId, input.reason)
    }
  }
  if (input.defaultBroker) {
    void input.defaultBroker.cancelActive(input.reason).catch((err) => {
      console.warn('[remoteToolHostLifecycle] defaultBroker.cancelActive failed:', err)
    })
  }
}

export interface InitializedLaneToolsResult {
  readonly context: PlatformToolContext
  readonly host: LaneToolHost
  readonly compiled: Cc5ToolCatalog
  readonly selfhostBrokerBinding?: SelfhostRemoteLaneBrokerBinding
  readonly defaultBroker?: RemoteLaneToolBroker
}

export async function initializeLaneToolHostAndCatalog(input: {
  readonly advisorParent?: boolean
  readonly computerPort?: DesktopComputerPort
  readonly opts: EngineCreateOpts
  readonly laneOptions: RemoteContainerLaneOptions
  readonly executionRoot: string
  readonly binding: Readonly<RemotePoolBinding>
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly supportsVision?: boolean
  readonly frozenPolicy?: PromptPrivacyPolicy
  readonly existingSelfhostBinding?: SelfhostRemoteLaneBrokerBinding
  readonly existingDefaultBroker?: RemoteLaneToolBroker
  readonly onHostAttached: (host: LaneToolHost | undefined) => void
  readonly onContextBuilt: (context: PlatformToolContext) => void
  readonly onContextCleanupAttached: (cleanup: (() => void) | undefined) => void
  readonly onHostResetNeeded: (abortedHost: LaneToolHost) => void
  readonly getPermissionHandler: () =>
    | ((request: PermissionRequest) => Promise<Record<string, unknown>>)
    | undefined
  readonly onPermission: (raw: Record<string, unknown>) => Promise<Record<string, unknown>>
}): Promise<InitializedLaneToolsResult> {
  const standbyPool = resolveLaneStandbyPool(input.laneOptions, laneStandbySelection(input.baseEnv))
  // Overlap standby prewarm with buildLanePlatformContext so we never wait serially.
  if (standbyPool) {
    void standbyPool
      .prewarm(input.executionRoot, standbyToolHostInheritance(input.baseEnv), {
        maxInputBytes: REMOTE_V4_TOOL_INPUT_MAX_BYTES,
        maxResultBytes: REMOTE_V4_TOOL_RESULT_MAX_BYTES,
      })
      .catch(() => {
        // best-effort: speculative standby prewarm failure falls back to cold spawn
      })
  }
  const context = await buildLanePlatformContext({
    opts: input.opts,
    laneOptions: input.laneOptions,
    authorityEngine: input.binding.authorityEngine,
    supportsVision: input.supportsVision,
    frozenPolicy: input.frozenPolicy,
    promptOnly: false,
  })
  input.onContextCleanupAttached(context.cleanup)
  input.onContextBuilt(context)
  let attachedHost: LaneToolHost | undefined
  try {
    const { root, host } = await spawnOrClaimLaneToolHost({
      computerPort: input.computerPort,
      executionRoot: input.executionRoot,
      driverId: input.binding.driverId,
      laneOptions: input.laneOptions,
      standbyPool,
      profile: input.advisorParent ? { ...context.profile, advisorParent: true } : context.profile,
      env: context.env,
      baseEnv: input.baseEnv,
      onPermission: input.onPermission,
    })
    attachedHost = host
    input.onHostAttached(host)
    const brokers = resolveLaneBrokerBindings({
      operationId: input.binding.operationId,
      sessionKey: input.opts.sessionKey,
      laneRoot: root,
      laneOptions: input.laneOptions,
      existingSelfhostBinding: input.existingSelfhostBinding,
      existingDefaultBroker: input.existingDefaultBroker,
      onHostResetNeeded: input.onHostResetNeeded,
      getPermissionHandler: input.getPermissionHandler,
    })
    const compiled = compileCc5ToolCatalog(await host.tools())
    if (input.advisorParent) {
      remotePoolNeed(
        Object.values(compiled.clientNameByRemoteName).includes('mcp__openclaude-memory__consult_advisor'),
        'REMOTE_CONSULT_TOOL_UNAVAILABLE',
      )
    }
    return {
      context,
      host,
      compiled,
      selfhostBrokerBinding: brokers.selfhostBrokerBinding,
      defaultBroker: brokers.defaultBroker,
    }
  } catch (err) {
    // Retain the exact host and context on unproved shutdown. The next lane
    // reset must join that close before it can attach a new tool tree.
    await attachedHost?.close()
    input.onHostAttached(undefined)
    context.cleanup()
    input.onContextCleanupAttached(undefined)
    throw err
  }
}
