/** Host-only composition. Enabled solely by the verified personal deployment. */
import { getAutoDreamFeature } from '../autoDream/entitlementRuntime.js'
import type { Pool } from 'pg'
import type { FlowBridgeHub } from '../flow/hub.js'
import type { ContainerIdentityRepo } from '../auth/containerIdentity.js'
import type { QueryRunner } from '../db/queries.js'
import { readSessionMetadata } from '../db/sessionMetadataApproval.js'
import type { PluginRuntimeFacade } from '../plugins/runtime.js'
import { accountAndDevApiOperations } from './accountAndDevApiOperations.js'
import { type AdminOperationDeps, adminOperations } from './adminOperations.js'
import { feedbackOperations } from './feedbackOperations.js'
import { makeInternalSystemActionsHandler } from './internalHttp.js'
import { wrapLegacyWriteOperations } from './legacyWriteAdapter.js'
import { marketplaceReadOperations } from './marketplaceReadOperations.js'
import { modelReadOperations, type SystemModelReadSources } from './modelReadOperations.js'
import { notificationOperations } from './notificationOperations.js'
import {
  type SystemActor,
  type SystemOperation,
  SystemOperationRegistry,
  SystemOperationRejected,
} from './operations.js'
import { type OrgMultiActiveAlertEvent, orgReadOperations } from './orgReadOperations.js'
import type { SystemActionFlavor, UnknownP1AlertEvent } from './pgProposalStore.js'
import { pluginOperations } from './pluginOperations.js'
import { preferenceOperations } from './preferenceOperations.js'
import { projectWriteOperations } from './projectWriteOperations.js'
import type { ProposalKeyring } from './proposalKeyring.js'
import { isPoolLike } from './readOnlyTx.js'
import { systemReadOperations } from './readOperations.js'
import { remoteMcpOperations } from './remoteMcpOperations.js'
import { makeSystemActionsBrowserHandler } from './browserHttp.js'
import { openSystemActionsRuntime } from './runtime.js'
import { sessionMetadataOperations } from './sessionMetadataOperations.js'
import { sessionWriteOperations } from './sessionWriteOperations.js'
import { stateReadOperations, type SystemStateReadSources } from './stateReadOperations.js'
import {
  resolveSystemActionWriteControls,
  type SystemActionWriteControls,
} from './writeControls.js'

export function makeAuthorizeSystemActor(runner: QueryRunner): (actor: SystemActor) => Promise<void> {
  return async actor => {
    if (!/^[1-9][0-9]{0,18}$/.test(actor.userId)) throw new SystemOperationRejected('FORBIDDEN')
    const current = await runner.query<{ role: string }>("SELECT role FROM users WHERE id=$1::bigint AND status='active' AND deleted_at IS NULL", [actor.userId])
    if (current.rows.length !== 1 || current.rows[0]?.role !== actor.role) throw new SystemOperationRejected('FORBIDDEN')
  }
}

export interface AssembleSystemOperationsDeps {
  flowHub?: FlowBridgeHub
  remoteDriverV4?: AdminOperationDeps['remoteDriverV4']
  runner: QueryRunner
  modelReads?: SystemModelReadSources
  stateReads?: SystemStateReadSources
  pluginRuntime?: Pick<PluginRuntimeFacade, 'management'>
  isSelfhost?: boolean
  onSessionsDeleted?: (owner: string, sessionIds: readonly string[]) => void
  privacySupported(userId: string): Promise<boolean>
  pool?: Pick<Pool, 'connect' | 'query'>
  env?: NodeJS.ProcessEnv
  writeControls?: SystemActionWriteControls
  flavor?: SystemActionFlavor
  onMultiActiveOrgsAlert?: (event: OrgMultiActiveAlertEvent) => void
}

/**
 * Assemble the 53 common operations and optional personal pool controls behind the same P0 gate:
 * - 3 native `WriteCapabilitySpec` writes (`preferences.update`, `notifications.read-all`, `mcp.remote.create`)
 * - 20 common legacy writes and owner-only pool writes wrapped via `wrapLegacyWriteOperations` (`wrappedByLegacyWriteGate: true`, explicit self-service allowlist for direct apply).
 */
