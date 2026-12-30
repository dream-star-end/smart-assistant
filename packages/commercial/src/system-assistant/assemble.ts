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
  /** Optional runtime gate for background writers; when omitted, explicit confirmation + Auto-Dream entitlement/availability apply. */
  backgroundApprovalReady?: (userId: string) => Promise<boolean>
  pool?: Pick<Pool, 'connect' | 'query'>
  env?: NodeJS.ProcessEnv
  writeControls?: SystemActionWriteControls
  flavor?: SystemActionFlavor
  onMultiActiveOrgsAlert?: (event: OrgMultiActiveAlertEvent) => void
}

export interface SystemOperationFactoryEntry {
  readonly name: string
  readonly build: () => SystemOperation[]
}

export interface StaticSystemOperationOptions {
  /** Include conditional selfhost pool controls (`flow` & `remoteDriverV4`) without opening live pools. Defaults to `true`. */
  readonly includeSelfhostPoolControls?: boolean
  /** Route legacy writes through `wrapLegacyWriteOperations` so effective `riskTier` & `policyId` match runtime. Defaults to `true`. */
  readonly wrapLegacyWrites?: boolean
  readonly flavor?: SystemActionFlavor
  readonly writeControls?: SystemActionWriteControls
  readonly env?: NodeJS.ProcessEnv
}

interface InternalOperationFactoriesParams {
  authorize: (actor: SystemActor) => Promise<void>
  runner: QueryRunner
  pgSessionsReady: boolean
  privacySupported: (userId: string) => Promise<boolean>
  backgroundApprovalReady?: (userId: string) => Promise<boolean>
  checkAutoDreamFeature?: (
    userId: string,
    mode: { legacyEnabled: boolean; optimizerEnabled: boolean },
  ) => Promise<{ eligible: boolean; available: boolean }>
  modelReads?: SystemModelReadSources
  stateReads?: SystemStateReadSources
  pluginRuntime?: Pick<PluginRuntimeFacade, 'management'>
  isSelfhost?: boolean
  onSessionsDeleted?: (owner: string, sessionIds: readonly string[]) => void
  pool?: Pick<Pool, 'connect' | 'query'>
  onMultiActiveOrgsAlert?: (event: OrgMultiActiveAlertEvent) => void
  adminFlow?: AdminOperationDeps['flow']
  adminRemoteDriverV4?: AdminOperationDeps['remoteDriverV4']
}

function buildOperationFactoryEntries(
  params: InternalOperationFactoriesParams,
): readonly SystemOperationFactoryEntry[] {
  return [
    {
      name: 'preferences',
      build: () =>
        preferenceOperations({
          authorize: params.authorize,
          runner: params.runner,
          privacySupported: params.privacySupported,
          ...(params.backgroundApprovalReady
            ? { backgroundApprovalReady: params.backgroundApprovalReady }
            : {}),
          ...(params.checkAutoDreamFeature
            ? { checkAutoDreamFeature: params.checkAutoDreamFeature }
            : {}),
        }),
    },
    {
      name: 'systemRead',
      build: () => systemReadOperations({ authorize: params.authorize, runner: params.runner }),
    },
    {
      name: 'notifications',
      build: () => notificationOperations({ authorize: params.authorize }),
    },
    {
      name: 'sessionMetadata',
      build: () =>
        sessionMetadataOperations({
          authorize: params.authorize,
          pgSessionsReady: params.pgSessionsReady,
        }),
    },
    {
      name: 'sessionWrite',
      build: () =>
        sessionWriteOperations({
          authorize: params.authorize,
          pgSessionsReady: params.pgSessionsReady,
          runner: params.runner,
          modelReads: params.modelReads,
          onSessionsDeleted: params.onSessionsDeleted,
        }),
    },
    {
      name: 'projectWrite',
      build: () =>
        projectWriteOperations({
          authorize: params.authorize,
          pgSessionsReady: params.pgSessionsReady,
          runner: params.runner,
        }),
    },
    {
      name: 'feedback',
      build: () => feedbackOperations({ authorize: params.authorize }),
    },
    {
      name: 'plugins',
      build: () =>
        pluginOperations({ authorize: params.authorize, pluginRuntime: params.pluginRuntime }),
    },
    {
      name: 'remoteMcp',
      build: () => remoteMcpOperations({ authorize: params.authorize, runner: params.runner }),
    },
    {
      name: 'accountAndDevApi',
      build: () =>
        accountAndDevApiOperations({
          authorize: params.authorize,
          runner: params.runner,
          isSelfhost: params.isSelfhost,
        }),
    },
    {
      name: 'orgRead',
      build: () =>
        orgReadOperations({
          authorize: params.authorize,
          runner: params.runner,
          pool: params.pool,
          onMultiActiveOrgsAlert: params.onMultiActiveOrgsAlert,
        }),
    },
    {
      name: 'admin',
      build: () =>
        adminOperations({
          authorize: params.authorize,
          runner: params.runner,
          ...(params.adminFlow ? { flow: params.adminFlow } : {}),
          ...(params.adminRemoteDriverV4 ? { remoteDriverV4: params.adminRemoteDriverV4 } : {}),
        }),
    },
    {
      name: 'marketplaceRead',
      build: () => marketplaceReadOperations({ authorize: params.authorize, runner: params.runner }),
    },
    {
      name: 'modelRead',
      build: () => modelReadOperations({ authorize: params.authorize, sources: params.modelReads }),
    },
    {
      name: 'stateRead',
      build: () => stateReadOperations({ authorize: params.authorize, sources: params.stateReads }),
    },
  ]
}

