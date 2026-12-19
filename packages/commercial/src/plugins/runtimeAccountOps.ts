// Managed account write-access toggles, revocation, and Knowledge Planet automation comment execution.

import type { PoolClient } from 'pg'

import { tx } from '../db/queries.js'
import { acquirePluginAccountLease } from './accountLease.js'
import {
  type PluginAccountRow,
  assertRuntimePluginInstallEntitlement,
  commitPluginAccountState,
  decryptPluginAccountEnvelope,
  fencePluginAccountInvocation,
  getPluginAccount,
  markPluginAccountRelinkRequiredFenced,
  revokePluginAccountFenced,
} from './accounts.js'
import { validateRuntimePluginJson } from './contracts.js'
import { KNOWLEDGE_PLANET_PLUGIN_SLUG } from './knowledgePlanetContract.js'
import { loadVerifiedRuntimePluginContract } from './review.js'
import {
  type KnowledgePlanetAutomationExecution,
  type ManagedBrowserVerifiedContract,
  PluginRuntimeFacadeError,
  type RuntimeFacadeDeps,
  type RuntimePluginWriteControl,
  type WriteControlColumns,
  isSafeDbId,
  stablePluginErrorCode,
  writeControlFor,
} from './runtimeTypes.js'
import { managedPluginWritePolicy, managedPluginWritePreapprovalPolicy } from './writePolicy.js'

const LOCK_CONNECTION_SQL = `SELECT id::text AS id, user_id::int AS user_id, provider, display_name,
        account_key, aad_seed::text AS aad_seed, secret_enc, secret_nonce,
        revision, secret_generation::text AS secret_generation,
        connector_version_id::text AS connector_version_id, spec_hash,
        exec_contract_hash, auth_contract_version,
        plugin_write_enabled, plugin_write_disclaimer_version,
        plugin_write_disclaimer_accepted_at,
        plugin_write_preapproval_enabled,
        plugin_write_preapproval_disclaimer_version,
        plugin_write_preapproval_accepted_at,
        status, meta, revoked_at
   FROM connections
  WHERE id = $1::bigint AND user_id = $2
  FOR UPDATE`

async function lockAndVerifyConnectionForToggle(
  client: PoolClient,
  userId: number,
  targetId: string,
  current: { row: PluginAccountRow; verified: ManagedBrowserVerifiedContract },
): Promise<PluginAccountRow> {
  const locked = await client.query<PluginAccountRow>(LOCK_CONNECTION_SQL, [targetId, userId])
  const row = locked.rows[0]
  if (
    !row ||
    row.status !== 'active' ||
    row.revoked_at !== null ||
    row.provider !== current.verified.slug ||
    row.revision !== current.row.revision ||
    row.connector_version_id !== String(current.verified.versionId) ||
    row.spec_hash.toString('hex') !== current.verified.artifactHash ||
    row.exec_contract_hash.toString('hex') !== current.verified.execContractHash ||
    row.auth_contract_version !== current.verified.contract.account.contractVersion
  ) {
    throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin account changed')
  }
  await assertRuntimePluginInstallEntitlement(userId, current.verified, client, {
    requireCurrent: true,
  })
  return row
}

async function pauseAutomationOnWriteDisable(
  client: PoolClient,
  targetId: string,
  userId: number,
): Promise<void> {
  await client.query(
    `UPDATE plugin_automation_controls
        SET enabled = FALSE, paused_reason = 'MANUAL_WRITE_DISABLED',
            revision = revision + 1, updated_at = now()
      WHERE connection_id = $1::bigint AND user_id = $2`,
    [targetId, userId],
  )
  await client.query(
    `UPDATE plugin_automation_rules
        SET enabled = FALSE, paused_reason = 'MANUAL_WRITE_DISABLED',
            lease_token = NULL, lease_until = NULL,
            revision = revision + 1, updated_at = now()
      WHERE connection_id = $1::bigint AND user_id = $2 AND deleted_at IS NULL`,
    [targetId, userId],
  )
  await client.query(
    `UPDATE plugin_automation_runs
        SET status = 'skipped', reason_code = 'MANUAL_WRITE_DISABLED',
            reply_enc = NULL, reply_nonce = NULL, reply_hash = NULL,
            dispatch_claim_token = NULL, dispatch_claim_until = NULL,
            finished_at = now()
      WHERE connection_id = $1::bigint AND user_id = $2
        AND status IN ('reserved','generating','ready')`,
    [targetId, userId],
  )
}

