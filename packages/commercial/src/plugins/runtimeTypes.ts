// Shared public types, errors, internal dependency contracts, and leaf helpers for PluginRuntimeFacade.

import type { Pool } from 'pg'

import type { PluginLeaseRedis } from './accountLease.js'
import type { PluginAccountRow } from './accounts.js'
import type { ManagedBrowserRuntime } from './browserRuntime.js'
import type { PluginEnablement } from './enablement.js'
import type { KnowledgePlanetMediaDeps } from './knowledgePlanetMedia.js'
import type { JieyouAccountState } from './literatureDb/accountState.js'
import type { LiteratureCredentials } from './literatureDb/credentials.js'
import type { LiteratureHttpReadExecutor } from './literatureDb/httpExecutor.js'
import type { VerifiedLocalPluginRuntime } from './localRuntime.js'
import type { VerifiedRuntimePluginContract } from './review.js'
import type { ManagedPluginWriteDailyCapPolicy } from './writeDailyCap.js'
import { managedPluginWritePolicy, managedPluginWritePreapprovalPolicy } from './writePolicy.js'

export class PluginRuntimeFacadeError extends Error {
  readonly code:
    | 'TARGET_NOT_FOUND'
    | 'RUNTIME_UNAVAILABLE'
    | 'RUNTIME_BUSY'
    | 'RELINK_REQUIRED'
    | 'BAD_REQUEST'
    | 'TARGET_STALE'
    | 'WRITE_DISABLED'
    | 'WRITE_REQUIRES_CONFIRMATION'
    | 'PLUGIN_DISABLED'

  constructor(code: PluginRuntimeFacadeError['code'], message: string = code) {
    super(message)
    this.name = 'PluginRuntimeFacadeError'
    this.code = code
  }
}

export interface RuntimePluginCatalogEntry {
  versionId: string
  slug: string
  pluginType: 'sandboxed-local' | 'managed-browser'
  label: string
  description: string
  accountMode: 'none' | 'required'
  actions: Array<{ id: string; description: string; readOnly: boolean }>
}

export interface RuntimePluginWriteControl {
  available: boolean
  enabled: boolean
  disclaimerVersion: number
  acceptedVersion: number | null
  acceptedAt: string | null
  disclaimerText: string
  preapproval: {
    available: boolean
    enabled: boolean
    disclaimerVersion: number | null
    acceptedVersion: number | null
    acceptedAt: string | null
    disclaimerText: string | null
  }
}

export interface RuntimePluginManagementEntry extends RuntimePluginCatalogEntry {
  installed: boolean
  installedVersion: string
  latestVersionId: string | null
  latestVersion: string | null
  installedCurrent: boolean
  updateAvailable: boolean
  available: boolean
}

export interface RuntimePluginTargetEntry {
  id: string
  provider: string
  pluginType: 'sandboxed-local' | 'managed-browser'
  displayName: string
  accountHint: string
  status: 'active'
  actions: Array<{ id: string; description: string; readOnly: boolean }>
  /** Managed-browser write gate projected for the Agent CLI; omitted for local Plugins. */
  writeMode?: 'disabled' | 'confirm_each' | 'account_preapproval'
}

export interface RuntimePluginManagementAccount extends Omit<RuntimePluginTargetEntry, 'status'> {
  status: 'active' | 'error'
  versionId: string
  executable: boolean
  writeControl: RuntimePluginWriteControl | null
}

export type KnowledgePlanetAutomationExecution =
  | { kind: 'result'; result: unknown }
  | { kind: 'deferred'; errorCode: 'AUTOMATION_DISPATCH_BUSY' }
  | { kind: 'not_dispatched'; errorCode: string }
  | { kind: 'failed'; errorCode: string }
  | { kind: 'unknown'; errorCode: string }

export type ManagedBrowserVerifiedContract = Extract<
  VerifiedRuntimePluginContract,
  { pluginType: 'managed-browser' }
>

export interface WriteControlColumns {
  plugin_write_enabled: boolean
  plugin_write_disclaimer_version: number | null
  plugin_write_disclaimer_accepted_at: Date | null
  plugin_write_preapproval_enabled: boolean
  plugin_write_preapproval_disclaimer_version: number | null
  plugin_write_preapproval_accepted_at: Date | null
}

