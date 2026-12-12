/**
 * OCV5-1155 — Shared L0 configuration governance contracts.
 *
 * Strictly browser-safe: zero `node:*` imports and zero `@sinclair/typebox` imports.
 * Shared across master, egress, container gateway, and web-react admin console.
 */

export type ConfigTier = 'L0' | 'L1' | 'L2'

export type ConfigSensitivity = 'public' | 'internal' | 'secret'

export type ConfigRiskTier = 'T0' | 'T1' | 'T2'

export type ConfigSourceProvenance =
  | 'l0_env_only'
  | 'l0_gate_blocked'
  | 'db_override'
  | 'env_fallback'
  | 'default'

export interface AdminConfigCatalogItem {
  readonly id: string
  readonly envKey?: string
  readonly settingKey?: string
  readonly tier: ConfigTier
  readonly sensitivity: ConfigSensitivity
  readonly riskTier: ConfigRiskTier
  readonly owner: string
  readonly description: string
  readonly domain: string
  /** Always `null` when `sensitivity === 'secret'` or key matches `SENSITIVE_KEY_RE`. */
  readonly effectiveValue: unknown
  /** For L0 secrets, indicates only whether a non-empty value is configured. */
  readonly configured: boolean
  readonly redacted: boolean
  readonly provenance: ConfigSourceProvenance
  readonly updatedAt: string | null
  readonly updatedBy: string | null
  readonly epoch: string
}

export type ConfigRollbackMode = 'previous' | 'default'

export interface ConfigRollbackRequest {
  readonly mode: ConfigRollbackMode
  readonly targetVersion?: number
  readonly reason?: string
}

export type ConfigAffectedScope = 'master' | 'egress' | 'container' | 'browser'

export interface ConfigPreviewResult {
  readonly key: string
  readonly tier: ConfigTier
  readonly riskTier: ConfigRiskTier
  readonly before: unknown
  readonly after: unknown
  readonly provenanceBefore: ConfigSourceProvenance
  readonly provenanceAfter: ConfigSourceProvenance
  readonly affectedScopes: readonly ConfigAffectedScope[]
  readonly warnings: readonly string[]
}

export const RUNTIME_CONFIG_SCHEMA_VERSION = 1 as const

/** Shared by the master's L2 projection and the gateway's offline fallback. */
export const MEMBER_DELEGATIONS_PER_TURN_DEFAULT = 32

export interface RuntimeConfigWirePayload {
  readonly schema_version: typeof RUNTIME_CONFIG_SCHEMA_VERSION
  readonly config_epoch: string
  readonly revision: string
  readonly issued_at: string
  readonly features: Readonly<Record<string, boolean>>
  readonly runtime: Readonly<Record<string, unknown>>
}

/**
 * Fail-closed high-risk key pattern used by ConfigRegistry, admin catalog redaction,
 * and container L2 projection egress guards.
 *
 * Matches all 66 L0 secret/credential/CA/TLS/SSH/HMAC/nonce/ticket keys while
 * avoiding false positives on non-secret L1/L2 operational keys.
 */
export const SENSITIVE_KEY_RE =
  /(secret|token|password|passwd|credential|bearer|authorization|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|plan[_-]?key|kms|jwt|hmac|database[_-]?url|redis[_-]?url|ca[_-]?dir|tls[_-]?key|tls[_-]?cert|ssh[_-]?(?:identity|key|public[_-]?key|private[_-]?key)|key[_-]?file|nonce|ticket[_-]?keys)/i
