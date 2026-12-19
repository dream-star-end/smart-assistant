import type { Pool } from 'pg'

import { canonicalDigestHex } from '../connectors/canonicalJson.js'
import {
  type LedgerRow,
  type LedgerStatus,
  armPluginWriteDispatch,
  beginExecute,
  classifyForExecute,
  finalizeExecute,
  getLedgerRow,
  proposeWrite as proposeLedgerWrite,
} from '../connectors/ledger.js'
import type { DnsResolver } from '../connectors/outboundPolicy.js'
import { buildWriteSummary } from '../connectors/service.js'
import { ConnectorSpecError } from '../connectors/spec/types.js'
import { getPool } from '../db/index.js'
import { type PluginLeaseRedis, acquirePluginAccountLease } from './accountLease.js'
import {
  PluginAccountError,
  type PluginAccountRow,
  assertRuntimePluginInstallEntitlement,
  commitPluginAccountState,
  decryptPluginAccountEnvelope,
  fencePluginAccountInvocation,
  getPluginAccount,
  markPluginAccountRelinkRequiredFenced,
} from './accounts.js'
import { ManagedBrowserRuntime } from './browserRuntime.js'
import { RuntimePluginContractError, validateRuntimePluginJson } from './contracts.js'
import type { PluginEnablement } from './enablement.js'
import { KNOWLEDGE_PLANET_PLUGIN_SLUG } from './knowledgePlanetContract.js'
import {
  type KnowledgePlanetMediaDeps,
  type KnowledgePlanetSealedMedia,
  stageKnowledgePlanetMedia,
} from './knowledgePlanetMedia.js'
import type { JieyouAccountState } from './literatureDb/accountState.js'
import { isLiteratureHttpIdentity } from './literatureDb/builtinContract.js'
import type { LiteratureCredentials } from './literatureDb/credentials.js'
import type { LiteratureHttpReadExecutor } from './literatureDb/httpExecutor.js'
import { type LiteratureCallEvent, LiteratureCallTrace } from './literatureDb/observability.js'
import type { VerifiedLocalPluginRuntime } from './localRuntime.js'
import { loadVerifiedRuntimePluginContract } from './review.js'
import {
  executeKnowledgePlanetAutomationCommentOp,
  revokeManagedAccountOp,
  setManagedAccountWriteAccessOp,
  setManagedAccountWritePreapprovalOp,
} from './runtimeAccountOps.js'
import {
  classifyLocalRuntimeTarget,
  classifyManagedRuntimeTarget,
  describeRuntimeAction,
  listRuntimeCatalog,
  listRuntimeTargets,
  loadManagedTargetAccount,
  loadRuntimeManagement,
  queryTargetProvider,
  resolveRuntimeActionEffect,
} from './runtimeCatalog.js'
import { runLiteratureHttpReadOp } from './runtimeLiterature.js'
import { executeManagedBrowserReadCallOp, executeSandboxedLocalCallOp } from './runtimeReadCall.js'
import {
  type KnowledgePlanetAutomationExecution,
  type ManagedBrowserVerifiedContract,
  PluginRuntimeFacadeError,
  type RuntimeFacadeDeps,
  type RuntimePluginCatalogEntry,
  type RuntimePluginManagementAccount,
  type RuntimePluginManagementEntry,
  type RuntimePluginTargetEntry,
  type RuntimePluginWriteControl,
  isSafeDbId,
  stablePluginErrorCode,
  writeControlFor,
} from './runtimeTypes.js'
import {
  prepareKnowledgePlanetWriteParams,
  prepareWeiboWriteParams,
  prepareZhihuWriteParams,
} from './runtimeWriteParams.js'
import { WEIBO_PLUGIN_SLUG } from './weiboContract.js'
import {
  type ManagedPluginWriteDailyCapPolicy,
  consumeManagedPluginWriteDailyCap,
} from './writeDailyCap.js'
import {
  managedPluginWriteDailyCap,
  managedPluginWritePolicy,
  managedPluginWritePreapprovalPolicy,
} from './writePolicy.js'
import { ZHIHU_PLUGIN_SLUG } from './zhihuContract.js'

