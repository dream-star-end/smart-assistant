import { readSessionMetadata } from '../db/sessionMetadataApproval.js'
import { sessionMetadataOperations } from './sessionMetadataOperations.js'
import { sessionWriteOperations } from './sessionWriteOperations.js'
import { projectWriteOperations } from './projectWriteOperations.js'
import { feedbackOperations } from './feedbackOperations.js'
import { pluginOperations } from './pluginOperations.js'
import { remoteMcpOperations } from './remoteMcpOperations.js'
import { accountAndDevApiOperations } from './accountAndDevApiOperations.js'
import { adminOperations } from './adminOperations.js'
import { marketplaceReadOperations } from './marketplaceReadOperations.js'
import { modelReadOperations, type SystemModelReadSources } from './modelReadOperations.js'
import { stateReadOperations, type SystemStateReadSources } from './stateReadOperations.js'
import { notificationOperations } from './notificationOperations.js'
import { systemReadOperations } from './readOperations.js'
/** Host-only composition. Enabled solely by the verified personal deployment. */
import type { ContainerIdentityRepo } from '../auth/containerIdentity.js'
import type { QueryRunner } from '../db/queries.js'
import type { PluginRuntimeFacade } from '../plugins/runtime.js'
import { makeInternalSystemActionsHandler } from './internalHttp.js'
import { SystemOperationRegistry, SystemOperationRejected, type SystemActor } from './operations.js'
import { preferenceOperations } from './preferenceOperations.js'
import { openSystemActionsRuntime } from './runtime.js'
export function makeAuthorizeSystemActor(runner: QueryRunner): (actor: SystemActor) => Promise<void> {
  return async actor => {
    if (!/^[1-9][0-9]{0,18}$/.test(actor.userId)) throw new SystemOperationRejected('FORBIDDEN')
    const current = await runner.query<{ role: string }>("SELECT role FROM users WHERE id=$1::bigint AND status='active' AND deleted_at IS NULL", [actor.userId])
    if (current.rows.length !== 1 || current.rows[0]?.role !== actor.role) throw new SystemOperationRejected('FORBIDDEN')
  }
}
export function assembleSystemActions(deps: {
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
}) {
  const authorize = makeAuthorizeSystemActor(deps.runner)
  const pgSessionsReady = deps.stateReads?.sessions !== undefined
  const registry = new SystemOperationRegistry([
    ...preferenceOperations({ authorize, privacySupported: deps.privacySupported }),
    ...systemReadOperations({ authorize }),
    ...notificationOperations({ authorize }),
    ...sessionMetadataOperations({ authorize, pgSessionsReady }),
    ...sessionWriteOperations({ authorize, pgSessionsReady, runner: deps.runner, modelReads: deps.modelReads, onSessionsDeleted: deps.onSessionsDeleted }),
    ...projectWriteOperations({ authorize, pgSessionsReady, runner: deps.runner }),
    ...feedbackOperations({ authorize }),
    ...pluginOperations({ authorize, pluginRuntime: deps.pluginRuntime }),
    ...remoteMcpOperations({ authorize, runner: deps.runner }),
    ...accountAndDevApiOperations({ authorize, runner: deps.runner, isSelfhost: deps.isSelfhost }),
    ...adminOperations({ authorize, runner: deps.runner }),
    ...marketplaceReadOperations({ authorize }),
    ...modelReadOperations({ authorize, sources: deps.modelReads }),
    ...stateReadOperations({ authorize, sources: deps.stateReads }),
  ])
  const runtime = openSystemActionsRuntime({ ...deps, registry })
  return { runtime, http: { systemActionsHttp: runtime.handleBrowser, sessionMetadataRead: deps.stateReads?.sessions ? readSessionMetadata : undefined }, handleInternal: makeInternalSystemActionsHandler({ ...deps, service: runtime.service, grants: runtime.grants, track: runtime.track }) }
}

export type { SystemSessionReadBackend } from './stateReadOperations.js'
