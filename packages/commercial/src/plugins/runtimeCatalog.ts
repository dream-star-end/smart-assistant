// Catalog, management view, target listing, action description, and target loading for PluginRuntimeFacade.

import type { Pool } from 'pg'

import {
  type PluginAccountRow,
  assertRuntimePluginInstallEntitlement,
  getPluginAccount,
} from './accounts.js'
import { assertPluginAvailable, availablePluginSlugs, isPluginAvailable } from './catalogPolicy.js'
import { isLiteratureHttpIdentity } from './literatureDb/builtinContract.js'
import {
  type VerifiedRuntimePluginContract,
  listVerifiedRuntimePluginContracts,
  loadVerifiedRuntimePluginContract,
} from './review.js'
import {
  type ManagedBrowserVerifiedContract,
  PluginRuntimeFacadeError,
  type RuntimeFacadeDeps,
  type RuntimePluginCatalogEntry,
  type RuntimePluginManagementAccount,
  type RuntimePluginManagementEntry,
  type RuntimePluginTargetEntry,
  type WriteControlColumns,
  actionProjection,
  isSafeDbId,
  writeControlFor,
  writeModeFor,
} from './runtimeTypes.js'

interface CatalogRow {
  id: string
  slug: string
  name: string
  description: string
  plugin_type: 'sandboxed-local' | 'managed-browser'
}

interface ManagementRow {
  installed: boolean
  installed_id: string
  installed_version: string
  installed_name: string
  installed_description: string
  installed_artifact_hash: string
  install_artifact_hash: string
  slug: string
  plugin_type: 'sandboxed-local' | 'managed-browser'
  listing_state: string
  latest_id: string | null
  latest_version: string | null
  latest_name: string | null
  latest_description: string | null
}

interface ManagedAccountRow extends WriteControlColumns {
  id: string
  provider: string
  display_name: string
  connector_version_id: string
  status?: 'active' | 'error'
  meta: Record<string, unknown>
}

export async function loadManagedTargetAccount(
  deps: RuntimeFacadeDeps,
  userId: number,
  targetId: string,
  opts: { includeError?: boolean } = {},
): Promise<{ row: PluginAccountRow; verified: ManagedBrowserVerifiedContract }> {
  if (!isSafeDbId(targetId)) {
    throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin account id is malformed')
  }
  const row = await getPluginAccount(targetId, userId, deps.pool, opts)
  if (!row) throw new PluginRuntimeFacadeError('TARGET_NOT_FOUND', 'Plugin account not found')
  const verified = await loadVerifiedRuntimePluginContract(
    Number(row.connector_version_id),
    deps.pool,
    { env: deps.env },
  )
  if (verified.pluginType !== 'managed-browser' || verified.slug !== row.provider) {
    throw new PluginRuntimeFacadeError('TARGET_NOT_FOUND', 'Plugin account subtype mismatch')
  }
  assertPluginAvailable(verified.slug)
  if ((await deps.pluginEnablement?.disabledSet(userId))?.has(verified.slug)) {
    throw new PluginRuntimeFacadeError(
      'PLUGIN_DISABLED',
      `Plugin ${verified.slug} is disabled by the user`,
    )
  }
  if (!deps.supportsManagedRuntime(verified)) {
    throw new PluginRuntimeFacadeError(
      'RUNTIME_UNAVAILABLE',
      'managed-browser Plugin runtime unavailable',
    )
  }
  await assertRuntimePluginInstallEntitlement(userId, verified, deps.pool, {
    requireCurrent: true,
  })
  return { row, verified }
}

