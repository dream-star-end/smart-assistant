// Literature HTTP read execution, TTL-bounded dispatch, auto-relogin, and state commit for PluginRuntimeFacade.

import { type PluginAccountLease, acquirePluginAccountLease } from './accountLease.js'
import {
  LITERATURE_SESSION_MAX_MS,
  PluginAccountError,
  type PluginAccountRow,
  assertRuntimePluginInstallEntitlement,
  bindManagedBrowserPluginAccount,
  commitPluginAccountState,
  decryptLiteratureHttpAccountCredentials,
  decryptLiteratureHttpAccountEnvelope,
  decryptLiteratureHttpAccountInstanceId,
  fencePluginAccountInvocation,
  getPluginAccount,
  markPluginAccountRelinkRequiredFenced,
} from './accounts.js'
import { coerceIntegerStringParams, validateRuntimePluginJson } from './contracts.js'
import { type JieyouAccountState, parseJieyouAccountState } from './literatureDb/accountState.js'
import { isLiteratureHttpIdentity } from './literatureDb/builtinContract.js'
import { LiteratureError } from './literatureDb/errors.js'
import type {
  LiteratureHttpExecuteOutput,
  LiteratureHttpReadExecutor,
} from './literatureDb/httpExecutor.js'
import type { LiteratureCallTrace } from './literatureDb/observability.js'
import { loadVerifiedRuntimePluginContract } from './review.js'
import {
  type ManagedBrowserVerifiedContract,
  PluginRuntimeFacadeError,
  type RuntimeFacadeDeps,
} from './runtimeTypes.js'

interface LiteratureReadInput {
  userId: number
  targetId: string
  actionId: string
  params: Record<string, unknown>
}

type LiteratureEnvelope = ReturnType<typeof decryptLiteratureHttpAccountEnvelope>
type ManagedAction = ManagedBrowserVerifiedContract['contract']['actions'][number]

async function markRelinkAndThrow(
  deps: RuntimeFacadeDeps,
  lease: PluginAccountLease,
  row: PluginAccountRow,
  verified: ManagedBrowserVerifiedContract,
): Promise<never> {
  await lease.assertHeld()
  await markPluginAccountRelinkRequiredFenced({ row, verified, runner: deps.pool })
  throw new PluginRuntimeFacadeError('RELINK_REQUIRED', 'Plugin account login has expired')
}

async function autoReloginLiteratureAccount(params: {
  deps: RuntimeFacadeDeps
  input: LiteratureReadInput
  lease: PluginAccountLease
  fencedRow: PluginAccountRow
  verified: ManagedBrowserVerifiedContract
  trace: LiteratureCallTrace
}): Promise<{ fencedRow: PluginAccountRow; envelope: LiteratureEnvelope }> {
  const { deps, input, lease, fencedRow, verified, trace } = params
  const accountInstanceId = decryptLiteratureHttpAccountInstanceId(
    fencedRow,
    verified.contract,
    deps.env,
  )
  const credentials = decryptLiteratureHttpAccountCredentials(
    fencedRow,
    verified.contract,
    deps.env,
  )
  if (!credentials || !deps.literatureRelogin) {
    return markRelinkAndThrow(deps, lease, fencedRow, verified)
  }
  let relogin: { storageState: JieyouAccountState; verifiedAt: number }
  try {
    relogin = await deps.literatureRelogin({
      userId: input.userId,
      accountId: input.targetId,
      credentials,
      signal: lease.signal,
    })
    trace.relogin = 'ok'
  } catch (err) {
    trace.relogin = 'failed'
    trace.phase('relogin')
    if (lease.signal.aborted) throw err
    return markRelinkAndThrow(deps, lease, fencedRow, verified)
  }
  await lease.assertHeld()
  await bindManagedBrowserPluginAccount({
    userId: input.userId,
    versionId: verified.versionId,
    storageState: relogin.storageState,
    existing: 'refresh-fenced',
    expectedExistingAccountInstanceId: accountInstanceId,
    literatureSession: {
      sessionVerifiedAt: relogin.verifiedAt,
      sessionExpiresAt: relogin.verifiedAt + LITERATURE_SESSION_MAX_MS,
    },
    env: deps.env,
    pool: deps.pool,
  })
  const refreshedRow = await getPluginAccount(input.targetId, input.userId, deps.pool)
  if (!refreshedRow) {
    throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin account disappeared')
  }
  const nextFencedRow = await fencePluginAccountInvocation({
    connectionId: input.targetId,
    userId: input.userId,
    expectedRevision: refreshedRow.revision,
    verified,
    runner: deps.pool,
  })
  trace.phase('relogin')
  const envelope = decryptLiteratureHttpAccountEnvelope(nextFencedRow, verified.contract, deps.env)
  return { fencedRow: nextFencedRow, envelope }
}

