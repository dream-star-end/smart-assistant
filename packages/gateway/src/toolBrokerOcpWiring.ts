/**
 * OCP-04/05 live hot-path wiring & composition helpers for `GatewayToolBrokerRuntime` (`rt-misc` rank 2).
 *
 * Cross-layer assembly boundary: combines `@openclaude/storage` (`createArtifactStore`),
 * `./artifactSpillAdapter.js` (`formatBoundedOutputWithArtifact`), and rank-0 `./execEnv/index.js`
 * primitives without introducing any reverse dependency into `rt-exec-env`.
 *
 * Invariants:
 * - Ephemeral HMAC key (`randomBytes(32)`) stays strictly in memory; zero `process.env`.
 * - Zero silent truncation: Gate 7 spills persist lossless content into `ArtifactStore`
 *   with a protocol-verified `BoundedTruncationReceipt` (`artifactRef`).
 */
import { randomBytes } from 'node:crypto'
import { lstat, readdir, unlink } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { createLimitRegistry, type LimitDeclaration } from '@openclaude/kernel'
import type { ExecutionPolicyMode, ToolCallEnvelope } from '@openclaude/protocol'
import { assertBoundedTruncationReceipt, type ArtifactDigest } from '@openclaude/protocol/ocp'
import { createArtifactStore, type ArtifactStore } from '@openclaude/storage'
import { formatBoundedOutputWithArtifact } from './artifactSpillAdapter.js'
import { assistantInvokeDenial } from './assistant/orchestratorGuard.js'
import { registerEfficiencyBrokerHookProvider, type EfficiencyBrokerHookBinding } from './efficiencyHookConfig.js'
import { registerAntigravityBrokerHookProvider, type AntigravityBrokerHookBinding } from './engine/antigravityBrokerHook.js'
import {
  CAPABILITY_TOKEN_PREFIX, DEFAULT_OCP_CAPABILITY_AUD, ExecEnvLeaseError,
  SCOPED_CAPABILITY_TOKEN_PREFIX, ToolBrokerPolicyError, createCapabilityTokenAuthority,
  createCowSandboxToolRunner, formatOcpCapabilityRef, type CapabilityTokenAuthority,
  type CowSandboxToolRunner, type CowSandboxToolRunnerOptions, type ExecEnvLeaseManager,
  type ExecEnvLeaseRecord, type ToolBrokerOcpArtifactSpillHook, type ToolBrokerOcpArtifactSpillResult,
  type ToolBrokerResultEnvelope, type ToolBrokerServer,
} from './execEnv/index.js'
import { createDefaultLaneBroker, registerSelfhostRemoteLaneBrokerProvider } from './remotePool/containerLaneBroker.js'
import { isSpilledBlobRefOutput } from './toolBrokerApprovals.js'
import type { ActiveTurnKeepaliveRegistry, TurnRuntimeEnvRegistry } from './toolBrokerLocalTools.js'
import {
  writePrivateFileAtomic0600, type SpillOwnershipStore,
  type TurnScopedBrokerTokenClaims, type TurnScopedTokenStore,
} from './toolBrokerSessionStore.js'

const OCP_WIRING_LIMIT_IDS = {
  mcpSpillPreviewBytes: 'tool_broker_ocp_wiring.mcp_spill_preview_bytes',
} as const

const ocpWiringLimits = createLimitRegistry({
  initial: Object.freeze([
    Object.freeze({
      id: OCP_WIRING_LIMIT_IDS.mcpSpillPreviewBytes,
      domain: 'gateway.tool_broker_ocp_wiring',
      tier: 'L2_budget',
      unit: 'bytes',
      rationale: 'Bound inline UTF-8 preview bytes returned alongside MCP spilled blob/artifact refs',
      onHit: 'truncate_with_ref',
      owner: 'gateway-runtime',
      tunable: true,
      value: 4096,
    } satisfies LimitDeclaration),
  ]),
})

export type GatewayCowSandboxRunnerConfig =
  | CowSandboxToolRunner
  | (Omit<CowSandboxToolRunnerOptions, 'tokenAuthority' | 'artifactStore' | 'formatOutput' | 'clock'> & {
      readonly enabled?: boolean
    })