export { PluginRuntimeFacadeError }
export type {
  KnowledgePlanetAutomationExecution,
  RuntimePluginCatalogEntry,
  RuntimePluginManagementAccount,
  RuntimePluginManagementEntry,
  RuntimePluginTargetEntry,
  RuntimePluginWriteControl,
}

export type RuntimePluginWriteExecution =
  | { kind: 'result'; result: unknown }
  | { kind: 'in_progress' }
  | {
      kind: 'replay'
      status: LedgerStatus
      errorCode: string | null
      resultDigest: string | null
    }

function ledgerReplay(row: LedgerRow): RuntimePluginWriteExecution {
  return {
    kind: 'replay',
    status: row.status,
    errorCode: row.error_code,
    resultDigest: row.result_digest,
  }
}

export class PluginRuntimeFacade {
  private readonly pool: Pool
  private readonly browser: ManagedBrowserRuntime
  private readonly deps: RuntimeFacadeDeps

  constructor(
    private readonly opts: {
      pool?: Pool
      redis?: PluginLeaseRedis | null
      browserRuntime?: ManagedBrowserRuntime
      localRuntime?: VerifiedLocalPluginRuntime
      profileRoot?: string
      resolver?: DnsResolver
      env?: NodeJS.ProcessEnv
      knowledgePlanetMedia?: KnowledgePlanetMediaDeps
      /**
       * 插件启用开关（OCV5-383，管理中心 → 插件）。生产装配传 `{ disabledSet: disabledPluginSet }`；省略 = 不检查（旧测试）。
       * 收口在 loadManagedTarget：call / proposeWrite / executeConfirmedWrite / 知识星球自动回复都经过它；
       * catalog（Agent 可调用目录）隐藏已停用插件。管理视图（management）不隐藏：用户要能看到并重新打开。
       */
      pluginEnablement?: PluginEnablement
      literatureHttp?: LiteratureHttpReadExecutor
      /** 每日写上限策略(OCV5-553)。省略 = writePolicy.managedPluginWriteDailyCap;测试注入。 */
      writeDailyCapPolicy?: (slug: string) => ManagedPluginWriteDailyCapPolicy | null
      now?: () => number
      literatureRelogin?: (input: {
        userId: number
        accountId: string
        credentials: LiteratureCredentials
        signal: AbortSignal
      }) => Promise<{ storageState: JieyouAccountState; verifiedAt: number }>
      /** One allow-listed event per literature call, success or error (OCV5-585). Must not throw. */
      literatureObserver?: (event: LiteratureCallEvent) => void
    } = {},
  ) {
    this.pool = opts.pool ?? getPool()
    this.browser =
      opts.browserRuntime ??
      new ManagedBrowserRuntime({
        profileRoot: opts.profileRoot ?? '/var/lib/openclaude-v5/plugin-browser-profiles',
        expectedOwnerUid: 0,
        ...(opts.resolver ? { resolver: opts.resolver } : {}),
      })
    this.deps = {
      pool: this.pool,
      browser: this.browser,
      redis: opts.redis,
      localRuntime: opts.localRuntime,
      env: opts.env,
      knowledgePlanetMedia: opts.knowledgePlanetMedia,
      pluginEnablement: opts.pluginEnablement,
      literatureHttp: opts.literatureHttp,
      writeDailyCapPolicy: opts.writeDailyCapPolicy,
      now: opts.now,
      literatureRelogin: opts.literatureRelogin,
      supportsManagedRuntime: (verified) => this.supportsManagedRuntime(verified),
      loadManagedTarget: (userId, targetId, targetOpts) =>
        this.loadManagedTarget(userId, targetId, targetOpts),
      call: (input) => this.call(input),
    }
  }

  private supportsManagedRuntime(verified: ManagedBrowserVerifiedContract): boolean {
    if (isLiteratureHttpIdentity(verified)) return Boolean(this.opts.literatureHttp)
    if (verified.contract.runtime.transport !== undefined) return false
    return this.browser.supportsContract(verified.contract)
  }