export async function classifyLocalRuntimeTarget(
  deps: RuntimeFacadeDeps,
  userId: number,
  versionIdStr: string,
  isIgnorableError: (err: unknown) => boolean,
): Promise<'sandboxed-local' | null> {
  if (!isSafeDbId(versionIdStr)) return null
  const entitled = await deps.pool.query<{ version_id: string }>(
    `SELECT v.id::text AS version_id
       FROM marketplace_installs i
       JOIN marketplace_skill_versions v
         ON v.id = i.version_id AND i.artifact_hash = v.artifact_hash
       JOIN marketplace_skill_listings l ON l.slug = i.slug AND l.slug = v.slug
      WHERE i.user_id = $1 AND i.version_id = $2::bigint
        AND i.uninstalled_at IS NULL
        AND l.kind = 'connector' AND l.plugin_type = 'sandboxed-local'
        AND l.state = 'active' AND l.current_approved_version_id = v.id
        AND v.status = 'approved' AND v.security_review_state = 'security_approved'
        AND v.functional_verify_state = 'verified'
        AND v.signature_scheme = 'plugin-v2' AND v.exec_revoked_at IS NULL
      LIMIT 1`,
    [userId, versionIdStr],
  )
  if (entitled.rowCount !== 1) return null
  try {
    const verified = await loadVerifiedRuntimePluginContract(
      Number(entitled.rows[0]!.version_id),
      deps.pool,
      { env: deps.env },
    )
    if (verified.pluginType !== 'sandboxed-local') return null
    await assertRuntimePluginInstallEntitlement(userId, verified, deps.pool, {
      requireCurrent: true,
    })
    return 'sandboxed-local'
  } catch (error) {
    if (isIgnorableError(error)) return null
    throw error
  }
}

export async function classifyManagedRuntimeTarget(
  deps: RuntimeFacadeDeps,
  userId: number,
  targetId: string,
  isIgnorableError: (err: unknown) => boolean,
): Promise<'managed-browser' | null> {
  if (!isSafeDbId(targetId)) return null
  const row = await deps.pool.query<{
    version_id: string
    plugin_type: string
    account_artifact_hash: string
    account_exec_contract_hash: string
    auth_contract_version: number
  }>(
    `SELECT v.id::text AS version_id, l.plugin_type,
            encode(c.spec_hash, 'hex') AS account_artifact_hash,
            encode(c.exec_contract_hash, 'hex') AS account_exec_contract_hash,
            c.auth_contract_version
       FROM connections c
       JOIN marketplace_skill_versions v ON v.id = c.connector_version_id
       JOIN marketplace_skill_listings l ON l.slug = v.slug AND c.provider = v.slug
       JOIN marketplace_installs i
         ON i.user_id = c.user_id AND i.slug = v.slug
        AND i.version_id = v.id AND i.artifact_hash = v.artifact_hash
        AND i.uninstalled_at IS NULL
      WHERE c.id = $1::bigint AND c.user_id = $2 AND c.revoked_at IS NULL
        AND c.status = 'active'
        AND encode(c.spec_hash, 'hex') = v.artifact_hash
        AND c.exec_contract_hash = v.exec_contract_hash
        AND l.kind = 'connector' AND l.plugin_type = 'managed-browser'
        AND l.state = 'active' AND l.current_approved_version_id = v.id
        AND v.status = 'approved' AND v.security_review_state = 'security_approved'
        AND v.functional_verify_state = 'verified'
        AND v.signature_scheme = 'plugin-v2' AND v.exec_revoked_at IS NULL
      LIMIT 1`,
    [targetId, userId],
  )
  const candidate = row.rows[0]
  if (!candidate || candidate.plugin_type !== 'managed-browser') return null
  try {
    const verified = await loadVerifiedRuntimePluginContract(
      Number(candidate.version_id),
      deps.pool,
      { env: deps.env },
    )
    if (
      verified.pluginType !== 'managed-browser' ||
      verified.artifactHash !== candidate.account_artifact_hash ||
      verified.execContractHash !== candidate.account_exec_contract_hash ||
      verified.contract.account.contractVersion !== candidate.auth_contract_version ||
      !deps.supportsManagedRuntime(verified)
    ) {
      return null
    }
    if (
      isLiteratureHttpIdentity(verified) &&
      (await deps.pluginEnablement?.disabledSet(userId))?.has(verified.slug)
    ) {
      return null
    }
    return 'managed-browser'
  } catch (error) {
    if (isIgnorableError(error)) return null
    throw error
  }
}

export async function queryTargetProvider(
  pool: Pool,
  userId: number,
  targetId: string,
): Promise<string | null> {
  if (!isSafeDbId(targetId)) return null
  const r = await pool.query<{ provider: string }>(
    'SELECT provider FROM connections WHERE id = $1::bigint AND user_id = $2',
    [targetId, userId],
  )
  return r.rows[0]?.provider ?? null
}