export async function setManagedAccountWriteAccessOp(
  deps: RuntimeFacadeDeps,
  input: {
    userId: number
    targetId: string
    enabled: boolean
    accepted?: true
    disclaimerVersion?: number
  },
): Promise<RuntimePluginWriteControl> {
  const initial = await deps.loadManagedTarget(input.userId, input.targetId)
  const policy = managedPluginWritePolicy(initial.verified.slug)
  if (!policy || !initial.verified.contract.actions.some((action) => action.effect === 'write')) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin does not expose managed writes')
  }
  if (input.enabled && (input.accepted !== true || input.disclaimerVersion !== policy.version)) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'current write disclaimer is required')
  }

  const lease = await acquirePluginAccountLease(deps.redis, input.targetId, {
    hardTimeoutMs: 15_000,
  })
  try {
    const current = await deps.loadManagedTarget(input.userId, input.targetId)
    if (
      current.verified.artifactHash !== initial.verified.artifactHash ||
      current.verified.execContractHash !== initial.verified.execContractHash
    ) {
      throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin changed before write toggle')
    }
    await lease.assertHeld()
    const updated = await tx<WriteControlColumns>(async (client) => {
      const row = await lockAndVerifyConnectionForToggle(
        client,
        input.userId,
        input.targetId,
        current,
      )
      const result = await client.query<WriteControlColumns>(
        `UPDATE connections
            SET plugin_write_enabled = $3,
                plugin_write_preapproval_enabled = CASE WHEN $3 THEN plugin_write_preapproval_enabled ELSE FALSE END,
                plugin_write_disclaimer_version = CASE WHEN $3 THEN $4 ELSE plugin_write_disclaimer_version END,
                plugin_write_disclaimer_accepted_at = CASE WHEN $3 THEN now() ELSE plugin_write_disclaimer_accepted_at END,
                revision = revision + 1, updated_at = now()
          WHERE id = $1::bigint AND user_id = $2 AND revision = $5
            AND status = 'active' AND revoked_at IS NULL
          RETURNING plugin_write_enabled, plugin_write_disclaimer_version,
                    plugin_write_disclaimer_accepted_at,
                    plugin_write_preapproval_enabled,
                    plugin_write_preapproval_disclaimer_version,
                    plugin_write_preapproval_accepted_at`,
        [input.targetId, input.userId, input.enabled, policy.version, row.revision],
      )
      if ((result.rowCount ?? 0) !== 1) {
        throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin write toggle CAS failed')
      }
      if (!input.enabled) await pauseAutomationOnWriteDisable(client, input.targetId, input.userId)
      return result.rows[0]!
    }, deps.pool)
    const control = writeControlFor(
      current.verified.slug,
      current.verified.contract.actions,
      updated,
    )
    if (!control) throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin write policy missing')
    return control
  } finally {
    await lease.release()
  }
}

