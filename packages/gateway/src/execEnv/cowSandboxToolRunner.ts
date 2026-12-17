/**
 * OCP-04 + OCP-05 combined execution runner: verifies `occap1.*` capability tokens (with
 * `lease_epoch` fencing and tool/action scope), optionally boots a host-private `0700`
 * Unix-socket `CredentialProxy` so raw secrets stay in host memory, executes inside a CoW
 * `bwrap` sandbox, captures diffs to `ArtifactStore`, and bounds `stdout`/`stderr`.
 */
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLimitRegistry, type LimitDeclaration, type LimitHitHandler, type LimitRegistry } from '@openclaude/kernel'
import { LeaseEpochSchema, type CapabilityTokenClaim } from '@openclaude/protocol'
import { assertBoundedTruncationReceipt } from '@openclaude/protocol/ocp'
import type { ArtifactMeta, ArtifactStore } from '@openclaude/storage'
import { Value } from '@sinclair/typebox/value'
import type { CapabilityTokenAuthority, CapabilityTokenFailureCode } from './capabilityToken.js'
import { runInCowSandbox, type CowDiffManifest, type CowSandboxLimits } from './cowSandbox.js'
import { createCredentialProxy, type CredentialProxyOptions, type CredentialRegistration } from './credentialProxy.js'
import {
  DEFAULT_OCP_CAPABILITY_AUD, extractToolNameFromCapabilityRef, isOcpCapabilityToken,
  mapOcpCapabilityFailureCode, type ToolBrokerOcpBoundedOutput, type ToolBrokerOcpBoundedReceipt,
  type ToolBrokerOcpFormatOutputFn,
} from './toolBrokerOcpBridge.js'

const CREDENTIAL_TEMPLATE_RE = /\{\{oc_cred:([^}]+)\}\}/g
const FORBIDDEN_CRED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const COW_SANDBOX_RUNNER_LIMIT_IDS = {
  defaultMaxInlineBytes: 'cow_sandbox_runner.output.default_max_inline_bytes',
  maxCredentialsPerCall: 'cow_sandbox_runner.credentials.max_per_call',
} as const

export const COW_SANDBOX_RUNNER_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: COW_SANDBOX_RUNNER_LIMIT_IDS.defaultMaxInlineBytes,
    domain: 'gateway.cow_sandbox_runner', tier: 'L2_budget', unit: 'bytes',
    rationale: 'Bound inline stdout/stderr preview bytes while spilling lossless output to ArtifactStore',
    onHit: 'truncate_with_ref', owner: 'gateway-exec-env', tunable: true, value: 64 * 1024,
  }),
  Object.freeze({
    id: COW_SANDBOX_RUNNER_LIMIT_IDS.maxCredentialsPerCall,
    domain: 'gateway.cow_sandbox_runner', tier: 'L2_budget', unit: 'entries',
    rationale: 'Bound host-side credentials registered into a single sandbox execution proxy',
    onHit: 'fail_loud', owner: 'gateway-exec-env', tunable: true, value: 16,
  }),
])

export function createCowSandboxRunnerLimitRegistry(onLimitHit?: LimitHitHandler): LimitRegistry {
  return createLimitRegistry({ initial: COW_SANDBOX_RUNNER_LIMITS, ...(onLimitHit ? { onLimitHit } : {}) })
}

export interface SandboxCredentialRegistration extends CredentialRegistration {
  /** Logical placeholder key exposed to sandbox argv (defaults to headerName). */
  readonly name?: string
}

export type SandboxArgsInput =
  | readonly string[]
  | ((placeholders: Readonly<Record<string, string>>) => readonly string[])

export type CowSandboxAuthFailureCode = CapabilityTokenFailureCode | 'TOOL_SCOPE_MISMATCH' | 'ACTION_SCOPE_MISMATCH'

export interface CowSandboxExecutionOverrides {
  readonly expectedAud?: string; readonly artifactStore?: ArtifactStore; readonly maxInlineBytes?: number
  readonly socketParentDir?: string; readonly stagingParent?: string; readonly bwrapPath?: string
  readonly nodeBinary?: string; readonly sandboxLimits?: CowSandboxLimits
  readonly proxyLimits?: CredentialProxyOptions['limits']; readonly allowLoopbackForTest?: boolean
  readonly dnsLookup?: CredentialProxyOptions['dnsLookup']
}