async function queryInstalledCurrentCatalog(
  pool: Pool,
  userId: number,
  query?: string,
): Promise<CatalogRow[]> {
  const needle = query?.trim().slice(0, 128) ?? ''
  const rows = await pool.query<CatalogRow>(
    `SELECT v.id::text, v.slug, v.name, v.description, l.plugin_type
       FROM marketplace_installs i
       JOIN marketplace_skill_versions v ON v.id = i.version_id
       JOIN marketplace_skill_listings l ON l.slug = i.slug
      WHERE i.user_id = $1 AND i.uninstalled_at IS NULL
        AND i.artifact_hash = v.artifact_hash
        AND l.kind = 'connector'
        AND ($3::text[] IS NULL OR l.slug = ANY($3::text[]))
        AND l.plugin_type IN ('sandboxed-local','managed-browser')
        AND l.state = 'active' AND v.status = 'approved'
        AND l.current_approved_version_id = v.id
        AND ($2::text = '' OR v.slug ILIKE '%' || $2 || '%'
             OR v.name ILIKE '%' || $2 || '%'
             OR v.description ILIKE '%' || $2 || '%')
      ORDER BY v.name ASC, v.id DESC
      LIMIT 100`,
    [userId, needle, availablePluginSlugs()],
  )
  return rows.rows
}

export async function listRuntimeCatalog(
  deps: RuntimeFacadeDeps,
  userId: number,
  query?: string,
): Promise<RuntimePluginCatalogEntry[]> {
  const installed = await queryInstalledCurrentCatalog(deps.pool, userId, query)
  const disabled = (await deps.pluginEnablement?.disabledSet(userId)) ?? null
  const rows = installed.filter((row) => isPluginAvailable(row.slug) && !disabled?.has(row.slug))
  const verified = await listVerifiedRuntimePluginContracts(
    rows.map((row) => Number(row.id)),
    deps.pool,
    { env: deps.env },
  )
  const out: RuntimePluginCatalogEntry[] = []
  for (const row of rows) {
    const item = verified.get(Number(row.id))
    if (!item || item.pluginType !== row.plugin_type) continue
    if (item.pluginType === 'managed-browser' && !deps.supportsManagedRuntime(item)) continue
    out.push({
      versionId: row.id,
      slug: row.slug,
      pluginType: item.pluginType,
      label: row.name,
      description: row.description,
      accountMode: item.contract.account.mode,
      actions: item.contract.actions.map((action) => actionProjection(action, row.slug)),
    })
  }
  return out
}

function resolveManagementContractTrust(
  row: ManagementRow,
  verified: Map<number, VerifiedRuntimePluginContract>,
) {
  const installed = verified.get(Number(row.installed_id))
  const latest = row.latest_id ? verified.get(Number(row.latest_id)) : undefined
  const installedTrusted =
    row.install_artifact_hash === row.installed_artifact_hash &&
    installed?.pluginType === row.plugin_type
  const latestTrusted = latest?.pluginType === row.plugin_type
  const available = row.listing_state === 'active' && latestTrusted
  const installedCurrent =
    available &&
    row.installed &&
    installedTrusted &&
    row.latest_id === row.installed_id &&
    latest?.artifactHash === installed?.artifactHash
  const contract = latestTrusted ? latest : installedTrusted ? installed : null
  return { installedTrusted, latestTrusted, available, installedCurrent, contract }
}

function projectManagementCatalogRow(
  row: ManagementRow,
  verified: Map<number, VerifiedRuntimePluginContract>,
): RuntimePluginManagementEntry {
  const { installedTrusted, latestTrusted, available, installedCurrent, contract } =
    resolveManagementContractTrust(row, verified)
  return {
    versionId: row.installed_id,
    slug: row.slug,
    pluginType: row.plugin_type,
    label: (latestTrusted ? row.latest_name : row.installed_name) ?? row.installed_name,
    description:
      (latestTrusted ? row.latest_description : row.installed_description) ??
      row.installed_description,
    accountMode:
      contract?.pluginType === 'managed-browser' ? contract.contract.account.mode : 'none',
    actions: contract?.contract.actions.map((action) => actionProjection(action, row.slug)) ?? [],
    installed: row.installed,
    installedVersion: row.installed_version,
    latestVersionId: available ? row.latest_id : null,
    latestVersion: available ? row.latest_version : null,
    installedCurrent,
    updateAvailable:
      available && (!row.installed || !installedTrusted || row.latest_id !== row.installed_id),
    available,
  }
}