  private loadManagedTarget(
    userId: number,
    targetId: string,
    opts: { includeError?: boolean } = {},
  ): Promise<{ row: PluginAccountRow; verified: ManagedBrowserVerifiedContract }> {
    return loadManagedTargetAccount(this.deps, userId, targetId, opts)
  }

  /**
   * 托管账号目标 → provider slug。只给错误/回放信封挑文案用(OCV5-553);本地插件目标或查不到 = null,
   * 调用方回落到中性文案。
   */
  targetProvider(userId: number, targetId: string): Promise<string | null> {
    return queryTargetProvider(this.pool, userId, targetId)
  }

  classifyTarget(
    userId: number,
    targetId: string,
  ): Promise<'sandboxed-local' | 'managed-browser' | null> {
    const isIgnorable = (error: unknown) =>
      error instanceof ConnectorSpecError || error instanceof PluginAccountError
    const local = /^plugin:(\d{1,16})$/.exec(targetId)
    if (local) return classifyLocalRuntimeTarget(this.deps, userId, local[1]!, isIgnorable)
    return classifyManagedRuntimeTarget(this.deps, userId, targetId, isIgnorable)
  }

  catalog(userId: number, query?: string): Promise<RuntimePluginCatalogEntry[]> {
    return listRuntimeCatalog(this.deps, userId, query)
  }

  /**
   * Browser management view. Unlike the executable Agent catalog, this keeps
   * stale/revoked installs and accounts visible so users can update, revoke or
   * uninstall them instead of losing the only recovery controls.
   */
  management(userId: number): Promise<{
    catalog: RuntimePluginManagementEntry[]
    accounts: RuntimePluginManagementAccount[]
  }> {
    return loadRuntimeManagement(this.deps, userId)
  }

  list(userId: number): Promise<RuntimePluginTargetEntry[]> {
    return listRuntimeTargets(this.deps, userId)
  }

  /** Inspect the same verified target used by call, without sending an upstream request. */
  describe(input: { userId: number; targetId: string; actionId: string }): Promise<{
    kind: 'describe'
    provider: string
    action: string
    description: string
    readOnly: boolean
    params: Record<string, unknown>
    writeMode?: 'disabled' | 'confirm_each' | 'account_preapproval'
  }> {
    return describeRuntimeAction(this.deps, input)
  }

  actionEffect(input: {
    userId: number
    targetId: string
    actionId: string
  }): Promise<'read' | 'write'> {
    return resolveRuntimeActionEffect(this.deps, input)
  }

  setManagedAccountWriteAccess(input: {
    userId: number
    targetId: string
    enabled: boolean
    accepted?: true
    disclaimerVersion?: number
  }): Promise<RuntimePluginWriteControl> {
    return setManagedAccountWriteAccessOp(this.deps, input)
  }

  setManagedAccountWritePreapproval(input: {
    userId: number
    targetId: string
    enabled: boolean
    accepted?: true
    disclaimerVersion?: number
  }): Promise<RuntimePluginWriteControl> {
    return setManagedAccountWritePreapprovalOp(this.deps, input)
  }

  private prepareKnowledgePlanetWriteParams(input: {
    userId: number
    targetId: string
    actionId: string
    params: Record<string, unknown>
  }): Promise<Record<string, unknown>> {
    return prepareKnowledgePlanetWriteParams(this.deps, input)
  }

  private prepareWeiboWriteParams(input: {
    userId: number
    targetId: string
    actionId: string
    params: Record<string, unknown>
  }): Promise<Record<string, unknown>> {
    return prepareWeiboWriteParams(this.deps, input)
  }

  private prepareZhihuWriteParams(input: {
    userId: number
    targetId: string
    actionId: string
    params: Record<string, unknown>
  }): Promise<Record<string, unknown>> {
    return prepareZhihuWriteParams(this.deps, input)
  }