export interface CowSandboxRunnerHooks {
  readonly tokenAuthority: CapabilityTokenAuthority; readonly limits?: LimitRegistry; readonly clock?: () => number
  readonly formatOutput?: ToolBrokerOcpFormatOutputFn
  readonly createProxy?: typeof createCredentialProxy; readonly runSandbox?: typeof runInCowSandbox
}

export interface CowSandboxToolRunnerOptions extends CowSandboxExecutionOverrides, CowSandboxRunnerHooks {}

export interface ExecuteSandboxedToolCallInput extends CowSandboxExecutionOverrides {
  readonly token: string; readonly leaseEpoch: string | number
  readonly expectedTool?: string; readonly expectedAction?: string; readonly expectedCapabilityRef?: string
  readonly expectedSub?: string; readonly expectedProcessId?: string; readonly nowSec?: number
  readonly workspaceDir: string; readonly command: string; readonly args?: SandboxArgsInput
  readonly credentials?: readonly SandboxCredentialRegistration[]; readonly artifactMeta?: ArtifactMeta
}

export interface StandaloneExecuteSandboxedToolCallInput extends ExecuteSandboxedToolCallInput, CowSandboxRunnerHooks {}

export type ExecuteSandboxedToolCallResult =
  | { readonly ok: false; readonly executed: false; readonly code: CowSandboxAuthFailureCode; readonly errorCode: string; readonly reason: string }
  | {
      readonly ok: true; readonly executed: true; readonly claim: CapabilityTokenClaim; readonly exitCode: number
      readonly stdout: string; readonly stderr: string
      readonly stdoutReceipt: ToolBrokerOcpBoundedReceipt; readonly stderrReceipt: ToolBrokerOcpBoundedReceipt
      readonly manifest: CowDiffManifest; readonly networkMode: 'none' | 'proxy-only'
      readonly credentialPlaceholders: Readonly<Record<string, string>>
    }

export interface CowSandboxToolRunner {
  executeSandboxedToolCall(input: ExecuteSandboxedToolCallInput): Promise<ExecuteSandboxedToolCallResult>
  readonly maxInlineBytes: number
  readonly limits: LimitRegistry
}

function assertValidByteBudget(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('maxInlineBytes must be a non-negative safe integer')
  return value
}

function ensureRunnerLimits(registry?: LimitRegistry): LimitRegistry {
  const target = registry ?? createCowSandboxRunnerLimitRegistry()
  for (const decl of COW_SANDBOX_RUNNER_LIMITS) if (!target.has(decl.id)) target.register(decl)
  return target
}

function normalizeLeaseEpoch(epoch: string | number): string | null {
  if (typeof epoch === 'number') return Number.isSafeInteger(epoch) && epoch >= 1 ? String(epoch) : null
  return typeof epoch === 'string' && Value.Check(LeaseEpochSchema, epoch) ? epoch : null
}

function authFail(code: CowSandboxAuthFailureCode, reason: string): ExecuteSandboxedToolCallResult {
  const errorCode = code === 'TOOL_SCOPE_MISMATCH' ? 'CAPABILITY_TOKEN_TOOL_MISMATCH'
    : code === 'ACTION_SCOPE_MISMATCH' ? 'CAPABILITY_TOKEN_ACTION_MISMATCH' : mapOcpCapabilityFailureCode(code)
  return { ok: false, executed: false, code, errorCode, reason }
}