async function runLiteratureOnceWithTtl(params: {
  executor: LiteratureHttpReadExecutor
  action: ManagedAction
  coercedParams: Record<string, unknown>
  input: LiteratureReadInput
  lease: PluginAccountLease
  env: LiteratureEnvelope
  trace: LiteratureCallTrace
}): Promise<LiteratureHttpExecuteOutput> {
  const { executor, action, coercedParams, input, lease, env, trace } = params
  const remainingMs = env.sessionExpiresAt - Date.now()
  if (remainingMs <= 0) throw new LiteratureError('SESSION_EXPIRED')
  const combined = new AbortController()
  let ttlLatched = false
  const timer = setTimeout(
    () => {
      ttlLatched = true
      combined.abort(new LiteratureError('SESSION_EXPIRED'))
    },
    Math.min(remainingMs, action.timeoutSeconds * 1000),
  )
  const onLeaseAbort = () => combined.abort(lease.signal.reason)
  if (lease.signal.aborted) {
    clearTimeout(timer)
    throw lease.signal.reason
  }
  lease.signal.addEventListener('abort', onLeaseAbort, { once: true })
  try {
    const out = await executor.executeRead({
      actionId: action.id as 'search' | 'download',
      params: coercedParams,
      userId: input.userId,
      ownerUserId: String(input.userId),
      accountInstanceId: env.accountInstanceId,
      storageState: env.storageState,
      signal: combined.signal,
      trace,
    })
    if (ttlLatched) {
      out.stagedArtifact?.discard()
      throw new LiteratureError('SESSION_EXPIRED')
    }
    return out
  } catch (err) {
    if (ttlLatched) throw new LiteratureError('SESSION_EXPIRED')
    throw err
  } finally {
    clearTimeout(timer)
    lease.signal.removeEventListener('abort', onLeaseAbort)
  }
}

async function verifyAndCommitLiteratureResult(params: {
  deps: RuntimeFacadeDeps
  input: LiteratureReadInput
  lease: PluginAccountLease
  fencedRow: PluginAccountRow
  verified: ManagedBrowserVerifiedContract
  envelope: LiteratureEnvelope
  action: ManagedAction
  executed: LiteratureHttpExecuteOutput
}): Promise<void> {
  const { deps, input, lease, fencedRow, verified, envelope, action, executed } = params
  try {
    validateRuntimePluginJson(action.result, executed.data, 'result')
    const nextStorageState = parseJieyouAccountState(executed.storageState)
    const current = await loadVerifiedRuntimePluginContract(verified.versionId, deps.pool, {
      env: deps.env,
    })
    if (
      current.pluginType !== 'managed-browser' ||
      current.artifactHash !== verified.artifactHash ||
      current.execContractHash !== verified.execContractHash ||
      !isLiteratureHttpIdentity(current) ||
      !deps.supportsManagedRuntime(current)
    ) {
      throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin contract changed during invoke')
    }
    if ((await deps.pluginEnablement?.disabledSet(input.userId))?.has(current.slug)) {
      throw new PluginRuntimeFacadeError(
        'PLUGIN_DISABLED',
        `Plugin ${current.slug} is disabled by the user`,
      )
    }
    await assertRuntimePluginInstallEntitlement(input.userId, current, deps.pool, {
      requireCurrent: true,
    })
    if (Date.now() >= envelope.sessionExpiresAt) {
      await markRelinkAndThrow(deps, lease, fencedRow, current)
    }
    await lease.assertHeld()
    await commitPluginAccountState({
      row: fencedRow,
      verified: current,
      envelope: { ...envelope, storageState: nextStorageState },
      runner: deps.pool,
      env: deps.env,
    })
  } catch (postError) {
    executed.stagedArtifact?.discard()
    throw postError
  }
}