async function queryManagementAccountRows(
  pool: Pool,
  userId: number,
): Promise<Array<ManagedAccountRow & { status: 'active' | 'error' }>> {
  const accountRows = await pool.query<ManagedAccountRow & { status: 'active' | 'error' }>(
    `SELECT c.id::text, c.provider, c.display_name,
            c.connector_version_id::text, c.status, c.meta,
            c.plugin_write_enabled, c.plugin_write_disclaimer_version,
            c.plugin_write_disclaimer_accepted_at,
            c.plugin_write_preapproval_enabled,
            c.plugin_write_preapproval_disclaimer_version,
            c.plugin_write_preapproval_accepted_at
       FROM connections c
       JOIN marketplace_skill_versions v ON v.id = c.connector_version_id
       JOIN marketplace_skill_listings l ON l.slug = v.slug AND l.slug = c.provider
      WHERE c.user_id = $1 AND c.revoked_at IS NULL
        AND l.kind = 'connector' AND l.plugin_type = 'managed-browser'
      ORDER BY c.created_at DESC`,
    [userId],
  )
  return accountRows.rows
}

/**
 * Browser management view. Unlike the executable Agent catalog, this keeps
 * stale/revoked installs and accounts visible so users can update, revoke or
 * uninstall them instead of losing the only recovery controls.
 */
export async function loadRuntimeManagement(
  deps: RuntimeFacadeDeps,
  userId: number,
): Promise<{
  catalog: RuntimePluginManagementEntry[]
  accounts: RuntimePluginManagementAccount[]
}> {
  const rows = await deps.pool.query<ManagementRow>(
    `WITH orphan_targets AS (
       SELECT DISTINCT ON (c.provider)
              c.provider AS slug, c.connector_version_id AS version_id,
              v.artifact_hash
         FROM connections c
         JOIN marketplace_skill_versions v ON v.id = c.connector_version_id
        WHERE c.user_id = $1 AND c.revoked_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM marketplace_installs i
             WHERE i.user_id = c.user_id AND i.slug = c.provider
               AND i.uninstalled_at IS NULL
          )
        ORDER BY c.provider, c.created_at DESC, c.id DESC
     ), targets AS (
       SELECT i.slug, i.version_id, i.artifact_hash, TRUE AS installed
         FROM marketplace_installs i
        WHERE i.user_id = $1 AND i.uninstalled_at IS NULL
       UNION ALL
       SELECT slug, version_id, artifact_hash, FALSE AS installed
         FROM orphan_targets
     )
     SELECT t.installed, iv.id::text AS installed_id, iv.version AS installed_version,
            iv.name AS installed_name, iv.description AS installed_description,
            iv.artifact_hash AS installed_artifact_hash,
            t.artifact_hash AS install_artifact_hash,
            t.slug, l.plugin_type, l.state AS listing_state,
            cv.id::text AS latest_id, cv.version AS latest_version,
            cv.name AS latest_name, cv.description AS latest_description
       FROM targets t
       JOIN marketplace_skill_versions iv ON iv.id = t.version_id AND iv.slug = t.slug
       JOIN marketplace_skill_listings l ON l.slug = t.slug
       LEFT JOIN marketplace_skill_versions cv ON cv.id = l.current_approved_version_id
      WHERE l.kind = 'connector'
        AND ($2::text[] IS NULL OR l.slug = ANY($2::text[]))
        AND l.plugin_type IN ('sandboxed-local','managed-browser')
      ORDER BY COALESCE(cv.name, iv.name) ASC, t.slug ASC
      LIMIT 100`,
    [userId, availablePluginSlugs()],
  )
  const versionIds = [
    ...new Set(
      rows.rows
        .flatMap((row) => [row.installed_id, row.latest_id])
        .filter((id): id is string => id !== null && isSafeDbId(id))
        .map(Number),
    ),
  ]
  const verified = await listVerifiedRuntimePluginContracts(versionIds, deps.pool, {
    env: deps.env,
  })
  const runtimeSupportedVersionIds = new Set(
    [...verified.values()]
      .filter((item) => item.pluginType !== 'managed-browser' || deps.supportsManagedRuntime(item))
      .map((item) => String(item.versionId)),
  )
  const catalog = rows.rows
    .filter((row) => isPluginAvailable(row.slug))
    .map((row) => projectManagementCatalogRow(row, verified))
  const bySlug = new Map(catalog.map((item) => [item.slug, item]))
  const accountRows = await queryManagementAccountRows(deps.pool, userId)
  const accounts: RuntimePluginManagementAccount[] = accountRows
    .filter((row) => isPluginAvailable(row.provider))
    .map((row) => {
      const plugin = bySlug.get(row.provider)
      const writeControl = plugin
        ? writeControlFor(
            row.provider,
            plugin.actions.map((action) => ({
              effect: action.readOnly ? ('read' as const) : ('write' as const),
            })),
            row,
          )
        : null
      return {
        id: row.id,
        provider: row.provider,
        pluginType: 'managed-browser',
        displayName: row.display_name || row.provider,
        accountHint: typeof row.meta?.account_hint === 'string' ? row.meta.account_hint : '',
        status: row.status,
        actions: plugin?.actions ?? [],
        versionId: row.connector_version_id,
        executable:
          row.status === 'active' &&
          plugin?.installedCurrent === true &&
          plugin.versionId === row.connector_version_id &&
          runtimeSupportedVersionIds.has(row.connector_version_id),
        writeControl,
      }
    })
  return { catalog, accounts }
}