  async proposeWrite(input: {
    userId: number
    targetId: string
    actionId: string
    params: Record<string, unknown>
    /** When true, Action Policy forbids account_preapproval and forces ledger status='pending'. */
    forceInteractiveConfirmation?: boolean
  }): Promise<{
    confirmId: string
    provider: string
    summary: string
    expiresAt: Date
    approvalMode: 'interactive' | 'account_preapproval'
  }> {
    const initial = await this.loadManagedTarget(input.userId, input.targetId)
    const initialAction = initial.verified.contract.actions.find(
      (candidate) => candidate.id === input.actionId,
    )
    if (!initialAction || initialAction.effect !== 'write') {
      throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin write action not found')
    }
    const policy = managedPluginWritePolicy(initial.verified.slug)
    if (!policy) {
      throw new PluginRuntimeFacadeError('WRITE_DISABLED', 'Plugin write policy is unavailable')
    }
    try {
      validateRuntimePluginJson(initialAction.params, input.params, 'params')
    } catch (error) {
      if (error instanceof RuntimePluginContractError) {
        throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin write params are invalid')
      }
      throw error
    }

    const sealedParams =
      initial.verified.slug === KNOWLEDGE_PLANET_PLUGIN_SLUG
        ? await this.prepareKnowledgePlanetWriteParams(input)
        : initial.verified.slug === WEIBO_PLUGIN_SLUG
          ? await this.prepareWeiboWriteParams(input)
          : initial.verified.slug === ZHIHU_PLUGIN_SLUG
            ? await this.prepareZhihuWriteParams(input)
            : input.params

    const lease = await acquirePluginAccountLease(this.opts.redis, input.targetId, {
      hardTimeoutMs: 15_000,
    })
    try {
      const current = await this.loadManagedTarget(input.userId, input.targetId)
      const action = current.verified.contract.actions.find(
        (candidate) => candidate.id === input.actionId,
      )
      if (
        !action ||
        action.effect !== 'write' ||
        current.verified.artifactHash !== initial.verified.artifactHash ||
        current.verified.execContractHash !== initial.verified.execContractHash
      ) {
        throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin write action changed')
      }
      const control = writeControlFor(
        current.verified.slug,
        current.verified.contract.actions,
        current.row,
      )
      if (!control?.enabled) {
        throw new PluginRuntimeFacadeError('WRITE_DISABLED', 'Plugin writes are disabled')
      }
      const approvalMode =
        !input.forceInteractiveConfirmation && control.preapproval.enabled
          ? ('account_preapproval' as const)
          : ('interactive' as const)
      validateRuntimePluginJson(action.params, sealedParams, 'params')
      await lease.assertHeld()
      const proposed = await proposeLedgerWrite(
        {
          userId: input.userId,
          connectionId: current.row.id,
          connectionRevision: current.row.revision,
          provider: current.verified.slug,
          action: action.id,
          params: sealedParams,
          summary: buildWriteSummary(
            current.verified.slug,
            action.id,
            sealedParams,
            typeof current.row.meta?.account_hint === 'string' ? current.row.meta.account_hint : '',
          ),
          contractPins: {
            connectorVersionId: current.verified.versionId,
            specHashHex: current.verified.artifactHash,
            execContractHashHex: current.verified.execContractHash,
            authContractVersion: current.verified.contract.account.contractVersion,
          },
          dispatchFenceRequired: true,
          approval:
            approvalMode === 'account_preapproval'
              ? {
                  source: 'account_preapproval',
                  policyVersion: control.preapproval.disclaimerVersion!,
                }
              : { source: 'user_confirmation' },
        },
        this.pool,
      )
      return {
        confirmId: proposed.id,
        provider: current.verified.slug,
        summary: proposed.summary,
        expiresAt: proposed.expiresAt,
        approvalMode,
      }
    } finally {
      await lease.release()
    }
  }

  private async authoritativeWriteOutcome(
    userId: number,
    targetId: string,
    confirmId: string,
  ): Promise<RuntimePluginWriteExecution> {
    const row = await getLedgerRow(confirmId, userId, this.pool)
    if (!row || row.connection_id !== targetId) {
      throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin confirmation binding changed')
    }
    if (row.status === 'executing') return { kind: 'in_progress' }
    if (['succeeded', 'failed', 'unknown', 'expired', 'denied'].includes(row.status)) {
      return ledgerReplay(row)
    }
    throw new PluginRuntimeFacadeError('RUNTIME_UNAVAILABLE', 'Plugin ledger state is invalid')
  }