async function executeWithSingleRelogin(params: {
  deps: RuntimeFacadeDeps
  executor: LiteratureHttpReadExecutor
  action: ManagedAction
  coercedParams: Record<string, unknown>
  input: LiteratureReadInput
  lease: PluginAccountLease
  verified: ManagedBrowserVerifiedContract
  trace: LiteratureCallTrace
  initialFencedRow: PluginAccountRow
}): Promise<{
  fencedRow: PluginAccountRow
  envelope: LiteratureEnvelope
  executed: LiteratureHttpExecuteOutput
}> {
  const { deps, executor, action, coercedParams, input, lease, verified, trace } = params
  let fencedRow = params.initialFencedRow
  const doRelogin = async () => {
    const res = await autoReloginLiteratureAccount({
      deps,
      input,
      lease,
      fencedRow,
      verified,
      trace,
    })
    fencedRow = res.fencedRow
    return res.envelope
  }
  const runOnce = (env: LiteratureEnvelope) =>
    runLiteratureOnceWithTtl({ executor, action, coercedParams, input, lease, env, trace })

  let envelope: LiteratureEnvelope
  let reloginUsed = false
  try {
    envelope = decryptLiteratureHttpAccountEnvelope(fencedRow, verified.contract, deps.env)
  } catch (error) {
    if (error instanceof PluginAccountError && error.code === 'SESSION_EXPIRED') {
      reloginUsed = true
      envelope = await doRelogin()
    } else {
      throw error
    }
  }
  try {
    const executed = await runOnce(envelope)
    return { fencedRow, envelope, executed }
  } catch (error) {
    if (!(error instanceof LiteratureError && error.code === 'SESSION_EXPIRED')) {
      // LITERATURE_ARTIFACT_CAPACITY and the upstream codes pass through to the RPC layer
      // verbatim; capacity is no longer reported as an account-busy RATE_LIMITED.
      throw error
    }
    if (reloginUsed) {
      return markRelinkAndThrow(deps, lease, fencedRow, verified)
    }
    reloginUsed = true
    envelope = await doRelogin()
    try {
      const executed = await runOnce(envelope)
      return { fencedRow, envelope, executed }
    } catch (retryErr) {
      if (retryErr instanceof LiteratureError && retryErr.code === 'SESSION_EXPIRED') {
        return markRelinkAndThrow(deps, lease, fencedRow, verified)
      }
      throw retryErr
    }
  }
}

export async function runLiteratureHttpReadOp(
  deps: RuntimeFacadeDeps,
  input: LiteratureReadInput,
  initialRow: PluginAccountRow,
  initialVerified: ManagedBrowserVerifiedContract,
  trace: LiteratureCallTrace,
): Promise<unknown> {
  if ((await deps.pluginEnablement?.disabledSet(input.userId))?.has(initialVerified.slug)) {
    throw new PluginRuntimeFacadeError(
      'PLUGIN_DISABLED',
      `Plugin ${initialVerified.slug} is disabled by the user`,
    )
  }
  if (!deps.literatureHttp || !deps.supportsManagedRuntime(initialVerified)) {
    throw new PluginRuntimeFacadeError(
      'RUNTIME_UNAVAILABLE',
      'managed-browser Plugin runtime unavailable',
    )
  }
  const action = initialVerified.contract.actions.find((item) => item.id === input.actionId)
  if (!action) throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin action not found')
  if (action.effect !== 'read') {
    throw new PluginRuntimeFacadeError(
      'WRITE_REQUIRES_CONFIRMATION',
      'Plugin writes require an approved confirmation',
    )
  }
  const coercedParams = coerceIntegerStringParams(action.params, input.params) as Record<
    string,
    unknown
  >
  validateRuntimePluginJson(action.params, coercedParams, 'params')

  const lease = await acquirePluginAccountLease(deps.redis, input.targetId, {
    hardTimeoutMs: action.timeoutSeconds * 1000,
  })
  trace.phase('lease')
  try {
    const verified = await loadVerifiedRuntimePluginContract(
      Number(initialRow.connector_version_id),
      deps.pool,
      { env: deps.env },
    )
    if (
      verified.pluginType !== 'managed-browser' ||
      verified.artifactHash !== initialVerified.artifactHash ||
      verified.execContractHash !== initialVerified.execContractHash ||
      !isLiteratureHttpIdentity(verified) ||
      !deps.supportsManagedRuntime(verified)
    ) {
      throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin contract changed before invoke')
    }
    const initialFencedRow = await fencePluginAccountInvocation({
      connectionId: input.targetId,
      userId: input.userId,
      expectedRevision: initialRow.revision,
      verified,
      runner: deps.pool,
    })
    const { fencedRow, envelope, executed } = await executeWithSingleRelogin({
      deps,
      executor: deps.literatureHttp,
      action,
      coercedParams,
      input,
      lease,
      verified,
      trace,
      initialFencedRow,
    })
    await verifyAndCommitLiteratureResult({
      deps,
      input,
      lease,
      fencedRow,
      verified,
      envelope,
      action,
      executed,
    })
    trace.phase('commit')
    executed.stagedArtifact?.publish()
    return executed.data
  } finally {
    await lease.release()
  }
}