/**
 * Single-source static operation factories (zero DB/SQLite/PG I/O) shared by
 * `action-parity-inventory.ts` and `sync-system-capabilities.ts`.
 */
export function createStaticSystemOperationFactories(
  options: StaticSystemOperationOptions = {},
): readonly SystemOperationFactoryEntry[] {
  const authorize = async () => {}
  const runner: QueryRunner = {
    query: async () => ({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] }),
  }
  const includePoolControls = options.includeSelfhostPoolControls !== false
  return buildOperationFactoryEntries({
    authorize,
    runner,
    pgSessionsReady: true,
    privacySupported: async () => true,
    isSelfhost: true,
    ...(includePoolControls
      ? {
          adminFlow: () => undefined,
          adminRemoteDriverV4: () => undefined,
        }
      : {}),
  })
}

/**
 * Instantiate and registry-validate all static system operations without opening SQLite/PG.
 * Single authoritative source for parity inventories, capability matrix sync, and governance checks.
 */
export function instantiateStaticSystemOperations(
  options: StaticSystemOperationOptions = {},
): readonly SystemOperation[] {
  const rawOperations = createStaticSystemOperationFactories(options).flatMap(entry => entry.build())
  const operations =
    options.wrapLegacyWrites === false
      ? rawOperations
      : wrapLegacyWriteOperations(rawOperations, {
          flavor: options.flavor ?? 'dogfood',
          writeControls: options.writeControls ?? resolveSystemActionWriteControls(options.env),
        })
  // Validate via the real SystemOperationRegistry constructor (fail-closed on invalid/duplicate IDs).
  new SystemOperationRegistry(operations)
  return operations
}

/**
 * Assemble all common operations and optional personal pool controls behind the same P0 gate:
 * - Native `WriteCapabilitySpec` writes (`preferences.update`, `notifications.read-all`, `mcp.remote.create`)
 * - Legacy writes and owner-only pool writes wrapped via `wrapLegacyWriteOperations` (`wrappedByLegacyWriteGate: true`, explicit self-service allowlist for direct apply).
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

  const rawOperations: SystemOperation[] = buildOperationFactoryEntries({
    authorize,
    runner: deps.runner,
    pgSessionsReady,
    privacySupported: deps.privacySupported,
    backgroundApprovalReady: deps.backgroundApprovalReady,
    checkAutoDreamFeature: (id, mode) =>
      getAutoDreamFeature(id, mode.legacyEnabled, mode.optimizerEnabled),
    modelReads: deps.modelReads,
    stateReads: deps.stateReads,
    pluginRuntime: deps.pluginRuntime,
    isSelfhost: deps.isSelfhost,
    onSessionsDeleted: deps.onSessionsDeleted,
    pool: effectivePool,
    onMultiActiveOrgsAlert: deps.onMultiActiveOrgsAlert,
    ...(deps.isSelfhost === true && effectiveFlavor === 'dogfood' && deps.flowHub?.poolView()
      ? { adminFlow: () => deps.flowHub }
      : {}),
    ...(deps.isSelfhost === true && effectiveFlavor === 'dogfood' && deps.remoteDriverV4
      ? { adminRemoteDriverV4: deps.remoteDriverV4 }
      : {}),
  }).flatMap(entry => entry.build())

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