export interface GatewayToolBrokerOcpWiringOptions {
  readonly walDir: string
  readonly artifactDir?: string
  readonly ocpCapabilityAud?: string
  readonly clock: () => number
  /** OCP-05: Optional CoW bwrap + CredentialProxy runner (or `{ enabled: false }` to omit). */
  readonly cowSandboxRunner?: GatewayCowSandboxRunnerConfig
}

export interface IssueOcpCapabilityTokenInput {
  readonly sessionKey: string; readonly toolName: string; readonly action?: string
  readonly lease: Pick<ExecEnvLeaseRecord, 'leaseId' | 'brainGen'>
  readonly ttlSec?: number; readonly capabilityVersion?: string; readonly aud?: string
}

export interface GatewayToolBrokerOcpWiring {
  readonly ocpCapabilityAuthority: CapabilityTokenAuthority
  readonly ocpCapabilityAud: string
  readonly artifactStore: ArtifactStore
  readonly artifactDir: string
  readonly ocpArtifactSpill: ToolBrokerOcpArtifactSpillHook
  readonly cowSandboxRunner?: CowSandboxToolRunner
  issueOcpCapabilityToken(input: IssueOcpCapabilityTokenInput): { readonly token: string; readonly leaseEpoch: string; readonly capabilityRef: string }
  revokeOcpCapabilityLease(leaseId: string, maxEpoch: number | string): void
  readArtifact(artifactRef: string): Promise<Buffer>
  readArtifactText(artifactRef: string): Promise<string>
}

export interface IssuedTurnTokenHandle {
  readonly token: string; readonly claims: TurnScopedBrokerTokenClaims; readonly lease: ExecEnvLeaseRecord
  readonly trackCredFile: (path: string) => void; readonly revoke: () => void
}

type TurnTokenIssueFn = (input: {
  readonly sessionKey: string; readonly mode?: ExecutionPolicyMode; readonly turnEpoch?: number
  readonly turnId?: string; readonly workspaceCwd?: string; readonly systemHelpContextFile?: string
  readonly gatewayPort?: number; readonly gatewayPortMode?: 'hint' | 'authoritative'
}) => IssuedTurnTokenHandle

function isUtf8TextMimeType(mimeType: string): boolean {
  const lower = mimeType.toLowerCase()
  return lower.includes('utf-8') || lower.startsWith('text/') || lower.includes('json')
}

export function isSupportedBrokerCapabilityToken(token: string): boolean {
  return token.startsWith(`${SCOPED_CAPABILITY_TOKEN_PREFIX}.`) || token.startsWith(`${CAPABILITY_TOKEN_PREFIX}.`)
}

function isPrebuiltCowSandboxRunner(value: GatewayCowSandboxRunnerConfig): value is CowSandboxToolRunner {
  return typeof (value as CowSandboxToolRunner).executeSandboxedToolCall === 'function'
}

