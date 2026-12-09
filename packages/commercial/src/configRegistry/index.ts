/**
 * OCV5-1155 — Unified L2 `platform-config` ConfigRegistry entry point.
 *
 * Uses explicit named exports (zero `export *` per `R2-export-star` guardrail).
 */

export {
  configRegistry,
  createConfigRegistry,
  createDefaultConfigRegistry,
} from './registry.js'

export {
  ALL_CONFIG_SPECS,
  DEFAULT_LEGACY_RETIREMENT_STATE,
  DEFAULT_REGISTER_EMAIL_DOMAIN_BLOCKLIST,
  DEFAULT_REMOTE_DRIVER_VERIFICATION_POLICY,
  KNOWN_ENV_KEYS,
  L0_SECRET_ENV_KEYS,
  SYSTEM_SETTING_SPECS,
  identityAgentAliasSchema,
  identityAgentAliasesSchema,
  legacyRemoteTracksRetirementSchema,
  remoteDriverVerificationPolicySchema,
} from './specs.js'

export type { IdentityAgentAlias } from './specs.js'

export { readExplicitConfig, resolveConfigWithLegacy } from './legacyCompat.js'

export { ConfigRegistryInvariantError } from './types.js'

export type {
  ConfigCatalogFilter,
  ConfigChangeEvent,
  ConfigContainerProjection,
  ConfigContainerScope,
  ConfigEnvProvider,
  ConfigKeySpec,
  ConfigOverrideEntry,
  ConfigOverrideTarget,
  ConfigRegistry,
  ConfigRegistryOptions,
  ConfigUiMeta,
  ConfigWriteGuard,
  ConfigWriteGuardContext,
  ProjectedL2Config,
  ResolvedConfig,
} from './types.js'