  private async commitConfirmedWrite(params: {
    userId: number
    targetId: string
    confirmId: string
    lease: { assertHeld: () => Promise<void> }
    fencedRow: PluginAccountRow
    verified: ManagedBrowserVerifiedContract
    envelope: ReturnType<typeof decryptPluginAccountEnvelope>
    executed: Awaited<ReturnType<ManagedBrowserRuntime['runAction']>>
  }): Promise<RuntimePluginWriteExecution> {
    const { userId, targetId, confirmId, lease, fencedRow, verified, envelope, executed } = params
    const currentVerified = await loadVerifiedRuntimePluginContract(verified.versionId, this.pool, {
      env: this.opts.env,
    })
    if (
      currentVerified.pluginType !== 'managed-browser' ||
      currentVerified.artifactHash !== verified.artifactHash ||
      currentVerified.execContractHash !== verified.execContractHash ||
      !this.browser.supportsContract(currentVerified.contract)
    ) {
      throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin contract changed during write')
    }
    await assertRuntimePluginInstallEntitlement(userId, currentVerified, this.pool, {
      requireCurrent: true,
    })
    await lease.assertHeld()
    await commitPluginAccountState({
      row: fencedRow,
      verified: currentVerified,
      envelope: { ...envelope, storageState: executed.storageState },
      runner: this.pool,
      env: this.opts.env,
    })
    const finalized = await finalizeExecute(
      { id: confirmId, status: 'succeeded', resultDigest: canonicalDigestHex(executed.result) },
      this.pool,
    )
    if (!finalized) return this.authoritativeWriteOutcome(userId, targetId, confirmId)
    return { kind: 'result', result: executed.result }
  }

  private async handleConfirmedWriteError(params: {
    userId: number
    targetId: string
    confirmId: string
    error: unknown
    armed: boolean
    armAttempted: boolean
    fencedRow: PluginAccountRow | null
    verified: ManagedBrowserVerifiedContract | null
  }): Promise<RuntimePluginWriteExecution> {
    const { userId, targetId, confirmId, error, armed, armAttempted, fencedRow, verified } = params
    const code = stablePluginErrorCode(error)
    const dispatchProvenNotStarted =
      (error as { dispatchProvenNotStarted?: unknown } | null)?.dispatchProvenNotStarted === true
    let dispatchMayHaveStarted = armed && !dispatchProvenNotStarted
    if (!dispatchProvenNotStarted && !dispatchMayHaveStarted && armAttempted) {
      // The COMMIT response itself can be lost. Never trust a local flag
      // across that ambiguity; reread the durable dispatch boundary.
      const authoritative = await getLedgerRow(confirmId, userId, this.pool)
      if (!authoritative || authoritative.connection_id !== targetId) {
        throw new PluginRuntimeFacadeError(
          'RUNTIME_UNAVAILABLE',
          'Plugin dispatch state is unavailable',
        )
      }
      dispatchMayHaveStarted = authoritative.dispatch_armed_at !== null
    }
    if (dispatchMayHaveStarted) {
      if (code === 'LOGIN_EXPIRED_ACCOUNT' && fencedRow && verified) {
        await markPluginAccountRelinkRequiredFenced({
          row: fencedRow,
          verified,
          runner: this.pool,
        }).catch(() => undefined)
      }
      await finalizeExecute({ id: confirmId, status: 'unknown', errorCode: code }, this.pool).catch(
        () => false,
      )
      return this.authoritativeWriteOutcome(userId, targetId, confirmId)
    }
    await finalizeExecute({ id: confirmId, status: 'failed', errorCode: code }, this.pool).catch(
      () => false,
    )
    return this.authoritativeWriteOutcome(userId, targetId, confirmId)
  }