export async function setManagedAccountWritePreapprovalOp(
  deps: RuntimeFacadeDeps,
  input: {
    userId: number
    targetId: string
    enabled: boolean
    accepted?: true
    disclaimerVersion?: number
  },
): Promise<RuntimePluginWriteControl> {
  const initial = await deps.loadManagedTarget(input.userId, input.targetId)
  const policy = managedPluginWritePreapprovalPolicy(initial.verified.slug)
  if (!policy || !initial.verified.contract.actions.some((action) => action.effect === 'write')) {
    throw new PluginRuntimeFacadeError(
      'BAD_REQUEST',
      'Plugin does not support account write preapproval',
    )
  }
  if (input.enabled && (input.accepted !== true || input.disclaimerVersion !== policy.version)) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'current preapproval disclaimer is required')
  }

  const lease = await acquirePluginAccountLease(deps.redis, input.targetId, {
    hardTimeoutMs: 15_000,
  })
  try {
    const current = await deps.loadManagedTarget(input.userId, input.targetId)
    if (
      current.verified.artifactHash !== initial.verified.artifactHash ||
      current.verified.execContractHash !== initial.verified.execContractHash
    ) {
      throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin changed before preapproval toggle')
    }
    await lease.assertHeld()
    const updated = await tx<WriteControlColumns>(async (client) => {
      const row = await lockAndVerifyConnectionForToggle(
        client,
        input.userId,
        input.targetId,
        current,
      )
      if (
        input.enabled &&
        writeControlFor(current.verified.slug, current.verified.contract.actions, row)?.enabled !==
          true
      ) {
        throw new PluginRuntimeFacadeError(
          'WRITE_DISABLED',
          'Plugin writes must be enabled before preapproval',
        )
      }
      const result = await client.query<WriteControlColumns>(
        `UPDATE connections
            SET plugin_write_preapproval_enabled = $3,
                plugin_write_preapproval_disclaimer_version = CASE WHEN $3 THEN $4 ELSE plugin_write_preapproval_disclaimer_version END,
                plugin_write_preapproval_accepted_at = CASE WHEN $3 THEN now() ELSE plugin_write_preapproval_accepted_at END,
                revision = revision + 1, updated_at = now()
          WHERE id = $1::bigint AND user_id = $2 AND revision = $5
            AND status = 'active' AND revoked_at IS NULL
          RETURNING plugin_write_enabled, plugin_write_disclaimer_version,
                    plugin_write_disclaimer_accepted_at,
                    plugin_write_preapproval_enabled,
                    plugin_write_preapproval_disclaimer_version,
                    plugin_write_preapproval_accepted_at`,
        [input.targetId, input.userId, input.enabled, policy.version, row.revision],
      )
      if ((result.rowCount ?? 0) !== 1) {
        throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin preapproval toggle CAS failed')
      }
      return result.rows[0]!
    }, deps.pool)
    const control = writeControlFor(
      current.verified.slug,
      current.verified.contract.actions,
      updated,
    )
    if (!control) throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin write policy missing')
    return control
  } finally {
    await lease.release()
  }
}

export async function revokeManagedAccountOp(
  deps: RuntimeFacadeDeps,
  userId: number,
  targetId: string,
): Promise<{ id: string }> {
  if (!isSafeDbId(targetId)) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin account id is malformed')
  }
  if (!(await getPluginAccount(targetId, userId, deps.pool, { includeError: true }))) {
    throw new PluginRuntimeFacadeError('TARGET_NOT_FOUND', 'Plugin account not found')
  }
  const lease = await acquirePluginAccountLease(deps.redis, targetId, {
    hardTimeoutMs: 15_000,
  })
  try {
    const row = await getPluginAccount(targetId, userId, deps.pool, { includeError: true })
    if (!row) throw new PluginRuntimeFacadeError('TARGET_NOT_FOUND', 'Plugin account not found')
    await lease.assertHeld()
    await revokePluginAccountFenced({ row, runner: deps.pool })
    return { id: targetId }
  } finally {
    await lease.release()
  }
}

async function handleKpAutomationError(
  deps: RuntimeFacadeDeps,
  error: unknown,
  fencedRow: PluginAccountRow | null,
  verified: ManagedBrowserVerifiedContract | null,
  armed: boolean,
  armAttempted: boolean,
): Promise<KnowledgePlanetAutomationExecution> {
  const code = stablePluginErrorCode(error)
  if (code === 'AUTOMATION_DISPATCH_BUSY') {
    return { kind: 'deferred', errorCode: 'AUTOMATION_DISPATCH_BUSY' }
  }
  if ((error as { dispatchProvenNotStarted?: unknown } | null)?.dispatchProvenNotStarted === true) {
    return { kind: 'not_dispatched', errorCode: code }
  }
  if (code === 'LOGIN_EXPIRED_ACCOUNT' && fencedRow && verified) {
    await markPluginAccountRelinkRequiredFenced({
      row: fencedRow,
      verified,
      runner: deps.pool,
    }).catch(() => undefined)
  }
  // Once the automation arm transaction may have committed, a lost callback/stream/result
  // is conservatively unknown. The scheduler disables automation globally for this account.
  if (armed || armAttempted) return { kind: 'unknown', errorCode: code }
  return { kind: 'failed', errorCode: code }
}