function verifyToolAndActionScope(
  capabilityRef: string, expectedTool?: string, expectedAction?: string,
): ExecuteSandboxedToolCallResult | null {
  const scope = extractToolNameFromCapabilityRef(capabilityRef)
  if (expectedTool !== undefined && expectedAction !== undefined) {
    if (!expectedTool || !expectedAction) return authFail('TOOL_SCOPE_MISMATCH', 'Expected tool and action must be non-empty')
    if (scope === `${expectedTool}:${expectedAction}`) return null
    return scope === expectedTool || scope.startsWith(`${expectedTool}:`)
      ? authFail('ACTION_SCOPE_MISMATCH', `Capability token "${capabilityRef}" does not authorize action "${expectedAction}" on "${expectedTool}"`)
      : authFail('TOOL_SCOPE_MISMATCH', `Capability token "${capabilityRef}" does not authorize tool "${expectedTool}"`)
  }
  if (expectedTool !== undefined && (!expectedTool || scope !== expectedTool)) {
    return authFail('TOOL_SCOPE_MISMATCH', `Capability token "${capabilityRef}" does not authorize tool "${expectedTool}"`)
  }
  if (expectedAction !== undefined && (!expectedAction || (scope !== expectedAction && !scope.endsWith(`:${expectedAction}`)))) {
    return authFail('ACTION_SCOPE_MISMATCH', `Capability token "${capabilityRef}" does not authorize action "${expectedAction}"`)
  }
  return null
}

function prepareCredentialPlan(
  credentials: readonly SandboxCredentialRegistration[], leaseEpoch: string, limits: LimitRegistry,
): Array<{ readonly key: string; readonly registration: CredentialRegistration }> {
  if (limits.enforce(COW_SANDBOX_RUNNER_LIMIT_IDS.maxCredentialsPerCall, credentials.length).exceeded) {
    throw new RangeError('Sandbox credential registration count exceeds LimitRegistry cap')
  }
  const usedKeys = new Set<string>()
  return credentials.map((cred, index) => {
    if (cred.leaseEpoch !== undefined && normalizeLeaseEpoch(cred.leaseEpoch) !== leaseEpoch) {
      throw new Error('Credential lease_epoch does not match capability token lease_epoch')
    }
    let key: string
    if (cred.name !== undefined) {
      if (!cred.name || FORBIDDEN_CRED_KEYS.has(cred.name) || usedKeys.has(cred.name)) {
        throw new Error(`Invalid or duplicate credential name: "${cred.name}"`)
      }
      key = cred.name
    } else {
      if (!cred.headerName || FORBIDDEN_CRED_KEYS.has(cred.headerName)) throw new Error('Invalid credential headerName')
      key = usedKeys.has(cred.headerName) ? `${cred.headerName}#${index}` : cred.headerName
    }
    usedKeys.add(key)
    return { key, registration: { ...cred, leaseEpoch } }
  })
}

function resolveSandboxArgs(
  argsInput: SandboxArgsInput | undefined, placeholders: Readonly<Record<string, string>>,
  command: string, credentials: readonly SandboxCredentialRegistration[],
): string[] {
  const resolved = typeof argsInput === 'function'
    ? [...argsInput(placeholders)]
    : (argsInput ?? []).map((arg) =>
        arg.replace(CREDENTIAL_TEMPLATE_RE, (_m, key: string) => {
          if (!Object.prototype.hasOwnProperty.call(placeholders, key)) {
            throw new Error(`Unknown credential placeholder reference: "${key}"`)
          }
          return placeholders[key]!
        }),
      )
  for (const needle of credentials.flatMap((c) => [c.realSecret, encodeURIComponent(c.realSecret)])) {
    if (needle && (command.includes(needle) || resolved.some((arg) => arg.includes(needle)))) {
      throw new Error('Refusing to pass raw credential secret into sandbox argv')
    }
  }
  return resolved
}

async function defaultFormatBoundedOutput(options: {
  text: string; maxInlineBytes: number; store: ArtifactStore; meta?: ArtifactMeta
}): Promise<ToolBrokerOcpBoundedOutput> {
  const budget = assertValidByteBudget(options.maxInlineBytes)
  const total = Buffer.byteLength(options.text, 'utf8')
  if (total <= budget) {
    const receipt: ToolBrokerOcpBoundedReceipt = { truncated: false, shown: total, total }
    assertBoundedTruncationReceipt(receipt)
    return { text: options.text, receipt }
  }
  const { digest } = await options.store.put(options.text, options.meta)
  const buf = Buffer.alloc(budget)
  const shown = buf.write(options.text, 'utf8')
  const receipt: ToolBrokerOcpBoundedReceipt = { truncated: true, shown, total, artifactRef: digest }
  assertBoundedTruncationReceipt(receipt)
  return { text: buf.toString('utf8', 0, shown), receipt }
}

