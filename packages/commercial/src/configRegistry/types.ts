/**
 * OCV5-1155 — Core types for L2 `platform-config` ConfigRegistry.
 *
 * Layer: L2 (`platform-config`, scope: `master`, `egress`).
 * Strictly zero `db/` or `pg` imports (prevents同层 DAG cycle with `platform-pg`).
 */

import type { z } from 'zod'
import type {
  AdminConfigCatalogItem,
  ConfigRiskTier,
  ConfigSensitivity,
  ConfigSourceProvenance,
  ConfigTier,
} from '@openclaude/protocol'

export interface ConfigContainerScope {
  readonly uid: string
  readonly role: 'user' | 'admin'
}

export interface ConfigContainerProjection<T = unknown> {
  readonly wireKey: string
  readonly surface: 'features' | 'runtime'
  /**
   * Optional per-container projection filter. Must NEVER leak cross-tenant allowlists
   * or other users' identifiers — compute only the value scoped to `scope.uid`/`scope.role`.
   */
  readonly projectForUser?: (value: T, scope: ConfigContainerScope) => unknown
}

export interface ConfigUiMeta {
  readonly kind: 'boolean' | 'number' | 'enum' | 'string' | 'string_array' | 'model' | 'json'
  readonly enumValues?: readonly string[]
  readonly min?: number
  readonly max?: number
}

export interface ConfigKeySpec<T = unknown> {
  readonly id: string
  readonly tier: ConfigTier
  readonly sensitivity: ConfigSensitivity
  readonly riskTier: ConfigRiskTier
  readonly owner: string
  readonly domain: string
  readonly description: string
  /** Environment variable name (required for L0; optional env fallback for L1/L2). */
  readonly envKey?: string
  /**
   * Backing `system_settings.key` for L1/L2 keys.
   * Hard invariant: MUST be `undefined` whenever `tier === 'L0'` or `sensitivity === 'secret'`
   * or key matches `SENSITIVE_KEY_RE`.
   */
  readonly settingKey?: string
  /**
   * Optional L0 fail-closed gate env key (e.g. `OC_DESKTOP_VIRTUAL_CONTAINER`).
   * Unless `env[l0GateEnvKey] === '1'`, evaluation short-circuits to `defaultValue` with
   * provenance `'l0_gate_blocked'`.
   */
  readonly l0GateEnvKey?: string
  /** Parses a raw env string into typed value `T` (`undefined` means unset / fallback). */
  readonly parseEnv?: (raw: string | undefined) => T | undefined
  /** Strict runtime Zod validation schema (used for DB overrides & admin writes). */
  readonly schema: z.ZodType<T>
  /** Fallback default value (may be `undefined` for optional L0 secrets/paths). */
  readonly defaultValue: T
  /** Optional custom redactor for non-secret internal keys; secrets are always forced to `null`. */
  readonly redact?: (value: T) => unknown
  /** L2-only container projection metadata for `/internal/v3/runtime-config`. */
  readonly containerProjection?: ConfigContainerProjection<T>
  /** Optional Admin UI form metadata. */
  readonly uiMeta?: ConfigUiMeta
}

export interface ResolvedConfig<T = unknown> {
  readonly value: T
  readonly provenance: ConfigSourceProvenance
  readonly epoch: bigint
  readonly updatedAt: string | null
  readonly updatedBy: string | null
}

export type ConfigChangeEvent<T = unknown> = {
  readonly id: string
  readonly before: ResolvedConfig<T>
  readonly after: ResolvedConfig<T>
  readonly epoch: bigint
}

export interface ConfigOverrideEntry {
  readonly value: unknown
  readonly updatedAt: string
  readonly updatedBy: string | null
}

export interface ConfigOverrideTarget {
  readonly id: string
  readonly settingKey: string
  readonly tier: ConfigTier
  readonly riskTier: ConfigRiskTier
  readonly envKey?: string
}

export interface ConfigWriteGuardContext {
  readonly target: ConfigOverrideTarget
  readonly adminId: bigint | number | string
  readonly beforeValue: unknown
  readonly afterValue: unknown
  readonly mode: 'set' | 'rollback_previous' | 'rollback_default'
  readonly reason?: string | null
  readonly changeTicket?: string | null
  readonly ip?: string | null
}

export type ConfigWriteGuard = (ctx: ConfigWriteGuardContext) => void | Promise<void>

export interface ConfigCatalogFilter {
  readonly tier?: ConfigTier
  readonly domain?: string
  readonly q?: string
}

export interface ProjectedL2Config {
  readonly epoch: string
  readonly revision: string
  readonly features: Record<string, boolean>
  readonly runtime: Record<string, unknown>
}

export type ConfigEnvProvider = () => Readonly<Record<string, string | undefined>>

export interface ConfigRegistryOptions {
  readonly envProvider?: ConfigEnvProvider
  readonly onListenerError?: (id: string, err: unknown) => void
}

export class ConfigRegistryInvariantError extends Error {
  readonly specId: string
  readonly code: string

  constructor(specId: string, code: string, message: string) {
    super(`[ConfigRegistry:${code}] ${specId}: ${message}`)
    this.name = 'ConfigRegistryInvariantError'
    this.specId = specId
    this.code = code
  }
}

export interface ConfigRegistry {
  /** Register a key spec while enforcing fail-closed L0/secret/projection invariants. */
  register<T>(spec: ConfigKeySpec<T>): void
  /** Synchronous hot read: L0 strictly reads env; L1/L2 use L0 gate -> DB override -> env -> default. */
  get<T = unknown>(id: string): T
  /** Resolve a key with full provenance, epoch, and audit metadata. */
  resolve<T = unknown>(id: string): ResolvedConfig<T>
  /** Convenience hot read addressed by `system_settings.key`. */
  getBySettingKey<T = unknown>(settingKey: string): T
  /** Resolve addressed by `system_settings.key`. */
  resolveBySettingKey<T = unknown>(settingKey: string): ResolvedConfig<T>
  /** Inspect a registered spec by canonical `id`. */
  getSpec(id: string): ConfigKeySpec | undefined
  /** Inspect a registered spec by `settingKey`. */
  getSpecBySettingKey(settingKey: string): ConfigKeySpec | undefined
  /** Check whether a `system_settings.key` is registered and writable. */
  hasSettingKey(settingKey: string): boolean
  /** Return all registered specs in registration order. */
  listSpecs(): readonly ConfigKeySpec[]
  /** Current applied DB sync epoch (`0n` before first snapshot). */
  getEpoch(): bigint
  /** Atomically replace the DB override snapshot and dispatch diff-based `onChange` notifications. */
  applyDbSnapshot(overrides: ReadonlyMap<string, ConfigOverrideEntry>, epoch: bigint): void
  /** Subscribe to effective value changes for a given key `id`. Returns an unsubscribe function. */
  onChange<T = unknown>(id: string, listener: (ev: ConfigChangeEvent<T>) => void): () => void
  /** Export the redacted read-only Admin catalog (secrets always yield `effectiveValue: null`). */
  listCatalog(filter?: ConfigCatalogFilter): readonly AdminConfigCatalogItem[]
  /**
   * Project strictly allowlisted non-secret L2 keys for an authenticated container identity.
   * Performs double-whitelist & egress `SENSITIVE_KEY_RE` fail-closed assertions.
   */
  projectL2ForContainer(scope: ConfigContainerScope): ProjectedL2Config
}
