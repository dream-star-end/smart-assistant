/**
 * OCV5-1155 / OCV5-1185 — Authoritative ConfigKeySpec catalog aggregator for OpenClaude V5.
 *
 * Layer: L2 (`platform-config`). Zero `db/` or `pg` imports.
 * Sharded into domain modules under `./specs/{l0Secrets,systemSettings,runtimeKnobs,poolAndSchedulers,sitePay}.ts`.
 */

import {
  ADDITIONAL_L0_SECRET_SPECS,
  L0_NON_SECRET_SPECS,
  L0_SECRET_ENV_KEYS,
  L0_SECRET_SPECS,
} from './specs/l0Secrets.js'
import {
  ENUM_REMOTE_DELEGATE_LANE_SELFHOST_POLICIES,
  POOL_AND_SCHEDULER_SPECS,
  type RemoteDelegateLaneSelfhostPolicy,
} from './specs/poolAndSchedulers.js'
import {
  type IdentityAgentAlias,
  RUNTIME_KNOB_L1_SPECS,
  RUNTIME_KNOB_L2_SPECS,
  identityAgentAliasSchema,
  identityAgentAliasesSchema,
} from './specs/runtimeKnobs.js'
import { OCP_RUNTIME_KNOB_SPECS } from './specs/ocpRuntimeKnobs.js'
import { LEGACY_COMMERCIAL_ENV_SPECS } from './specs/legacyCommercialEnvs.js'
import { LEGACY_COMMERCIAL_OPS_ENV_SPECS } from './specs/legacyCommercialOpsEnvs.js'
import { LEGACY_GATEWAY_DELEGATE_ENV_SPECS } from './specs/legacyGatewayDelegateEnvs.js'
import { LEGACY_GATEWAY_ENV_SPECS } from './specs/legacyGatewayEnvs.js'
import { LEGACY_L0_ANCHOR_SPECS, LEGACY_L0_SECRET_SPECS } from './specs/legacyL0Envs.js'
import { SITE_DB_AGENT_SPECS } from './specs/siteDbAgent.js'
import { SITE_PAY_SPECS } from './specs/sitePay.js'
import {
  DEFAULT_LEGACY_RETIREMENT_STATE,
  DEFAULT_REGISTER_EMAIL_DOMAIN_BLOCKLIST,
  DEFAULT_REMOTE_DRIVER_VERIFICATION_POLICY,
  SYSTEM_SETTING_SPECS,
  SYSTEM_SETTING_SPECS_LIST,
  legacyRemoteTracksRetirementSchema,
  remoteDriverVerificationPolicySchema,
} from './specs/systemSettings.js'
import type { ConfigKeySpec } from './types.js'

export {
  DEFAULT_LEGACY_RETIREMENT_STATE,
  DEFAULT_REGISTER_EMAIL_DOMAIN_BLOCKLIST,
  DEFAULT_REMOTE_DRIVER_VERIFICATION_POLICY,
  ENUM_REMOTE_DELEGATE_LANE_SELFHOST_POLICIES,
  L0_SECRET_ENV_KEYS,
  SYSTEM_SETTING_SPECS,
  identityAgentAliasSchema,
  identityAgentAliasesSchema,
  legacyRemoteTracksRetirementSchema,
  remoteDriverVerificationPolicySchema,
}
export type { IdentityAgentAlias, RemoteDelegateLaneSelfhostPolicy }

export const ALL_CONFIG_SPECS: readonly ConfigKeySpec<any>[] = Object.freeze([
  ...L0_SECRET_SPECS,
  ...ADDITIONAL_L0_SECRET_SPECS,
  ...L0_NON_SECRET_SPECS,
  ...SYSTEM_SETTING_SPECS_LIST,
  ...RUNTIME_KNOB_L1_SPECS,
  ...RUNTIME_KNOB_L2_SPECS,
  ...OCP_RUNTIME_KNOB_SPECS,
  ...POOL_AND_SCHEDULER_SPECS,
  ...SITE_DB_AGENT_SPECS,
  ...SITE_PAY_SPECS,
  ...LEGACY_L0_SECRET_SPECS,
  ...LEGACY_L0_ANCHOR_SPECS,
  ...LEGACY_COMMERCIAL_ENV_SPECS,
  ...LEGACY_COMMERCIAL_OPS_ENV_SPECS,
  ...LEGACY_GATEWAY_ENV_SPECS,
  ...LEGACY_GATEWAY_DELEGATE_ENV_SPECS,
])

/**
 * Complete set of env keys registered in ConfigRegistry (including L0 gates and
 * browser legacy aliases), consumed directly by `scripts/check-config-registry.ts`.
 */
export const KNOWN_ENV_KEYS: ReadonlySet<string> = new Set([
  ...ALL_CONFIG_SPECS.flatMap((spec) => {
    const keys: string[] = []
    if (spec.envKey) keys.push(spec.envKey)
    if (spec.l0GateEnvKey) keys.push(spec.l0GateEnvKey)
    return keys
  }),
  'VITE_TASKBOARD_ENABLED',
  'NODE_TEST_CONTEXT',
  'TEST_DATABASE_URL',
  // Per-process public verification key for an isolated Codex hook, never
  // a deploy setting, credential or switch that can grant delegation.
  'OC_CODEX_ADMISSION_PUBLIC',
  // RemoteToolHost → native Bash → oc-memory delegate-wait. Process-local
  // deadlines, not hot settings; the CLI uses them only to shorten a wait.
  'OC_CC5_TOOL_CALL_TIMEOUT_MS',
  'BASH_DEFAULT_TIMEOUT_MS',
  // Isolated Agent → host release bridge is an explicit operator gate; the
  // UID allowlist is intentionally registered so config-registry audits do not
  // treat the bridge's fail-closed control as an accidental process knob.
  'OC_V5_RELEASE_BRIDGE_ENABLED',
  'OC_V5_RELEASE_BRIDGE_ALLOWED_UIDS',
])