export function createGatewayToolBrokerOcpWiring(
  opts: GatewayToolBrokerOcpWiringOptions,
): GatewayToolBrokerOcpWiring {
  const ocpCapabilityAud = opts.ocpCapabilityAud ?? DEFAULT_OCP_CAPABILITY_AUD
  const artifactDir = opts.artifactDir ?? join(opts.walDir, 'artifacts')
  const ocpCapabilityAuthority = createCapabilityTokenAuthority({
    secret: randomBytes(32),
    now: opts.clock,
  })
  const artifactStore = createArtifactStore({ rootDir: artifactDir })
  const cowSandboxRunner: CowSandboxToolRunner | undefined = (() => {
    const cfg = opts.cowSandboxRunner
    if (cfg && isPrebuiltCowSandboxRunner(cfg)) return cfg
    if (cfg && cfg.enabled === false) return undefined
    const { enabled: _enabled, ...runnerOpts } = cfg ?? {}
    return createCowSandboxToolRunner({
      ...runnerOpts,
      tokenAuthority: ocpCapabilityAuthority,
      expectedAud: runnerOpts.expectedAud ?? ocpCapabilityAud,
      artifactStore,
      clock: opts.clock,
      formatOutput: formatBoundedOutputWithArtifact,
    })
  })()

  const ocpArtifactSpill: ToolBrokerOcpArtifactSpillHook = async (
    input,
  ): Promise<ToolBrokerOcpArtifactSpillResult> => {
    const meta = {
      blobId: input.blobId,
      sha256: input.sha256,
      mimeType: input.mimeType,
      leaseId: input.call.leaseId,
      turnId: input.call.turnId,
      callId: input.call.callId,
      toolName: input.call.canonicalName,
    }
    if (isUtf8TextMimeType(input.mimeType)) {
      const fullText = Buffer.from(input.bytes).toString('utf8')
      const previewBudget = Math.min(
        input.maxInlineBytes,
        ocpWiringLimits.resolve(OCP_WIRING_LIMIT_IDS.mcpSpillPreviewBytes),
      )
      const bounded = await formatBoundedOutputWithArtifact({
        text: fullText, maxInlineBytes: previewBudget, store: artifactStore, meta,
      })
      assertBoundedTruncationReceipt(bounded.receipt)
      if (bounded.receipt.truncated) {
        return { artifactRef: bounded.receipt.artifactRef, preview: bounded.text, receipt: bounded.receipt }
      }
      const persisted = await artifactStore.put(fullText, meta)
      return { artifactRef: persisted.digest, preview: bounded.text, receipt: bounded.receipt }
    }
    const persisted = await artifactStore.put(input.bytes, meta)
    const receipt = {
      truncated: true as const,
      shown: 0,
      total: input.bytes.byteLength,
      artifactRef: persisted.digest as ArtifactDigest,
    }
    assertBoundedTruncationReceipt(receipt)
    return { artifactRef: persisted.digest, receipt }
  }

  return {
    ocpCapabilityAuthority,
    ocpCapabilityAud,
    artifactStore,
    artifactDir,
    ocpArtifactSpill,
    ...(cowSandboxRunner ? { cowSandboxRunner } : {}),
    issueOcpCapabilityToken(input) {
      const leaseEpoch = String(Math.max(1, Math.floor(input.lease.brainGen)))
      const scope = input.action ? `${input.toolName}:${input.action}` : input.toolName
      const capabilityRef = formatOcpCapabilityRef(scope, input.capabilityVersion)
      const minted = ocpCapabilityAuthority.mint({
        process_id: input.lease.leaseId,
        lease_epoch: leaseEpoch,
        capability_ref: capabilityRef,
        sub: input.sessionKey,
        aud: input.aud ?? ocpCapabilityAud,
        ...(input.ttlSec === undefined ? {} : { ttlSec: input.ttlSec }),
      })
      return { token: minted.token, leaseEpoch, capabilityRef }
    },
    revokeOcpCapabilityLease(leaseId, maxEpoch) {
      const epochStr = typeof maxEpoch === 'number' ? String(Math.max(1, Math.floor(maxEpoch))) : maxEpoch
      ocpCapabilityAuthority.revoke(leaseId, epochStr)
    },
    async readArtifact(artifactRef) { return await artifactStore.get(artifactRef) },
    async readArtifactText(artifactRef) { return (await artifactStore.get(artifactRef)).toString('utf8') },
  }
}

export async function executeRuntimeInvokeRequest(deps: {
  readonly leaseManager: ExecEnvLeaseManager
  readonly server: ToolBrokerServer
  readonly spillOwners: SpillOwnershipStore
  readonly input: {
    readonly capabilityToken?: string
    readonly leaseId?: string
    readonly fencingToken?: string
    readonly brainGen?: number
    readonly sessionKey?: string
    readonly call: ToolCallEnvelope
    readonly mainModel?: string
  }
}): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const { leaseManager, server, spillOwners, input } = deps
  const capToken = input.capabilityToken?.trim() ?? ''
  if (!isSupportedBrokerCapabilityToken(capToken)) {
    return {
      status: 401,
      body: { ok: false, errorCode: 'CAPABILITY_TOKEN_MALFORMED', errorMessage: 'Capability token (octk1.* or occap1.*) required' },
    }
  }
  try {
    const leaseId = input.leaseId ?? input.call.leaseId
    const denial = assistantInvokeDenial(leaseManager.getLease(leaseId)?.sessionKey ?? input.sessionKey ?? '', input.call.canonicalName)
    if (denial) return denial
    const result = await server.invoke({
      ...input.call,
      leaseId,
      fencingToken: input.fencingToken,
      brainGen: input.brainGen,
      sessionKey: input.sessionKey,
      capabilityToken: capToken,
      ...(input.mainModel ? { mainModel: input.mainModel } : {}),
    })
    const ownerSessionKey = input.sessionKey ?? leaseManager.getLease(leaseId)?.sessionKey ?? ''
    if (result.status === 'ok' && ownerSessionKey) {
      const blobId = result.spilledBlobId ?? (isSpilledBlobRefOutput(result.output) ? result.output.blobId : undefined)
      if (blobId) await spillOwners.recordOwnership(blobId, ownerSessionKey, leaseId)
    }
    return {
      status: result.status === 'ok' ? 200 : result.status === 'denied' ? 403 : 500,
      body: {
        ok: result.status === 'ok',
        result,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      },
    }
  } catch (err) {
    const code = err instanceof ToolBrokerPolicyError || err instanceof ExecEnvLeaseError ? err.code : 'TOOL_BROKER_INVOKE_ERROR'
    return { status: 403, body: { ok: false, errorCode: code, errorMessage: err instanceof Error ? err.message : String(err) } }
  }
}