export async function listRuntimeTargets(
  deps: RuntimeFacadeDeps,
  userId: number,
): Promise<RuntimePluginTargetEntry[]> {
  const catalog = await listRuntimeCatalog(deps, userId)
  const enabledCatalogVersionIds = new Set(catalog.map((item) => item.versionId))
  const localTargets: RuntimePluginTargetEntry[] = catalog
    .filter((item) => item.pluginType === 'sandboxed-local')
    .map((item) => ({
      id: `plugin:${item.versionId}`,
      provider: item.slug,
      pluginType: 'sandboxed-local',
      displayName: item.label,
      accountHint: '',
      status: 'active',
      actions: item.actions,
    }))
  const accounts = await deps.pool.query<ManagedAccountRow>(
    `SELECT c.id::text, c.provider, c.display_name,
            c.connector_version_id::text, c.meta,
            c.plugin_write_enabled, c.plugin_write_disclaimer_version,
            c.plugin_write_disclaimer_accepted_at,
            c.plugin_write_preapproval_enabled,
            c.plugin_write_preapproval_disclaimer_version,
            c.plugin_write_preapproval_accepted_at
       FROM connections c
       JOIN marketplace_skill_versions v ON v.id = c.connector_version_id
       JOIN marketplace_skill_listings l ON l.slug = v.slug
       JOIN marketplace_installs i
         ON i.user_id = c.user_id AND i.slug = c.provider
        AND i.version_id = c.connector_version_id AND i.artifact_hash = v.artifact_hash
        AND i.uninstalled_at IS NULL
      WHERE c.user_id = $1 AND c.revoked_at IS NULL AND c.status = 'active'
        AND l.state = 'active' AND l.plugin_type = 'managed-browser'
        AND l.current_approved_version_id = v.id
      ORDER BY c.created_at DESC`,
    [userId],
  )
  const availableAccounts = accounts.rows.filter((row) => isPluginAvailable(row.provider))
  const verified = await listVerifiedRuntimePluginContracts(
    availableAccounts.map((row) => Number(row.connector_version_id)),
    deps.pool,
    { env: deps.env },
  )
  const managedTargets: RuntimePluginTargetEntry[] = []
  for (const row of availableAccounts) {
    const item = verified.get(Number(row.connector_version_id))
    if (
      !item ||
      !isPluginAvailable(item.slug) ||
      item.pluginType !== 'managed-browser' ||
      !deps.supportsManagedRuntime(item) ||
      (isLiteratureHttpIdentity(item) && !enabledCatalogVersionIds.has(row.connector_version_id))
    ) {
      continue
    }
    const writeControl = writeControlFor(row.provider, item.contract.actions, row)
    managedTargets.push({
      id: row.id,
      provider: row.provider,
      pluginType: 'managed-browser',
      displayName: row.display_name || row.provider,
      accountHint: typeof row.meta?.account_hint === 'string' ? row.meta.account_hint : '',
      status: 'active',
      actions: item.contract.actions
        .filter((action) => action.effect === 'read' || writeControl?.enabled === true)
        .map((action) => actionProjection(action, row.provider)),
      ...(writeControl ? { writeMode: writeModeFor(writeControl) } : {}),
    })
  }
  return [...managedTargets, ...localTargets]
}