async function boundStreamOutput(
  text: string, stream: 'stdout' | 'stderr', inlineBudget: number, store: ArtifactStore | undefined,
  formatOutput: ToolBrokerOcpFormatOutputFn, baseMeta: ArtifactMeta, limits: LimitRegistry,
): Promise<ToolBrokerOcpBoundedOutput> {
  const total = Buffer.byteLength(text, 'utf8')
  if (total > inlineBudget) limits.enforce(COW_SANDBOX_RUNNER_LIMIT_IDS.defaultMaxInlineBytes, total)
  if (store) {
    const bounded = await formatOutput({ text, maxInlineBytes: inlineBudget, store, meta: { ...baseMeta, stream } })
    assertBoundedTruncationReceipt(bounded.receipt)
    return bounded
  }
  if (total > inlineBudget) throw new RangeError(`Sandbox ${stream} output (${total} bytes) exceeds inline budget without ArtifactStore`)
  const receipt: ToolBrokerOcpBoundedReceipt = { truncated: false, shown: total, total }
  assertBoundedTruncationReceipt(receipt)
  return { text, receipt }
}

export function createCowSandboxToolRunner(options: CowSandboxToolRunnerOptions): CowSandboxToolRunner {
  const limits = ensureRunnerLimits(options.limits)
  const defaultInlineBytes = assertValidByteBudget(
    options.maxInlineBytes ?? limits.resolve(COW_SANDBOX_RUNNER_LIMIT_IDS.defaultMaxInlineBytes),
  )
  const formatOutput = options.formatOutput ?? defaultFormatBoundedOutput
  const createProxy = options.createProxy ?? createCredentialProxy
  const runSandbox = options.runSandbox ?? runInCowSandbox
  const clockMs = options.clock ?? (() => Date.now())

  async function executeSandboxedToolCall(input: ExecuteSandboxedToolCallInput): Promise<ExecuteSandboxedToolCallResult> {
    if (!isOcpCapabilityToken(input.token)) return authFail('MALFORMED_TOKEN', 'Expected occap1.* capability token')
    const leaseEpoch = normalizeLeaseEpoch(input.leaseEpoch)
    if (!leaseEpoch) return authFail('EPOCH_FENCED', 'Invalid lease_epoch fence')

    const verified = options.tokenAuthority.verify(input.token, {
      expectedAud: input.expectedAud ?? options.expectedAud ?? DEFAULT_OCP_CAPABILITY_AUD,
      minLeaseEpoch: leaseEpoch,
      nowSec: input.nowSec ?? Math.floor(clockMs() / 1000),
      ...(input.expectedSub !== undefined ? { expectedSub: input.expectedSub } : {}),
      ...(input.expectedProcessId !== undefined ? { expectedProcessId: input.expectedProcessId } : {}),
      ...(input.expectedCapabilityRef !== undefined ? { expectedCapabilityRef: input.expectedCapabilityRef } : {}),
    })
    if (!verified.ok) return authFail(verified.code, verified.reason)
    if (verified.claim.lease_epoch !== leaseEpoch) {
      return authFail('EPOCH_FENCED', `Capability token lease_epoch "${verified.claim.lease_epoch}" does not match active lease_epoch "${leaseEpoch}"`)
    }
    const scopeFailure = verifyToolAndActionScope(verified.claim.capability_ref, input.expectedTool, input.expectedAction)
    if (scopeFailure) return scopeFailure

    const inlineBudget = assertValidByteBudget(input.maxInlineBytes ?? defaultInlineBytes)
    const credentials = input.credentials ?? []
    const credentialPlan = credentials.length > 0 ? prepareCredentialPlan(credentials, leaseEpoch, limits) : []
    const hasCreds = credentialPlan.length > 0
    const artifactStore = input.artifactStore ?? options.artifactStore

    let socketDir: string | undefined
    let proxy: Awaited<ReturnType<typeof createCredentialProxy>> | undefined
    const registeredHandleIds: string[] = []

    try {
      const placeholderMap: Record<string, string> = Object.create(null)
      let proxySocketPath: string | undefined
      if (hasCreds) {
        const parentDir = await realpath(input.socketParentDir ?? options.socketParentDir ?? tmpdir())
        socketDir = await mkdtemp(join(parentDir, 'ocp-cp-'))
        await chmod(socketDir, 0o700)
        proxySocketPath = join(socketDir, 'p.sock')
        const allowLoopback = input.allowLoopbackForTest ?? options.allowLoopbackForTest
        const dnsLookup = input.dnsLookup ?? options.dnsLookup
        const proxyLimits = input.proxyLimits ?? options.proxyLimits
        proxy = await createProxy({
          socketPath: proxySocketPath, leaseEpoch,
          ...(allowLoopback !== undefined ? { allowLoopbackForTest: allowLoopback } : {}),
          ...(dnsLookup ? { dnsLookup } : {}),
          ...(proxyLimits ? { limits: proxyLimits } : {}),
        })
        if (createProxy === createCredentialProxy) await chmod(proxySocketPath, 0o600)
        for (const item of credentialPlan) {
          const { handleId, placeholder } = proxy.registerCredential(item.registration)
          registeredHandleIds.push(handleId)
          placeholderMap[item.key] = placeholder
        }
      }

      const frozenPlaceholders: Readonly<Record<string, string>> = Object.freeze({ ...placeholderMap })
      const resolvedArgs = resolveSandboxArgs(input.args, frozenPlaceholders, input.command, credentials)
      const result = await runSandbox({
        workspaceDir: input.workspaceDir, command: input.command, args: resolvedArgs,
        networkMode: hasCreds ? 'proxy-only' : 'none',
        ...(proxySocketPath ? { proxySocketPath } : {}),
        ...(input.stagingParent ?? options.stagingParent ? { stagingParent: input.stagingParent ?? options.stagingParent } : {}),
        ...(input.bwrapPath ?? options.bwrapPath ? { bwrapPath: input.bwrapPath ?? options.bwrapPath } : {}),
        ...(input.nodeBinary ?? options.nodeBinary ? { nodeBinary: input.nodeBinary ?? options.nodeBinary } : {}),
        ...(input.sandboxLimits ?? options.sandboxLimits ? { limits: input.sandboxLimits ?? options.sandboxLimits } : {}),
        ...(artifactStore ? { artifactStore } : {}),
      })
      const baseMeta: ArtifactMeta = {
        processId: verified.claim.process_id, leaseEpoch: verified.claim.lease_epoch,
        capabilityRef: verified.claim.capability_ref, aud: verified.claim.aud, ...(input.artifactMeta ?? {}),
      }
      const stdoutBounded = await boundStreamOutput(result.stdout, 'stdout', inlineBudget, artifactStore, formatOutput, baseMeta, limits)
      const stderrBounded = await boundStreamOutput(result.stderr, 'stderr', inlineBudget, artifactStore, formatOutput, baseMeta, limits)
      return {
        ok: true, executed: true, claim: verified.claim, exitCode: result.exitCode,
        stdout: stdoutBounded.text, stderr: stderrBounded.text,
        stdoutReceipt: stdoutBounded.receipt, stderrReceipt: stderrBounded.receipt,
        manifest: result.manifest, networkMode: hasCreds ? 'proxy-only' : 'none',
        credentialPlaceholders: frozenPlaceholders,
      }
    } finally {
      if (proxy) {
        for (const handleId of registeredHandleIds) { try { proxy.revokeCredential(handleId) } catch { /* best-effort */ } }
        try { await proxy.close() } catch { /* best-effort */ }
      }
      if (socketDir) { try { await rm(socketDir, { recursive: true, force: true }) } catch { /* best-effort */ } }
    }
  }
  return { executeSandboxedToolCall, get maxInlineBytes() { return defaultInlineBytes }, limits }
}

export function executeSandboxedToolCall(input: StandaloneExecuteSandboxedToolCallInput): Promise<ExecuteSandboxedToolCallResult> {
  const { tokenAuthority, limits, clock, formatOutput, createProxy, runSandbox, ...callInput } = input
  return createCowSandboxToolRunner({
    tokenAuthority,
    ...(limits ? { limits } : {}), ...(clock ? { clock } : {}), ...(formatOutput ? { formatOutput } : {}),
    ...(createProxy ? { createProxy } : {}), ...(runSandbox ? { runSandbox } : {}),
  }).executeSandboxedToolCall(callInput)
}