export async function recordRuntimeMcpSpillPreview(deps: {
  readonly result: ToolBrokerResultEnvelope
  readonly sessionKey: string
  readonly leaseId: string
  readonly spillOwners: SpillOwnershipStore
  readonly server: ToolBrokerServer
}): Promise<string | undefined> {
  const { result, sessionKey, leaseId, spillOwners, server } = deps
  if (result.status !== 'ok' || !isSpilledBlobRefOutput(result.output)) return undefined
  await spillOwners.recordOwnership(result.output.blobId, sessionKey, leaseId)
  const previewBudget = ocpWiringLimits.resolve(OCP_WIRING_LIMIT_IDS.mcpSpillPreviewBytes)
  const sourceText = typeof result.output.preview === 'string'
    ? result.output.preview
    : (() => {
        try { return Buffer.from(server.readSpilledBlobVerified(result.output).bytes).toString('utf8') }
        catch { /* best-effort: omit the optional preview if the verified spill has expired */ return undefined }
      })()
  if (sourceText === undefined) return undefined
  const buf = Buffer.alloc(previewBudget)
  const written = buf.write(sourceText, 'utf8')
  return buf.toString('utf8', 0, written)
}

export function registerRuntimeAntigravityHookProvider(deps: {
  readonly turnTokens: TurnScopedTokenStore
  readonly turnRuntimeEnv: TurnRuntimeEnvRegistry
  readonly turnKeepalives: ActiveTurnKeepaliveRegistry
  readonly credDir: string
  readonly issueTurnHookToken: TurnTokenIssueFn
  readonly issueTurnMcpToken: TurnTokenIssueFn
  readonly renewActiveTurnToken: (tokenId: string) => number | null
}): () => void {
  return registerAntigravityBrokerHookProvider((req): AntigravityBrokerHookBinding => {
    const scope = deps.turnTokens.allocateTurnScope(req.sessionKey)
    const base = {
      sessionKey: req.sessionKey, mode: req.mode, turnEpoch: scope.turnEpoch, turnId: scope.turnId,
      workspaceCwd: req.workspaceCwd, systemHelpContextFile: req.systemHelpContextFile,
      gatewayPort: req.gatewayPort, gatewayPortMode: 'hint' as const,
    }
    const hook = deps.issueTurnHookToken(base)
    let mcp: IssuedTurnTokenHandle | null = null
    if (req.mode !== 'hermetic_no_tools') {
      try { mcp = deps.issueTurnMcpToken(base) } catch (err) { hook.revoke(); throw err }
    }
    const effectiveGatewayPort = deps.turnRuntimeEnv.getBoundGatewayPort(hook.claims.tokenId) ?? req.gatewayPort
    const renew = () =>
      deps.renewActiveTurnToken(hook.claims.tokenId) !== null &&
      (!mcp || deps.turnRuntimeEnv.verifyBoundRuntimeActive(mcp.claims.tokenId).ok)
    const stopKeepalive = deps.turnKeepalives.start(req.sessionKey, scope.turnId, renew)
    return {
      brokerUrl: `http://127.0.0.1:${effectiveGatewayPort}`, hookToken: hook.token,
      ...(mcp ? { mcpToken: mcp.token } : {}),
      leaseId: hook.lease.leaseId, turnId: scope.turnId, credDir: deps.credDir, mode: hook.claims.mode,
      trackCredFile: (p: string) => { hook.trackCredFile(p); mcp?.trackCredFile(p) },
      renew, revoke: () => { stopKeepalive(); hook.revoke(); mcp?.revoke() },
    }
  })
}