export function assembleSystemOperations(deps: AssembleSystemOperationsDeps): SystemOperation[] {
  const authorize = makeAuthorizeSystemActor(deps.runner)
  const pgSessionsReady = deps.stateReads?.sessions !== undefined
  const defaultPool =
    isPoolLike(deps.runner) && typeof (deps.runner as { query?: unknown }).query === 'function'
      ? (deps.runner as unknown as Pick<Pool, 'connect' | 'query'>)
      : undefined
  const effectivePool = deps.pool ?? defaultPool
  const effectiveFlavor: SystemActionFlavor =
    deps.flavor ?? (deps.isSelfhost === false ? 'prod' : 'dogfood')
  const writeControls = deps.writeControls ?? resolveSystemActionWriteControls(deps.env)

  const rawOperations: SystemOperation[] = [
    ...preferenceOperations({
      authorize, runner: deps.runner, privacySupported: deps.privacySupported,
      checkAutoDreamFeature: (id, mode) => getAutoDreamFeature(id, mode.legacyEnabled, mode.optimizerEnabled),
    }),
    ...systemReadOperations({ authorize, runner: deps.runner }),
    ...notificationOperations({ authorize }),
    ...sessionMetadataOperations({ authorize, pgSessionsReady }),
    ...sessionWriteOperations({ authorize, pgSessionsReady, runner: deps.runner, modelReads: deps.modelReads, onSessionsDeleted: deps.onSessionsDeleted }),
    ...projectWriteOperations({ authorize, pgSessionsReady, runner: deps.runner }),
    ...feedbackOperations({ authorize }),
    ...pluginOperations({ authorize, pluginRuntime: deps.pluginRuntime }),
    ...remoteMcpOperations({ authorize, runner: deps.runner }),
    ...accountAndDevApiOperations({ authorize, runner: deps.runner, isSelfhost: deps.isSelfhost }),
    ...orgReadOperations({ authorize, runner: deps.runner, pool: effectivePool, onMultiActiveOrgsAlert: deps.onMultiActiveOrgsAlert }),
    ...adminOperations({
      authorize, runner: deps.runner,
      ...(deps.isSelfhost === true && effectiveFlavor === 'dogfood' && deps.flowHub?.poolView()
        ? { flow: () => deps.flowHub } : {}),
      ...(deps.isSelfhost === true && effectiveFlavor === 'dogfood' && deps.remoteDriverV4
        ? { remoteDriverV4: deps.remoteDriverV4 } : {}),
    }),
    ...marketplaceReadOperations({ authorize, runner: deps.runner }),
    ...modelReadOperations({ authorize, sources: deps.modelReads }),
    ...stateReadOperations({ authorize, sources: deps.stateReads }),
  ]

  return wrapLegacyWriteOperations(rawOperations, {
    flavor: effectiveFlavor,
    writeControls,
  })
}

export function assembleSystemActions(deps: {
  flowHub?: FlowBridgeHub
  remoteDriverV4?: AdminOperationDeps['remoteDriverV4']
  stateParent: string
  jwtSecret: string | Uint8Array
  firstPartyOrigin: string
  runner: QueryRunner
  identityRepo: ContainerIdentityRepo
  modelReads?: SystemModelReadSources
  stateReads?: SystemStateReadSources
  pluginRuntime?: Pick<PluginRuntimeFacade, 'management'>
  isSelfhost?: boolean
  onSessionsDeleted?: (owner: string, sessionIds: readonly string[]) => void
  privacySupported(userId: string): Promise<boolean>
  pool?: Pick<Pool, 'connect' | 'query'>
  env?: NodeJS.ProcessEnv
  writeControls?: SystemActionWriteControls
  keyring?: ProposalKeyring
  flavor?: SystemActionFlavor
  onUnknownP1Alert?: (ev: UnknownP1AlertEvent) => void
  onMultiActiveOrgsAlert?: (event: OrgMultiActiveAlertEvent) => void
}) {
  const defaultPool =
    isPoolLike(deps.runner) && typeof (deps.runner as { query?: unknown }).query === 'function'
      ? (deps.runner as unknown as Pick<Pool, 'connect' | 'query'>)
      : undefined
  const effectivePool = deps.pool ?? defaultPool
  const effectiveFlavor: SystemActionFlavor | undefined =
    deps.flavor ?? (deps.isSelfhost === undefined ? undefined : deps.isSelfhost ? 'dogfood' : 'prod')
  const writeControls = deps.writeControls ?? resolveSystemActionWriteControls(deps.env)
  const operations = assembleSystemOperations({
    ...deps,
    ...(effectivePool ? { pool: effectivePool } : {}),
    ...(effectiveFlavor ? { flavor: effectiveFlavor } : {}),
    writeControls,
  })
  const registry = new SystemOperationRegistry(operations)
  const runtime = openSystemActionsRuntime({
    ...deps,
    makeBrowserHandler: makeSystemActionsBrowserHandler,
    registry,
    writeControls,
    ...(effectivePool ? { pool: effectivePool } : {}),
    ...(effectiveFlavor ? { flavor: effectiveFlavor } : {}),
  })
  return { runtime, http: { systemActionsHttp: runtime.handleBrowser, sessionMetadataRead: deps.stateReads?.sessions ? readSessionMetadata : undefined }, handleInternal: makeInternalSystemActionsHandler({ ...deps, service: runtime.service, grants: runtime.grants, track: runtime.track }) }
}

export type { SystemSessionReadBackend } from './stateReadOperations.js'