export interface RuntimeFacadeDeps {
  readonly pool: Pool
  readonly browser: ManagedBrowserRuntime
  readonly redis?: PluginLeaseRedis | null
  readonly localRuntime?: VerifiedLocalPluginRuntime
  readonly env?: NodeJS.ProcessEnv
  readonly knowledgePlanetMedia?: KnowledgePlanetMediaDeps
  readonly pluginEnablement?: PluginEnablement
  readonly literatureHttp?: LiteratureHttpReadExecutor
  readonly writeDailyCapPolicy?: (slug: string) => ManagedPluginWriteDailyCapPolicy | null
  readonly now?: () => number
  readonly literatureRelogin?: (input: {
    userId: number
    accountId: string
    credentials: LiteratureCredentials
    signal: AbortSignal
  }) => Promise<{ storageState: JieyouAccountState; verifiedAt: number }>
  supportsManagedRuntime(verified: ManagedBrowserVerifiedContract): boolean
  loadManagedTarget(
    userId: number,
    targetId: string,
    opts?: { includeError?: boolean },
  ): Promise<{ row: PluginAccountRow; verified: ManagedBrowserVerifiedContract }>
  call(input: {
    userId: number
    targetId: string
    actionId: string
    params: Record<string, unknown>
  }): Promise<unknown>
}

export function isSafeDbId(value: string): boolean {
  if (!/^\d{1,16}$/.test(value)) return false
  const numeric = Number(value)
  return Number.isSafeInteger(numeric) && numeric > 0
}

const LITERATURE_ACTION_DESCRIPTIONS: Readonly<Record<string, string>> = {
  search:
    '检索已授权文献数据库，返回有界结果与私有文献编号（documentId 有效期 24 小时；过期或报 DOCUMENT_EXPIRED 时请先重新 search 获取新编号）。',
  download:
    '下载本账号检索结果中的一篇文献，返回平台文件编号（documentId 有效期 24 小时，过期请先重新 search；下载多篇或遇 RATE_LIMITED 时请一篇一篇下，每篇隔 20-30 秒）。PDF 暂存约 30 分钟，请提醒用户及时保存；报 LITERATURE_ARTIFACT_CAPACITY 时先让用户保存已就绪的 PDF，报 LITERATURE_NO_ACCESS 时换一篇（账号无需重绑）。',
}

export function actionProjection(
  action: { id: string; description: string; effect: 'read' | 'write' },
  slug?: string,
) {
  return {
    id: action.id,
    description:
      slug === 'literature-db'
        ? (LITERATURE_ACTION_DESCRIPTIONS[action.id] ?? action.description)
        : action.description,
    readOnly: action.effect === 'read',
  }
}

export function writeControlFor(
  slug: string,
  actions: readonly { effect: 'read' | 'write' }[],
  row: WriteControlColumns,
): RuntimePluginWriteControl | null {
  if (!actions.some((action) => action.effect === 'write')) return null
  const policy = managedPluginWritePolicy(slug)
  if (!policy) return null
  const enabled =
    row.plugin_write_enabled === true &&
    row.plugin_write_disclaimer_version === policy.version &&
    row.plugin_write_disclaimer_accepted_at instanceof Date
  const preapprovalPolicy = managedPluginWritePreapprovalPolicy(slug)
  const preapprovalEnabled =
    enabled &&
    preapprovalPolicy !== null &&
    row.plugin_write_preapproval_enabled === true &&
    row.plugin_write_preapproval_disclaimer_version === preapprovalPolicy.version &&
    row.plugin_write_preapproval_accepted_at instanceof Date
  return {
    available: true,
    enabled,
    disclaimerVersion: policy.version,
    acceptedVersion: row.plugin_write_disclaimer_version,
    acceptedAt: row.plugin_write_disclaimer_accepted_at?.toISOString() ?? null,
    disclaimerText: policy.disclaimerText,
    preapproval: {
      available: preapprovalPolicy !== null,
      enabled: preapprovalEnabled,
      disclaimerVersion: preapprovalPolicy?.version ?? null,
      acceptedVersion: row.plugin_write_preapproval_disclaimer_version,
      acceptedAt: row.plugin_write_preapproval_accepted_at?.toISOString() ?? null,
      disclaimerText: preapprovalPolicy?.disclaimerText ?? null,
    },
  }
}

export function writeModeFor(
  control: RuntimePluginWriteControl,
): 'disabled' | 'confirm_each' | 'account_preapproval' {
  if (!control.enabled) return 'disabled'
  return control.preapproval.enabled ? 'account_preapproval' : 'confirm_each'
}

export function stablePluginErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'INTERNAL'
}