const STALE_TURN_CRED_FILE_RE = /^(?:hook|mcp)_[A-Za-z0-9_-]+\.tok$/
const DEFAULT_STALE_TURN_CRED_MAX_AGE_MS = 2 * 60 * 60_000

function ignoreStaleCredCleanupError(err: unknown): void {
  void err
}

export async function pruneStaleTurnCredFiles(
  credDir: string,
  opts?: { readonly maxAgeMs?: number; readonly nowMs?: number },
): Promise<number> {
  const maxAgeMs = Math.max(60_000, Math.floor(opts?.maxAgeMs ?? DEFAULT_STALE_TURN_CRED_MAX_AGE_MS))
  const nowMs = opts?.nowMs ?? Date.now()
  let entries: string[]
  try {
    entries = await readdir(credDir)
  } catch (err) {
    ignoreStaleCredCleanupError(err)
    return 0
  }
  let removed = 0
  for (const name of entries) {
    if (!STALE_TURN_CRED_FILE_RE.test(name)) continue
    const fullPath = join(credDir, name)
    try {
      const st = await lstat(fullPath)
      if (!st.isFile() || nowMs - st.mtimeMs <= maxAgeMs) continue
      await unlink(fullPath)
      removed += 1
    } catch (err) {
      ignoreStaleCredCleanupError(err)
    }
  }
  return removed
}

export function registerRuntimeEfficiencyHookProvider(deps: {
  readonly credDir: string
  readonly turnRuntimeEnv: TurnRuntimeEnvRegistry
  readonly turnKeepalives: ActiveTurnKeepaliveRegistry
  readonly issueTurnHookToken: TurnTokenIssueFn
  readonly renewActiveTurnToken: (tokenId: string) => number | null
}): () => void {
  const resolvedCredRoot = resolve(deps.credDir)
  void pruneStaleTurnCredFiles(resolvedCredRoot)
  return registerEfficiencyBrokerHookProvider(async (req): Promise<EfficiencyBrokerHookBinding> => {
    const mode: ExecutionPolicyMode = req.hermeticNoTools ? 'hermetic_no_tools' : req.readOnly ? 'read_only' : 'normal'
    const issued = deps.issueTurnHookToken({
      sessionKey: req.sessionKey, mode, workspaceCwd: req.workspaceCwd,
      gatewayPort: req.gatewayPort, gatewayPortMode: 'hint',
    })
    const effectiveGatewayPort = deps.turnRuntimeEnv.getBoundGatewayPort(issued.claims.tokenId) ?? req.gatewayPort
    let hookTokenFile = join(deps.credDir, `${issued.claims.tokenId}.tok`)
    if (req.tokenFilePath) {
      const candidate = resolve(req.tokenFilePath)
      const rel = relative(resolvedCredRoot, candidate)
      if (rel && !rel.startsWith('..') && !rel.includes('/')) hookTokenFile = candidate
    }
    try { await writePrivateFileAtomic0600(hookTokenFile, `${issued.token}\n`) }
    catch (err) { issued.revoke(); throw err }
    issued.trackCredFile(hookTokenFile)
    const stopKeepalive = deps.turnKeepalives.start(
      req.sessionKey, issued.claims.turnId, () => deps.renewActiveTurnToken(issued.claims.tokenId) !== null,
    )
    return { brokerUrl: `http://127.0.0.1:${effectiveGatewayPort}`, hookTokenFile, revoke: () => { stopKeepalive(); issued.revoke() } }
  })
}

export function registerRuntimeRemoteLaneBrokerProvider(deps: {
  readonly ensureSessionLease: (sessionKey: string, opts?: { readonly leaseId?: string }) => ExecEnvLeaseRecord
  readonly issueSingleUseCapabilityToken: (input: { readonly sessionKey: string; readonly callId: string; readonly toolName: string }) => { readonly token: string }
}): () => void {
  return registerSelfhostRemoteLaneBrokerProvider((req) => ({
    broker: createDefaultLaneBroker(req),
    fencingTokenProvider: () => {
      const lease = deps.ensureSessionLease(req.sessionKey, req.leaseId ? { leaseId: req.leaseId } : undefined)
      return { fencingToken: lease.fencingToken, brainGen: lease.brainGen }
    },
    issueCapabilityToken: ({ callId, toolName, sessionKey }) =>
      deps.issueSingleUseCapabilityToken({ sessionKey: sessionKey || req.sessionKey, callId, toolName }).token,
  }))
}