/** Inspect the same verified target used by call, without sending an upstream request. */
export async function describeRuntimeAction(
  deps: RuntimeFacadeDeps,
  input: { userId: number; targetId: string; actionId: string },
): Promise<{
  kind: 'describe'
  provider: string
  action: string
  description: string
  readOnly: boolean
  params: Record<string, unknown>
  writeMode?: 'disabled' | 'confirm_each' | 'account_preapproval'
}> {
  const local = /^plugin:(\d{1,16})$/.exec(input.targetId)
  let verified: VerifiedRuntimePluginContract
  let row: PluginAccountRow | undefined
  if (local) {
    if (!isSafeDbId(local[1]!)) throw new PluginRuntimeFacadeError('BAD_REQUEST')
    verified = await loadVerifiedRuntimePluginContract(Number(local[1]), deps.pool, {
      env: deps.env,
    })
    if (verified.pluginType !== 'sandboxed-local' || !deps.localRuntime) {
      throw new PluginRuntimeFacadeError('RUNTIME_UNAVAILABLE')
    }
    await assertRuntimePluginInstallEntitlement(input.userId, verified, deps.pool, {
      requireCurrent: true,
    })
    if ((await deps.pluginEnablement?.disabledSet(input.userId))?.has(verified.slug)) {
      throw new PluginRuntimeFacadeError('PLUGIN_DISABLED')
    }
  } else {
    const target = await deps.loadManagedTarget(input.userId, input.targetId)
    verified = target.verified
    row = target.row
  }
  const action = verified.contract.actions.find((item) => item.id === input.actionId)
  if (!action) throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin action not found')
  const control = row ? writeControlFor(verified.slug, verified.contract.actions, row) : null
  return {
    kind: 'describe',
    provider: verified.slug,
    action: action.id,
    description: actionProjection(action, verified.slug).description,
    readOnly: action.effect === 'read',
    params: action.params,
    ...(control ? { writeMode: writeModeFor(control) } : {}),
  }
}

export async function resolveRuntimeActionEffect(
  deps: RuntimeFacadeDeps,
  input: { userId: number; targetId: string; actionId: string },
): Promise<'read' | 'write'> {
  const local = /^plugin:(\d{1,16})$/.exec(input.targetId)
  if (local) {
    if (!isSafeDbId(local[1]!)) {
      throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin target id is malformed')
    }
    const verified = await loadVerifiedRuntimePluginContract(Number(local[1]), deps.pool, {
      env: deps.env,
    })
    if (verified.pluginType !== 'sandboxed-local') {
      throw new PluginRuntimeFacadeError('TARGET_NOT_FOUND', 'Plugin target subtype mismatch')
    }
    await assertRuntimePluginInstallEntitlement(input.userId, verified, deps.pool, {
      requireCurrent: true,
    })
    if (!verified.contract.actions.some((action) => action.id === input.actionId)) {
      throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin action not found')
    }
    return 'read'
  }
  const { verified } = await deps.loadManagedTarget(input.userId, input.targetId)
  const action = verified.contract.actions.find((candidate) => candidate.id === input.actionId)
  if (!action) throw new PluginRuntimeFacadeError('BAD_REQUEST', 'Plugin action not found')
  return action.effect
}