  async executeConfirmedWrite(input: {
    userId: number
    targetId: string
    confirmId: string
  }): Promise<RuntimePluginWriteExecution> {
    if (!isSafeDbId(input.targetId)) {
      throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin account id is malformed')
    }
    const snapshot = await getLedgerRow(input.confirmId, input.userId, this.pool)
    if (!snapshot || snapshot.connection_id !== input.targetId) {
      throw new PluginRuntimeFacadeError(
        'BAD_REQUEST',
        'Plugin confirmation does not match account',
      )
    }
    const classification = classifyForExecute(snapshot)
    if (classification.kind === 'in_progress') return { kind: 'in_progress' }
    if (classification.kind === 'replay') return ledgerReplay(snapshot)

    const lease = await acquirePluginAccountLease(this.opts.redis, input.targetId, {
      hardTimeoutMs: 700_000,
    })
    let fencedRow: PluginAccountRow | null = null
    let verified: ManagedBrowserVerifiedContract | null = null
    let armed = false
    let armAttempted = false
    try {
      const started = await beginExecute(
        {
          id: input.confirmId,
          userId: input.userId,
          connectionId: input.targetId,
          expectedProvider: snapshot.provider,
        },
        this.pool,
      )
      if (started.kind === 'in_progress') return { kind: 'in_progress' }
      if (started.kind === 'replay') {
        return {
          kind: 'replay',
          status: started.status,
          errorCode: started.errorCode,
          resultDigest: started.resultDigest,
        }
      }
      const begun = started

      try {
        const current = await this.loadManagedTarget(input.userId, input.targetId)
        verified = current.verified
        const action = verified.contract.actions.find(
          (candidate) => candidate.id === begun.row.action,
        )
        if (!action || action.effect !== 'write') {
          throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin write action changed')
        }
        validateRuntimePluginJson(action.params, begun.params, 'params')
        const policy = managedPluginWritePolicy(verified.slug)
        const preapprovalPolicy = managedPluginWritePreapprovalPolicy(verified.slug)
        if (!policy) {
          throw new PluginRuntimeFacadeError('WRITE_DISABLED', 'Plugin write policy is unavailable')
        }
        await lease.assertHeld()
        fencedRow = await fencePluginAccountInvocation({
          connectionId: input.targetId,
          userId: input.userId,
          expectedRevision: begun.row.connection_revision,
          verified,
          runner: this.pool,
        })
        // 每日上限在派发围栏之前扣减:超限即 WRITE_DAILY_LIMIT,账本走下方 failed 分支(确定未派发)。
        await consumeManagedPluginWriteDailyCap({
          redis: this.opts.redis,
          policy: (this.opts.writeDailyCapPolicy ?? managedPluginWriteDailyCap)(verified.slug),
          slug: verified.slug,
          connectionId: input.targetId,
          actionId: begun.row.action,
          now: (this.opts.now ?? Date.now)(),
        })
        const envelope = decryptPluginAccountEnvelope(fencedRow, verified.contract, this.opts.env)
        const manifest = Array.isArray(begun.params.mediaManifest)
          ? (begun.params.mediaManifest as KnowledgePlanetSealedMedia[])
          : []
        let staged: Awaited<ReturnType<typeof stageKnowledgePlanetMedia>> | null = null
        if (
          [KNOWLEDGE_PLANET_PLUGIN_SLUG, WEIBO_PLUGIN_SLUG, ZHIHU_PLUGIN_SLUG].includes(
            verified.slug,
          ) &&
          manifest.length > 0
        ) {
          const mediaDeps = this.opts.knowledgePlanetMedia
          if (!mediaDeps) {
            throw new PluginRuntimeFacadeError('RUNTIME_UNAVAILABLE', 'Plugin media is unavailable')
          }
          staged = await stageKnowledgePlanetMedia({
            userId: input.userId,
            manifest,
            deps: mediaDeps,
          })
        }
        let executed: Awaited<ReturnType<ManagedBrowserRuntime['runAction']>>
        try {
          executed = await this.browser.runAction({
            contract: verified.contract,
            storageState: envelope.storageState,
            actionId: begun.row.action,
            params: begun.params,
            signal: lease.signal,
            ...(staged ? { inputDirectory: staged.directory } : {}),
            beforeDispatch: async () => {
              await lease.assertHeld()
              armAttempted = true
              await armPluginWriteDispatch(
                {
                  id: input.confirmId,
                  userId: input.userId,
                  connectionId: input.targetId,
                  currentDisclaimerVersion: policy.version,
                  ...(preapprovalPolicy
                    ? { currentPreapprovalDisclaimerVersion: preapprovalPolicy.version }
                    : {}),
                },
                this.pool,
              )
              armed = true
            },
          })
        } finally {
          await staged?.cleanup()
        }
        return await this.commitConfirmedWrite({
          userId: input.userId,
          targetId: input.targetId,
          confirmId: input.confirmId,
          lease,
          fencedRow,
          verified,
          envelope,
          executed,
        })
      } catch (error) {
        return await this.handleConfirmedWriteError({
          userId: input.userId,
          targetId: input.targetId,
          confirmId: input.confirmId,
          error,
          armed,
          armAttempted,
          fencedRow,
          verified,
        })
      }
    } finally {
      await lease.release()
    }
  }

