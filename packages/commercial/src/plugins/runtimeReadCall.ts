// Sandboxed-local and managed-browser read action execution for PluginRuntimeFacade.

import { acquirePluginAccountLease } from './accountLease.js'
import {
  type PluginAccountRow,
  assertRuntimePluginInstallEntitlement,
  commitPluginAccountState,
  decryptPluginAccountEnvelope,
  fencePluginAccountInvocation,
  markPluginAccountRelinkRequiredFenced,
} from './accounts.js'
import type { ManagedBrowserRuntime } from './browserRuntime.js'
import { loadVerifiedRuntimePluginContract } from './review.js'
import {
  type ManagedBrowserVerifiedContract,
  PluginRuntimeFacadeError,
  type RuntimeFacadeDeps,
  isSafeDbId,
} from './runtimeTypes.js'

export interface RuntimeReadCallInput {
  userId: number
  targetId: string
  actionId: string
  params: Record<string, unknown>
}

export async function executeSandboxedLocalCallOp(
  deps: RuntimeFacadeDeps,
  input: RuntimeReadCallInput,
  versionIdStr: string,
): Promise<unknown> {
  if (!isSafeDbId(versionIdStr)) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin target id is malformed')
  }
  if (!deps.localRuntime) {
    throw new PluginRuntimeFacadeError('RUNTIME_UNAVAILABLE', 'local Plugin runtime unavailable')
  }
  const verified = await loadVerifiedRuntimePluginContract(Number(versionIdStr), deps.pool, {
    env: deps.env,
  })
  if (verified.pluginType !== 'sandboxed-local') {
    throw new PluginRuntimeFacadeError('TARGET_NOT_FOUND', 'Plugin target subtype mismatch')
  }
  await assertRuntimePluginInstallEntitlement(input.userId, verified, deps.pool, {
    requireCurrent: true,
  })
  const executed = await deps.localRuntime.runReadAction({
    verified,
    userId: input.userId,
    actionId: input.actionId,
    params: input.params,
  })
  const current = await loadVerifiedRuntimePluginContract(verified.versionId, deps.pool, {
    env: deps.env,
  })
  if (
    current.pluginType !== 'sandboxed-local' ||
    current.artifactHash !== verified.artifactHash ||
    current.execContractHash !== verified.execContractHash
  ) {
    throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin contract changed during invoke')
  }
  await assertRuntimePluginInstallEntitlement(input.userId, current, deps.pool, {
    requireCurrent: true,
  })
  return executed.result
}

async function verifyAndCommitManagedRead(params: {
  deps: RuntimeFacadeDeps
  userId: number
  lease: { assertHeld: () => Promise<void> }
  fencedRow: PluginAccountRow
  verified: ManagedBrowserVerifiedContract
  envelope: ReturnType<typeof decryptPluginAccountEnvelope>
  storageState: ReturnType<typeof decryptPluginAccountEnvelope>['storageState']
}): Promise<void> {
  const { deps, userId, lease, fencedRow, verified, envelope, storageState } = params
  // Browser/context/profile cleanup has completed at this point. Recheck kill switch and
  // exact install before the one final irreversible DB CAS.
  const current = await loadVerifiedRuntimePluginContract(verified.versionId, deps.pool, {
    env: deps.env,
  })
  if (
    current.pluginType !== 'managed-browser' ||
    current.artifactHash !== verified.artifactHash ||
    current.execContractHash !== verified.execContractHash ||
    !deps.browser.supportsContract(current.contract)
  ) {
    throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin contract changed during invoke')
  }
  await assertRuntimePluginInstallEntitlement(userId, current, deps.pool, {
    requireCurrent: true,
  })
  await lease.assertHeld()
  await commitPluginAccountState({
    row: fencedRow,
    verified: current,
    envelope: { ...envelope, storageState },
    runner: deps.pool,
    env: deps.env,
  })
}

export async function executeManagedBrowserReadCallOp(
  deps: RuntimeFacadeDeps,
  input: RuntimeReadCallInput,
  initialRow: PluginAccountRow,
  initialVerified: ManagedBrowserVerifiedContract,
): Promise<unknown> {
  if (!deps.supportsManagedRuntime(initialVerified)) {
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

  const lease = await acquirePluginAccountLease(deps.redis, input.targetId, {
    hardTimeoutMs: action.timeoutSeconds * 1000,
  })
  try {
    // Re-load every trust byte after acquiring the cross-process account lease.
    const verified = await loadVerifiedRuntimePluginContract(
      Number(initialRow.connector_version_id),
      deps.pool,
      { env: deps.env },
    )
    if (
      verified.pluginType !== 'managed-browser' ||
      verified.artifactHash !== initialVerified.artifactHash ||
      verified.execContractHash !== initialVerified.execContractHash ||
      !deps.browser.supportsContract(verified.contract)
    ) {
      throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin contract changed before invoke')
    }
    const fencedRow = await fencePluginAccountInvocation({
      connectionId: input.targetId,
      userId: input.userId,
      expectedRevision: initialRow.revision,
      verified,
      runner: deps.pool,
    })
    const envelope = decryptPluginAccountEnvelope(fencedRow, verified.contract, deps.env)
    let executed: Awaited<ReturnType<ManagedBrowserRuntime['runReadAction']>>
    try {
      executed = await deps.browser.runReadAction({
        contract: verified.contract,
        storageState: envelope.storageState,
        actionId: input.actionId,
        params: input.params,
        signal: lease.signal,
      })
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      if (code === 'LOGIN_EXPIRED_ACCOUNT') {
        await lease.assertHeld()
        await markPluginAccountRelinkRequiredFenced({
          row: fencedRow,
          verified,
          runner: deps.pool,
        })
        throw new PluginRuntimeFacadeError('RELINK_REQUIRED', 'Plugin account login has expired')
      }
      if (code === 'CAPACITY_EXCEEDED') {
        throw new PluginRuntimeFacadeError('RUNTIME_BUSY', 'Plugin worker capacity is full')
      }
      throw error
    }
    await verifyAndCommitManagedRead({
      deps,
      userId: input.userId,
      lease,
      fencedRow,
      verified,
      envelope,
      storageState: executed.storageState,
    })
    // The DB CAS above is the success commit point. No fallible gate follows it.
    return executed.result
  } finally {
    await lease.release()
  }
}