async function verifyAndCommitKpAutomation(params: {
  deps: RuntimeFacadeDeps
  userId: number
  lease: { assertHeld: () => Promise<void> }
  fencedRow: PluginAccountRow
  verified: ManagedBrowserVerifiedContract
  envelope: ReturnType<typeof decryptPluginAccountEnvelope>
  storageState: ReturnType<typeof decryptPluginAccountEnvelope>['storageState']
}): Promise<void> {
  const { deps, userId, lease, fencedRow, verified, envelope, storageState } = params
  const currentVerified = await loadVerifiedRuntimePluginContract(verified.versionId, deps.pool, {
    env: deps.env,
  })
  if (
    currentVerified.pluginType !== 'managed-browser' ||
    currentVerified.slug !== KNOWLEDGE_PLANET_PLUGIN_SLUG ||
    currentVerified.artifactHash !== verified.artifactHash ||
    currentVerified.execContractHash !== verified.execContractHash ||
    !deps.browser.supportsContract(currentVerified.contract)
  ) {
    throw new PluginRuntimeFacadeError('TARGET_STALE', 'Plugin contract changed during write')
  }
  await assertRuntimePluginInstallEntitlement(userId, currentVerified, deps.pool, {
    requireCurrent: true,
  })
  await lease.assertHeld()
  await commitPluginAccountState({
    row: fencedRow,
    verified: currentVerified,
    envelope: { ...envelope, storageState },
    runner: deps.pool,
    env: deps.env,
  })
}

/**
 * Platform-only unattended path for one text-only Knowledge Planet comment.
 */
export async function executeKnowledgePlanetAutomationCommentOp(
  deps: RuntimeFacadeDeps,
  input: {
    userId: number
    targetId: string
    topicId: string
    text: string
    sourceDigest: string
    beforeDispatch: () => Promise<void>
  },
): Promise<KnowledgePlanetAutomationExecution> {
  if (!isSafeDbId(input.targetId)) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin account id is malformed')
  }
  const lease = await acquirePluginAccountLease(deps.redis, input.targetId, {
    hardTimeoutMs: 620_000,
  })
  let fencedRow: PluginAccountRow | null = null
  let verified: ManagedBrowserVerifiedContract | null = null
  let armAttempted = false
  let armed = false
  try {
    try {
      const current = await deps.loadManagedTarget(input.userId, input.targetId)
      verified = current.verified
      if (verified.slug !== KNOWLEDGE_PLANET_PLUGIN_SLUG) {
        throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Automation target is unsupported')
      }
      const action = verified.contract.actions.find(
        (candidate) => candidate.id === 'create_comment',
      )
      if (!action || action.effect !== 'write') {
        throw new PluginRuntimeFacadeError('TARGET_STALE', 'Automation action changed')
      }
      const params = {
        topicId: input.topicId,
        text: input.text,
        images: [],
        mediaManifest: [],
        automationSourceSnapshot: { expectedDigest: input.sourceDigest },
      }
      validateRuntimePluginJson(action.params, params, 'params')
      const policy = managedPluginWritePolicy(verified.slug)
      const control = writeControlFor(verified.slug, verified.contract.actions, current.row)
      if (!policy || !control?.enabled) {
        throw new PluginRuntimeFacadeError('WRITE_DISABLED', 'Plugin writes are disabled')
      }
      await lease.assertHeld()
      fencedRow = await fencePluginAccountInvocation({
        connectionId: input.targetId,
        userId: input.userId,
        expectedRevision: current.row.revision,
        verified,
        runner: deps.pool,
      })
      const envelope = decryptPluginAccountEnvelope(fencedRow, verified.contract, deps.env)
      const executed = await deps.browser.runAction({
        contract: verified.contract,
        storageState: envelope.storageState,
        actionId: action.id,
        params,
        signal: lease.signal,
        beforeDispatch: async () => {
          await lease.assertHeld()
          armAttempted = true
          await input.beforeDispatch()
          armed = true
        },
      })
      await verifyAndCommitKpAutomation({
        deps,
        userId: input.userId,
        lease,
        fencedRow,
        verified,
        envelope,
        storageState: executed.storageState,
      })
      return { kind: 'result', result: executed.result }
    } catch (error) {
      return handleKpAutomationError(deps, error, fencedRow, verified, armed, armAttempted)
    }
  } finally {
    await lease.release()
  }
}