  /**
   * Platform-only unattended path. This is deliberately not exposed by the Plugin RPC or HTTP
   * write-confirmation surface: it can perform exactly one text-only Knowledge Planet comment,
   * and only while both the signed current Plugin and the manual-write consent remain valid.
   * The caller owns the separate automation consent/run ledger and must durably arm it in
   * `beforeDispatch`; an ambiguous post-arm outcome is never retried.
   */
  executeKnowledgePlanetAutomationComment(input: {
    userId: number
    targetId: string
    topicId: string
    text: string
    sourceDigest: string
    beforeDispatch: () => Promise<void>
  }): Promise<KnowledgePlanetAutomationExecution> {
    return executeKnowledgePlanetAutomationCommentOp(this.deps, input)
  }

  revokeManagedAccount(userId: number, targetId: string): Promise<{ id: string }> {
    return revokeManagedAccountOp(this.deps, userId, targetId)
  }

  async call(input: {
    userId: number
    targetId: string
    actionId: string
    params: Record<string, unknown>
  }): Promise<unknown> {
    const local = /^plugin:(\d{1,16})$/.exec(input.targetId)
    if (local) return executeSandboxedLocalCallOp(this.deps, input, local[1]!)
    if (!isSafeDbId(input.targetId)) {
      throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin target id is malformed')
    }
    const initialRow = await getPluginAccount(input.targetId, input.userId, this.pool)
    if (!initialRow) {
      throw new PluginRuntimeFacadeError('TARGET_NOT_FOUND', 'Plugin account not found')
    }
    const initialVerified = await loadVerifiedRuntimePluginContract(
      Number(initialRow.connector_version_id),
      this.pool,
      { env: this.opts.env },
    )
    if (
      initialVerified.pluginType !== 'managed-browser' ||
      initialVerified.slug !== initialRow.provider
    ) {
      throw new PluginRuntimeFacadeError('TARGET_NOT_FOUND', 'Plugin account subtype mismatch')
    }
    if (isLiteratureHttpIdentity(initialVerified)) {
      return this.callLiteratureHttpRead(input, initialRow, initialVerified)
    }
    return executeManagedBrowserReadCallOp(this.deps, input, initialRow, initialVerified)
  }

  private async callLiteratureHttpRead(
    input: {
      userId: number
      targetId: string
      actionId: string
      params: Record<string, unknown>
    },
    initialRow: PluginAccountRow,
    initialVerified: ManagedBrowserVerifiedContract,
  ): Promise<unknown> {
    const trace = new LiteratureCallTrace(
      /^[a-z][a-z_]{0,31}$/.test(input.actionId) ? input.actionId : 'unknown',
    )
    let failure: { error: unknown } | undefined
    try {
      return await runLiteratureHttpReadOp(this.deps, input, initialRow, initialVerified, trace)
    } catch (error) {
      failure = { error }
      throw error
    } finally {
      try {
        this.opts.literatureObserver?.(
          trace.finish(
            failure ? { uid: input.userId, error: failure.error } : { uid: input.userId },
          ),
        )
      } catch {
        // Observability must never change the call result.
      }
    }
  }
}
