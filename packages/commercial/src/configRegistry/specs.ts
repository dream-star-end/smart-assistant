/**
 * OCV5-1155 — Authoritative ConfigKeySpec catalog for OpenClaude V5.
 *
 * Layer: L2 (`platform-config`). Zero `db/` or `pg` imports.
 *
 * Covers:
 * - All 66 L0 secret / credential / CA / TLS / SSH / HMAC / key-file keys (inventory-full.md §2.1)
 * - Core non-secret L0 cold-boot anchors, security floors, bind/topology, container identity & paths (§2.2)
 * - All 28 `system_settings` keys (26 existing `KEY_SCHEMAS` + 2 newly registered remote-pool keys)
 * - All 16 Wave 1 high-pain control-plane env keys
 * - Wave 2 key L1 operational knobs (provider health 8 thresholds + gate/scheduler + Muse/Studio/Sites/Voice/Pool + ClawHub)
 * - Wave 3 L2 cross-process keys (6 UI features + 18 delegate knobs + workspace/observability/swarm/advisor/action-policy/per-uid)
 */

import { z } from 'zod'
import { PLATFORM_REASONING_EFFORTS } from '@openclaude/protocol'
import { PLATFORM_DEFAULT_MODEL } from '../platformDefaults.js'
import type { ConfigKeySpec } from './types.js'

// ─── Env parsers ──────────────────────────────────────────────────────────────

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (v === '') return undefined
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return undefined
}

function parseStrictOneEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  return raw.trim() === '1'
}

function parseInvertedBoolEnv(raw: string | undefined): boolean | undefined {
  const b = parseBoolEnv(raw)
  return b === undefined ? undefined : !b
}

function parseIntEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw.trim())
  return Number.isSafeInteger(n) ? n : undefined
}

function parseFloatEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw.trim())
  return Number.isFinite(n) ? n : undefined
}

function parseStringEnv(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseLogLevelEnv(
  raw: string | undefined,
): 'env' | 'trace' | 'debug' | 'info' | 'warn' | 'error' | undefined {
  const v = raw?.trim().toLowerCase()
  if (v === 'trace' || v === 'debug' || v === 'info' || v === 'warn' || v === 'error') {
    return v
  }
  return undefined
}

function parseConcreteLogLevelEnv(
  raw: string | undefined,
): 'trace' | 'debug' | 'info' | 'warn' | 'error' | undefined {
  const v = raw?.trim().toLowerCase()
  if (v === 'trace' || v === 'debug' || v === 'info' || v === 'warn' || v === 'error') {
    return v
  }
  return undefined
}

const ADVISOR_OPEN_ENGINE_SET = new Set<string>(['codex', 'antigravity'])

function parseAdvisorOpenEnginesEnv(
  raw: string | undefined,
): ('codex' | 'antigravity')[] | undefined {
  if (typeof raw !== 'string') return undefined
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0 || parts.some((p) => !ADVISOR_OPEN_ENGINE_SET.has(p))) {
    return undefined
  }
  return [...new Set(parts)] as ('codex' | 'antigravity')[]
}

const UID_RE = /^[1-9][0-9]{0,18}$/

const perUidPolicySchema = z.object({
  enabled: z.boolean(),
  allowedUids: z.array(z.string().trim().regex(UID_RE)).max(10_000),
})

type PerUidPolicy = z.infer<typeof perUidPolicySchema>

function parsePerUidBoolEnv(raw: string | undefined): PerUidPolicy | undefined {
  const b = parseBoolEnv(raw)
  if (b === undefined) return undefined
  return { enabled: b, allowedUids: [] }
}

// ─── Shared defaults & schemas ────────────────────────────────────────────────

export const DEFAULT_REGISTER_EMAIL_DOMAIN_BLOCKLIST: readonly string[] = Object.freeze([
  '10minutemail.com',
  '10minutemail.net',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamail.de',
  'guerrillamail.biz',
  'sharklasers.com',
  'mailinator.com',
  'temp-mail.org',
  'tempmail.com',
  'yopmail.com',
  'maildrop.cc',
  'trashmail.com',
  'mintemail.com',
  'mohmal.com',
  'emailondeck.com',
  'fakeinbox.com',
  'getairmail.com',
  'spambox.us',
  'dropmail.me',
  'mailcatch.com',
  'nada.email',
  'mailnesia.com',
  'discard.email',
  'fakermail.com',
  'throwawaymail.com',
  'dispostable.com',
  'fakemailgenerator.com',
  'tmpmail.org',
])

export const legacyRemoteTracksRetirementSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().min(0),
  enforced: z.boolean(),
  sealedAt: z.string().min(1).nullable(),
  unsealedAt: z.string().min(1).nullable(),
  updatedAt: z.string().min(1).nullable(),
})

export const DEFAULT_LEGACY_RETIREMENT_STATE = Object.freeze({
  version: 1 as const,
  revision: 0,
  enforced: false,
  sealedAt: null,
  unsealedAt: null,
  updatedAt: null,
})

const authorizedVerificationProfileBindingSchema = z.object({
  profileId: z.string().min(1),
  driverId: z.string().min(1),
  accountFingerprint: z.string().nullable(),
  authEpoch: z.string().nullable(),
  policySha256: z.string().regex(/^[a-f0-9]{64}$/),
  authorizedByUid: z.number().int(),
  authorizedAt: z.string().min(1),
})

export const remoteDriverVerificationPolicySchema = z
  .object({
    version: z.literal(1),
    uid: z.literal(3),
    autoVerifyEnabled: z.boolean(),
    effort: z.literal('low'),
    maxPaidTurnsPerRun: z.number().int().min(1).max(200),
    maxCreditsPerRun: z.number().int().min(1).max(100_000),
    maxCreditsPerDay: z.number().int().min(1).max(1_000_000),
    maxRunsPerDay: z.number().int().min(1).max(200),
    perTurnReservationCredits: z.number().int().min(1).max(100_000),
    perTurnMaxOverrunCredits: z.number().int().min(0).max(100_000),
    allowedCanonicalModels: z.record(z.string().min(1), z.string().min(1)),
    authorizedProfiles: z.record(z.string().min(1), authorizedVerificationProfileBindingSchema),
  })
  .superRefine((policy, ctx) => {
    if (policy.maxCreditsPerDay < policy.maxCreditsPerRun) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxCreditsPerDay'],
        message: 'maxCreditsPerDay must be >= maxCreditsPerRun',
      })
    }
    if (policy.perTurnReservationCredits > policy.maxCreditsPerRun) {
      ctx.addIssue({
        code: 'custom',
        path: ['perTurnReservationCredits'],
        message: 'perTurnReservationCredits must be <= maxCreditsPerRun',
      })
    }
    if (policy.perTurnMaxOverrunCredits > Math.max(0, policy.maxCreditsPerRun - 1)) {
      ctx.addIssue({
        code: 'custom',
        path: ['perTurnMaxOverrunCredits'],
        message: 'perTurnMaxOverrunCredits must be < maxCreditsPerRun',
      })
    }
    for (const [k, binding] of Object.entries(policy.authorizedProfiles)) {
      if (binding.profileId !== k) {
        ctx.addIssue({
          code: 'custom',
          path: ['authorizedProfiles', k, 'profileId'],
          message: 'binding.profileId must match map key',
        })
      }
    }
  })

export const DEFAULT_REMOTE_DRIVER_VERIFICATION_POLICY = Object.freeze({
  version: 1 as const,
  uid: 3 as const,
  autoVerifyEnabled: true,
  effort: 'low' as const,
  maxPaidTurnsPerRun: 16,
  maxCreditsPerRun: 500,
  maxCreditsPerDay: 2000,
  maxRunsPerDay: 6,
  perTurnReservationCredits: 20,
  perTurnMaxOverrunCredits: 20,
  allowedCanonicalModels: {
    codex: 'gpt-6-luna-remote',
    // oc-model-chore: remote-driver verification probe model (mirrors verificationBudget.ts)
    cc: 'claude-haiku-5-5-remote',
  },
  authorizedProfiles: {} as Record<
    string,
    z.infer<typeof authorizedVerificationProfileBindingSchema>
  >,
})

// ─── Helpers for concise spec definitions ─────────────────────────────────────

const optionalStringSchema = z.string().optional()

function l0SecretSpec(
  envKey: string,
  domain: string,
  owner: string,
  description: string,
): ConfigKeySpec<string | undefined> {
  return {
    id: envKey,
    envKey,
    tier: 'L0',
    sensitivity: 'secret',
    riskTier: 'T2',
    owner,
    domain,
    description,
    parseEnv: parseStringEnv,
    schema: optionalStringSchema,
    defaultValue: undefined,
  }
}

function l0AnchorSpec(
  envKey: string,
  domain: string,
  owner: string,
  description: string,
  riskTier: 'T0' | 'T1' | 'T2' = 'T1',
): ConfigKeySpec<string | undefined> {
  return {
    id: envKey,
    envKey,
    tier: 'L0',
    sensitivity: 'internal',
    riskTier,
    owner,
    domain,
    description,
    parseEnv: parseStringEnv,
    schema: optionalStringSchema,
    defaultValue: undefined,
  }
}

function l1BoolSpec(opts: {
  id: string
  envKey?: string
  domain: string
  owner: string
  description: string
  defaultValue: boolean
  riskTier?: 'T0' | 'T1' | 'T2'
  parseEnv?: (raw: string | undefined) => boolean | undefined
  l0GateEnvKey?: string
}): ConfigKeySpec<boolean> {
  return {
    id: opts.id,
    settingKey: opts.id,
    envKey: opts.envKey,
    l0GateEnvKey: opts.l0GateEnvKey,
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: opts.riskTier ?? 'T1',
    owner: opts.owner,
    domain: opts.domain,
    description: opts.description,
    parseEnv: opts.parseEnv ?? parseBoolEnv,
    schema: z.boolean(),
    defaultValue: opts.defaultValue,
    uiMeta: { kind: 'boolean' },
  }
}

function l1IntSpec(opts: {
  id: string
  envKey?: string
  domain: string
  owner: string
  description: string
  min: number
  max: number
  defaultValue: number
  riskTier?: 'T0' | 'T1' | 'T2'
}): ConfigKeySpec<number> {
  return {
    id: opts.id,
    settingKey: opts.id,
    envKey: opts.envKey,
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: opts.riskTier ?? 'T1',
    owner: opts.owner,
    domain: opts.domain,
    description: opts.description,
    parseEnv: parseIntEnv,
    schema: z.number().int().min(opts.min).max(opts.max),
    defaultValue: opts.defaultValue,
    uiMeta: { kind: 'number', min: opts.min, max: opts.max },
  }
}

function l1NumberSpec(opts: {
  id: string
  envKey?: string
  domain: string
  owner: string
  description: string
  min: number
  max: number
  defaultValue: number
  riskTier?: 'T0' | 'T1' | 'T2'
}): ConfigKeySpec<number> {
  return {
    id: opts.id,
    settingKey: opts.id,
    envKey: opts.envKey,
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: opts.riskTier ?? 'T1',
    owner: opts.owner,
    domain: opts.domain,
    description: opts.description,
    parseEnv: parseFloatEnv,
    schema: z.number().min(opts.min).max(opts.max),
    defaultValue: opts.defaultValue,
    uiMeta: { kind: 'number', min: opts.min, max: opts.max },
  }
}

function l2FeatureSpec(opts: {
  id: string
  envKey: string
  wireKey: string
  description: string
  defaultValue: boolean
  parseEnv?: (raw: string | undefined) => boolean | undefined
}): ConfigKeySpec<boolean> {
  return {
    id: opts.id,
    settingKey: opts.id,
    envKey: opts.envKey,
    tier: 'L2',
    sensitivity: 'public',
    riskTier: 'T0',
    owner: 'platform-config',
    domain: 'Web/Features',
    description: opts.description,
    parseEnv: opts.parseEnv ?? parseBoolEnv,
    schema: z.boolean(),
    defaultValue: opts.defaultValue,
    containerProjection: {
      wireKey: opts.wireKey,
      surface: 'features',
    },
    uiMeta: { kind: 'boolean' },
  }
}

function l2RuntimeBoolSpec(opts: {
  id: string
  envKey: string
  domain: string
  owner: string
  description: string
  defaultValue: boolean
  riskTier?: 'T0' | 'T1' | 'T2'
}): ConfigKeySpec<boolean> {
  return {
    id: opts.id,
    settingKey: opts.id,
    envKey: opts.envKey,
    tier: 'L2',
    sensitivity: 'internal',
    riskTier: opts.riskTier ?? 'T1',
    owner: opts.owner,
    domain: opts.domain,
    description: opts.description,
    parseEnv: parseBoolEnv,
    schema: z.boolean(),
    defaultValue: opts.defaultValue,
    containerProjection: {
      wireKey: opts.envKey,
      surface: 'runtime',
    },
    uiMeta: { kind: 'boolean' },
  }
}

function l2RuntimeIntSpec(opts: {
  id: string
  envKey: string
  domain: string
  owner: string
  description: string
  min: number
  max: number
  defaultValue: number
  riskTier?: 'T0' | 'T1' | 'T2'
}): ConfigKeySpec<number> {
  return {
    id: opts.id,
    settingKey: opts.id,
    envKey: opts.envKey,
    tier: 'L2',
    sensitivity: 'internal',
    riskTier: opts.riskTier ?? 'T1',
    owner: opts.owner,
    domain: opts.domain,
    description: opts.description,
    parseEnv: parseIntEnv,
    schema: z.number().int().min(opts.min).max(opts.max),
    defaultValue: opts.defaultValue,
    containerProjection: {
      wireKey: opts.envKey,
      surface: 'runtime',
    },
    uiMeta: { kind: 'number', min: opts.min, max: opts.max },
  }
}

// ─── 1. All 66 L0 Secret Keys (inventory-full.md §2.1) ───────────────────────

const L0_SECRET_SPECS: readonly ConfigKeySpec<string | undefined>[] = [
  l0SecretSpec('ALERT_TG_BOT_TOKEN', 'Auth/Security/Secrets', 'admin-ops', 'Telegram alert bot token'),
  l0SecretSpec('ANTHROPIC_API_KEY', 'Auth/Security/Secrets', 'gateway-engines', 'Anthropic API key'),
  l0SecretSpec('ANTHROPIC_AUTH_TOKEN', 'Auth/Security/Secrets', 'app-container', 'Container-injected Anthropic proxy bearer token'),
  l0SecretSpec('ARK_AGENT_PLAN_KEY', 'Auth/Security/Secrets', 'adapters-providers', 'Volcengine Ark Agent Plan API key'),
  l0SecretSpec('ARK_CODING_PLAN_KEY', 'Auth/Security/Secrets', 'adapters-providers', 'Volcengine Ark Coding Plan API key'),
  l0SecretSpec('BAILIAN_TOKEN_PLAN_KEY', 'Auth/Security/Secrets', 'adapters-providers', 'Alibaba Bailian Token Plan API key'),
  l0SecretSpec('COMMERCIAL_JWT_SECRET', 'Auth/Security/Secrets', 'platform-auth-crypto', 'Commercial JWT signing secret (>=32 chars)'),
  l0SecretSpec('COMMERCIAL_METRICS_BEARER', 'Auth/Security/Secrets', 'admin-ops', 'Admin metrics endpoint bearer token'),
  l0SecretSpec('DASHSCOPE_API_KEY', 'Auth/Security/Secrets', 'storage', 'DashScope embedding API key'),
  l0SecretSpec('DATABASE_URL', 'Infra/Boot', 'platform-pg', 'Primary PostgreSQL connection string with credentials'),
  l0SecretSpec('DEEPGRAM_API_KEY', 'Auth/Security/Secrets', 'interface-ws', 'Deepgram streaming ASR API key'),
  l0SecretSpec('DEEPSEEK_API_KEY', 'Auth/Security/Secrets', 'adapters-providers', 'DeepSeek upstream API key'),
  l0SecretSpec('EMBEDDING_API_KEY', 'Auth/Security/Secrets', 'app-container', 'Container core-memory embedding API key'),
  l0SecretSpec('GITHUB_OAUTH_CLIENT_SECRET', 'Auth/Security/Secrets', 'identity', 'GitHub OAuth application client secret'),
  l0SecretSpec('GOOGLE_APPLICATION_CREDENTIALS', 'Auth/Security/Secrets', 'app-jobs', 'GCS service account credentials file path'),
  l0SecretSpec('HUPIJIAO_APP_SECRET', 'Auth/Security/Secrets', 'payment', 'Hupijiao payment gateway app secret'),
  l0SecretSpec('JWT_SECRET', 'Auth/Security/Secrets', 'platform-auth-crypto', 'Fallback JWT signing secret (>=32 chars)'),
  l0SecretSpec('LINUXDO_CLIENT_SECRET', 'Auth/Security/Secrets', 'identity', 'Linux.do OAuth client secret'),
  l0SecretSpec('MEDIA_GENERATION_WORKER_TOKEN', 'Auth/Security/Secrets', 'media', 'Media generation worker bearer token'),
  l0SecretSpec('MINIMAX_MEDIA_KEY_FILE', 'Connector/Site/Literature', 'adapters-providers', 'Root-only 0600 MiniMax media key file path'),
  l0SecretSpec('MINIMAX_TOKEN_PLAN_KEY', 'Auth/Security/Secrets', 'adapters-providers', 'MiniMax Token Plan API key'),
  l0SecretSpec('MODEL_AUTHORITY_DEPLOY_DATABASE_URL', 'Infra/Boot', 'platform-pg', 'Model authority deploy PostgreSQL connection string'),
  l0SecretSpec('MODEL_CATALOG_ADMIN_DATABASE_URL', 'Infra/Boot', 'platform-pg', 'Model catalog admin PostgreSQL connection string'),
  l0SecretSpec('MOONSHOT_CODING_PLAN_KEY', 'Auth/Security/Secrets', 'adapters-providers', 'Moonshot Kimi Coding Plan API key'),
  l0SecretSpec('OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET', 'Auth/Security/Secrets', 'accounts', 'Antigravity Google OAuth client secret'),
  l0SecretSpec('OC_BRIDGE_NONCE', 'Auth/Security/Secrets', 'app-container', 'Per-container bridge HMAC nonce'),
  l0SecretSpec('OC_EGRESS_SECRET', 'Auth/Security/Secrets', 'egress', 'Master/Egress shared internal secret'),
  l0SecretSpec('OC_GATEWAY_TOKEN', 'Auth/Security/Secrets', 'platform-net', 'Host gateway API token'),
  l0SecretSpec('OC_JEV_API_KEY', 'Auth/Security/Secrets', 'gateway-runtime', 'JEV content review API key'),
  l0SecretSpec('OC_LEASE_CALLBACK_SECRET', 'Auth/Security/Secrets', 'platform-config', 'Turn lease callback HMAC secret'),
  l0SecretSpec('OC_MUSE_PUBLIC_TLS_CERT', 'Connector/Site/Literature', 'muse', 'Muse direct HTTPS listener TLS certificate path'),
  l0SecretSpec('OC_MUSE_PUBLIC_TLS_KEY', 'Connector/Site/Literature', 'muse', 'Muse direct HTTPS listener TLS private key path'),
  l0SecretSpec('OC_OCR_TICKET_KEYS', 'Connector/Site/Literature', 'adapters-ocr', 'OCR ticket signing key ring'),
  l0SecretSpec('OC_PROJECT_LAYER_API_TOKEN', 'Auth/Security/Secrets', 'platform-net', 'Project layer API bearer token'),
  l0SecretSpec('OC_REMOTE_POOL_SSH_IDENTITY_FILE', 'Container/Sandbox/RemotePool', 'accounts', 'Remote pool SSH private key file path'),
  l0SecretSpec('OC_REMOTE_POOL_SSH_KEY_DIR', 'Container/Sandbox/RemotePool', 'accounts', 'Remote pool SSH private key directory'),
  l0SecretSpec('OC_REMOTE_POOL_SSH_PUBLIC_KEY', 'Container/Sandbox/RemotePool', 'accounts', 'Remote pool SSH public key material'),
  l0SecretSpec('OC_SCNET_OCR_API_KEY', 'Auth/Security/Secrets', 'adapters-ocr', 'SCNet OCR upstream API key'),
  l0SecretSpec('OC_SELFHEAL_MASTER_SECRET', 'Auth/Security/Secrets', 'admin-ops', 'Selfheal control-plane master secret'),
  l0SecretSpec('OC_SELFHEAL_WEBHOOK_HMAC', 'Auth/Security/Secrets', 'admin-ops', 'Selfheal webhook HMAC signing secret'),
  l0SecretSpec('OC_SITES_EDGE_SECRET', 'Auth/Security/Secrets', 'sites', 'Sites edge push authentication secret'),
  l0SecretSpec('OPENAI_API_KEY', 'Auth/Security/Secrets', 'adapters-openai', 'OpenAI platform API key'),
  l0SecretSpec('OPENCLAUDE_CA_DIR', 'Infra/Boot', 'compute-pool', 'Compute-pool mTLS root CA certificate & key directory'),
  l0SecretSpec('OPENCLAUDE_CORE_MEMORY_LLM_API_KEY', 'Auth/Security/Secrets', 'mcp-memory', 'Core memory semantic LLM API key'),
  l0SecretSpec('OPENCLAUDE_DEVICE_CA_DIR', 'Infra/Boot', 'identity', 'Desktop device mTLS CA directory'),
  l0SecretSpec('OPENCLAUDE_GATEWAY_TOKEN', 'Auth/Security/Secrets', 'gateway-interface', 'Gateway local authentication token'),
  l0SecretSpec('OPENCLAUDE_GATEWAY_TOKEN_FILE', 'Auth/Security/Secrets', 'gateway-interface', 'Gateway local authentication token file path'),
  l0SecretSpec('OPENCLAUDE_INBOUND_NONCE', 'Auth/Security/Secrets', 'app-container', 'Master-to-container domain-separated inbound nonce'),
  l0SecretSpec('OPENCLAUDE_KMS_KEY', 'Auth/Security/Secrets', 'platform-auth-crypto', 'AEAD master KMS encryption key'),
  l0SecretSpec('OPENCLAUDE_REMOTE_SWARM_TOKEN', 'Auth/Security/Secrets', 'mcp-memory', 'Remote swarm MCP bearer token'),
  l0SecretSpec('OPENCLAUDE_TELEGRAM_BOT_TOKEN', 'Auth/Security/Secrets', 'cli', 'CLI Telegram bot token'),
  l0SecretSpec('OPENCLAUDE_V3_CONTAINER_TOKEN', 'Auth/Security/Secrets', 'app-container', 'Per-container V3 identity bearer token'),
  l0SecretSpec('OPENCLAUDE_V3_CONTAINER_TOKEN_FILE', 'Auth/Security/Secrets', 'gateway-mcp', 'Per-container V3 identity token file path'),
  l0SecretSpec('OPENCODE_GO_API_KEY', 'Auth/Security/Secrets', 'adapters-providers', 'OpenCode Zen Go Plan API key'),
  l0SecretSpec('PLATFORM_HMAC_SECRET', 'Auth/Security/Secrets', 'platform-auth-crypto', 'Platform envelope fingerprint HMAC secret'),
  l0SecretSpec('QQBOT_APP_SECRET', 'Auth/Security/Secrets', 'adapters-channels', 'QQ Bot application secret'),
  l0SecretSpec('QQBOT_BINDING_HMAC_SECRET', 'Auth/Security/Secrets', 'adapters-channels', 'QQ Bot binding HMAC secret'),
  l0SecretSpec('REDIS_URL', 'Infra/Boot', 'platform-ratelimit', 'Redis connection URL with credentials'),
  l0SecretSpec('RERANK_API_KEY', 'Auth/Security/Secrets', 'storage', 'Reranker service API key'),
  l0SecretSpec('RESEND_API_KEY', 'Auth/Security/Secrets', 'identity', 'Resend transactional email API key'),
  l0SecretSpec('SCNET_TOKEN_PLAN_KEY', 'Auth/Security/Secrets', 'adapters-providers', 'SCNet Token Plan API key'),
  l0SecretSpec('SKILL_EMBEDDING_API_KEY', 'Auth/Security/Secrets', 'storage', 'Skill embedding service API key'),
  l0SecretSpec('SUMMARY_API_KEY', 'Auth/Security/Secrets', 'storage', 'Multimodal summary service API key'),
  l0SecretSpec('TAVILY_API_KEY', 'Auth/Security/Secrets', 'interface-http', 'Tavily web search API key'),
  l0SecretSpec('TURNSTILE_SECRET', 'Auth/Security/Secrets', 'identity', 'Cloudflare Turnstile verification secret'),
  l0SecretSpec('ZAI_CODING_PLAN_KEY', 'Legacy/Compat', 'adapters-providers', 'Hosted ZCode relay upstream key'),
]

export const L0_SECRET_ENV_KEYS: ReadonlySet<string> = new Set(
  L0_SECRET_SPECS.map((s) => s.envKey!),
)

// ─── 2. Non-Secret L0 Security Floors, Topology, Identity & Paths (§2.2) ─────

const L0_NON_SECRET_SPECS: readonly ConfigKeySpec<string | undefined>[] = [
  // Security floors & fail-closed gates
  l0AnchorSpec('COMMERCIAL_ENABLED', 'Infra/Boot', 'platform-config', 'Commercial control-plane activation flag', 'T2'),
  l0AnchorSpec('OC_MODEL_AUTHORITY', 'Infra/Boot', 'platform-config', 'Model authority mode fail-closed floor', 'T2'),
  l0AnchorSpec('OC_CONTRACT_STRICT_REQ', 'Auth/Security/Secrets', 'platform-config', 'REST contract request validation mode: unset/observe (log only, default) | 1/enforce (400) | 0/off', 'T1'),
  l0AnchorSpec('OC_MODEL_AUTHORITY_CUTOVER', 'Infra/Boot', 'platform-config', 'Model authority cutover floor', 'T2'),
  l0AnchorSpec('OC_MODEL_AUTHORITY_PROVISION_REQUIRED', 'Infra/Boot', 'platform-config', 'Require model authority provisioning at boot', 'T2'),
  l0AnchorSpec('OC_DESKTOP_VIRTUAL_CONTAINER', 'Auth/Security/Secrets', 'identity', 'L0 fail-closed gate for desktop virtual containers', 'T2'),
  l0AnchorSpec('OC_DESKTOP_KIND_KILLSWITCH', 'Auth/Security/Secrets', 'identity', 'L0 desktop control-plane killswitch', 'T2'),
  l0AnchorSpec('OC_DESKTOP_SIM_ENROLL', 'Auth/Security/Secrets', 'identity', 'Allow simulated desktop enrollment (non-prod only)', 'T2'),
  l0AnchorSpec('COMMERCIAL_INSECURE_COOKIE', 'Auth/Security/Secrets', 'platform-config', 'Forbidden in production; disables Secure cookie flag in dev', 'T2'),
  l0AnchorSpec('OC_V3_TRUSTED_FILE_SERVE', 'Auth/Security/Secrets', 'app-container', 'Container trusted file serve security boundary', 'T2'),
  l0AnchorSpec('OC_V3_IMAGE_GUARD', 'Container/Sandbox/RemotePool', 'app-container', 'Container runtime image digest guard floor', 'T2'),
  l0AnchorSpec('OC_CONFIG_SYNC_BUS_DISABLED', 'Infra/Boot', 'config-sync', 'Emergency L0 killswitch disabling ConfigSyncBus PG listener', 'T2'),

  // Network, bind addresses, listeners, dispatch & topology roots
  l0AnchorSpec('INTERNAL_PROXY_BIND', 'Infra/Boot', 'platform-config', 'Internal proxy listener bind address', 'T2'),
  l0AnchorSpec('INTERNAL_PROXY_PORT', 'Infra/Boot', 'platform-config', 'Internal proxy listener port', 'T2'),
  l0AnchorSpec('INTERNAL_CONTROL_BIND', 'Infra/Boot', 'platform-config', 'Internal control-plane bind address', 'T2'),
  l0AnchorSpec('INTERNAL_CONTROL_PORT', 'Infra/Boot', 'platform-config', 'Internal control-plane listener port', 'T2'),
  l0AnchorSpec('EXTERNAL_MTLS_BIND', 'Infra/Boot', 'platform-config', 'External compute-pool mTLS bind address', 'T2'),
  l0AnchorSpec('EXTERNAL_MTLS_PORT', 'Infra/Boot', 'platform-config', 'External compute-pool mTLS port', 'T2'),
  l0AnchorSpec('EXTERNAL_MTLS_ENABLED', 'Infra/Boot', 'platform-config', 'Enable external mTLS listener', 'T2'),
  l0AnchorSpec('OC_EGRESS_SPLIT', 'Infra/Boot', 'egress', 'Enable master/egress split-process topology', 'T2'),
  l0AnchorSpec('OC_DESKTOP_TLS_BIND', 'Infra/Boot', 'interface-http', 'Desktop device mTLS listener bind address', 'T2'),
  l0AnchorSpec('OC_DESKTOP_TLS_PORT', 'Infra/Boot', 'interface-http', 'Desktop device mTLS listener port', 'T2'),
  l0AnchorSpec('OC_DESKTOP_EGRESS_TLS_BIND', 'Infra/Boot', 'egress', 'Egress desktop mTLS listener bind address', 'T2'),
  l0AnchorSpec('OC_DESKTOP_EGRESS_TLS_PORT', 'Infra/Boot', 'egress', 'Egress desktop mTLS listener port', 'T2'),
  l0AnchorSpec('OC_INSTANCE_ADDR', 'Infra/Boot', 'identity', 'W-05 desktop owner directory advertised instance address (anti-SSRF L0)', 'T2'),
  l0AnchorSpec('OC_SELFHEAL_DISPATCH_URL', 'Infra/Boot', 'admin-ops', 'Selfheal outbound dispatch trust anchor URL (anti-SSRF L0)', 'T2'),
  l0AnchorSpec('OC_SITES_EDGE_BIND', 'Connector/Site/Literature', 'sites', 'Sites edge HTTP server bind address', 'T2'),
  l0AnchorSpec('OC_SITES_EDGE_PUSH_URL', 'Connector/Site/Literature', 'sites', 'Sites edge push upstream endpoint URL', 'T2'),
  l0AnchorSpec('OC_SITES_BASE_DOMAIN', 'Connector/Site/Literature', 'sites', 'Sites hosted base domain', 'T1'),
  l0AnchorSpec('OC_MUSE_PUBLIC_PORT', 'Connector/Site/Literature', 'muse', 'Muse direct HTTPS public listener port', 'T2'),
  l0AnchorSpec('OPENCLAUDE_GATEWAY_BIND', 'Infra/Boot', 'gateway-shell', 'Gateway HTTP listener bind address', 'T2'),
  l0AnchorSpec('OPENCLAUDE_MASTER_MTLS_URL', 'Infra/Boot', 'compute-pool', 'Master public mTLS URL for compute nodes', 'T2'),
  l0AnchorSpec('OPENCLAUDE_MASTER_MTLS_URL_INTERNAL', 'Infra/Boot', 'compute-pool', 'Master internal mTLS URL for compute nodes', 'T2'),
  l0AnchorSpec('OPENCLAUDE_MASTER_BASELINE_BASE_URL', 'Infra/Boot', 'compute-pool', 'Master baseline bundle download URL', 'T2'),
  l0AnchorSpec('COMMERCIAL_BASE_URL', 'Infra/Boot', 'commercial-bootstrap', 'Public base URL of commercial control plane', 'T2'),
  l0AnchorSpec('COMMERCIAL_AUTO_MIGRATE', 'Infra/Boot', 'commercial-bootstrap', 'Run PG migrations automatically on startup', 'T2'),
  l0AnchorSpec('OC_GATEWAY_BASE_URL', 'Infra/Boot', 'platform-net', 'Host gateway internal base URL', 'T2'),
  l0AnchorSpec('OC_CLAUDE_CODE_HTTPS_PROXY', 'Container/Sandbox/RemotePool', 'app-container', 'Outbound HTTPS proxy origin for V5 CCB containers', 'T2'),
  l0AnchorSpec('NO_PROXY', 'Infra/Boot', 'app-container', 'Host NO_PROXY bypass list', 'T1'),
  l0AnchorSpec('OPENCLAUDE_CCB_HTTPS_PROXY', 'Container/Sandbox/RemotePool', 'app-container', 'Container-injected CCB HTTPS proxy URL', 'T2'),
  l0AnchorSpec('OPENCLAUDE_CCB_NO_PROXY', 'Container/Sandbox/RemotePool', 'app-container', 'Container-injected CCB NO_PROXY list', 'T1'),
  l0AnchorSpec('GITHUB_OAUTH_CLIENT_ID', 'Auth/Security/Secrets', 'identity', 'GitHub OAuth public client ID', 'T1'),
  l0AnchorSpec('GITHUB_OAUTH_REDIRECT_URI', 'Auth/Security/Secrets', 'identity', 'GitHub OAuth callback URI', 'T1'),
  l0AnchorSpec('LINUXDO_CLIENT_ID', 'Auth/Security/Secrets', 'identity', 'Linux.do OAuth public client ID', 'T1'),
  l0AnchorSpec('LINUXDO_REDIRECT_URI', 'Auth/Security/Secrets', 'identity', 'Linux.do OAuth callback URI', 'T1'),
  l0AnchorSpec('TURNSTILE_SITE_KEY', 'Auth/Security/Secrets', 'identity', 'Cloudflare Turnstile public site key', 'T0'),
  l0AnchorSpec('HUPIJIAO_APP_ID', 'Payment/Billing', 'payment', 'Hupijiao payment app ID', 'T1'),
  l0AnchorSpec('HUPIJIAO_CALLBACK_URL', 'Payment/Billing', 'payment', 'Hupijiao payment callback URL', 'T1'),
  l0AnchorSpec('HUPIJIAO_RETURN_URL', 'Payment/Billing', 'payment', 'Hupijiao payment return URL', 'T1'),
  l0AnchorSpec('HUPIJIAO_ENDPOINT', 'Payment/Billing', 'payment', 'Hupijiao API endpoint URL', 'T1'),
  l0AnchorSpec('OC_CONNECTORS_OAUTH_REDIRECT_URI', 'Auth/Security/Secrets', 'connectors', 'Connectors OAuth redirect URI', 'T1'),
  l0AnchorSpec('MEDIA_GENERATION_WORKER_URL', 'Media/Studio/Muse', 'media', 'SCNet media generation worker URL', 'T2'),
  l0AnchorSpec('MEDIA_GENERATION_ALLOW_REMOTE_HTTPS', 'Media/Studio/Muse', 'media', 'Allow remote HTTPS media generation worker', 'T2'),
  l0AnchorSpec('R7_GCS_BUCKET', 'Infra/Boot', 'app-jobs', 'R7 backup GCS bucket name', 'T1'),
  l0AnchorSpec('R7_HELPER_IMAGE', 'Infra/Boot', 'app-jobs', 'R7 backup helper container image', 'T1'),

  // Container identity, sandbox isolation & runtime tuple
  l0AnchorSpec('OC_CONTAINER_ID', 'Container/Sandbox/RemotePool', 'app-container', 'Container database row identifier', 'T2'),
  l0AnchorSpec('OC_USER_ID', 'Container/Sandbox/RemotePool', 'app-container', 'Container owner user ID', 'T2'),
  l0AnchorSpec('OC_USER_ROLE', 'Auth/Security/Secrets', 'app-container', 'Container owner role (user/admin)', 'T2'),
  l0AnchorSpec('OC_USER_TZ', 'Container/Sandbox/RemotePool', 'app-container', 'Container owner IANA timezone', 'T0'),
  l0AnchorSpec('OPENCLAUDE_TRUST_BRIDGE_IP', 'Container/Sandbox/RemotePool', 'app-container', 'Trusted host gateway bridge IP for container auth', 'T2'),
  l0AnchorSpec('OPENCLAUDE_V3_MASTER_BASE_URL', 'Container/Sandbox/RemotePool', 'app-container', 'Master internal control base URL injected into container', 'T2'),
  l0AnchorSpec('ANTHROPIC_BASE_URL', 'Container/Sandbox/RemotePool', 'app-container', 'Master internal Anthropic proxy URL injected into container', 'T2'),
  l0AnchorSpec('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'Container/Sandbox/RemotePool', 'app-container', 'Disable Claude Code telemetry traffic', 'T0'),
  l0AnchorSpec('CLAUDE_CODE_MAX_RETRIES', 'Container/Sandbox/RemotePool', 'app-container', 'Claude Code upstream max retries', 'T0'),
  l0AnchorSpec('CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'Container/Sandbox/RemotePool', 'app-container', 'Mark provider routing as host-managed', 'T1'),
  l0AnchorSpec('EMBEDDING_BASE_URL', 'Container/Sandbox/RemotePool', 'app-container', 'Core-memory embedding base URL', 'T1'),
  l0AnchorSpec('EMBEDDING_DIMENSIONS', 'Container/Sandbox/RemotePool', 'app-container', 'Core-memory embedding vector dimensions', 'T1'),
  l0AnchorSpec('EMBEDDING_MODEL', 'Container/Sandbox/RemotePool', 'app-container', 'Core-memory embedding model identifier', 'T1'),
  l0AnchorSpec('EMBEDDING_PROVIDER', 'Container/Sandbox/RemotePool', 'app-container', 'Core-memory embedding provider kind', 'T1'),
  l0AnchorSpec('OC_CODEX_BASE_URL', 'Container/Sandbox/RemotePool', 'app-container', 'Codex container relay base URL', 'T1'),
  l0AnchorSpec('OC_CODEX_UPSTREAM_BASE_URL', 'Container/Sandbox/RemotePool', 'app-container', 'Codex dedicated upstream base URL', 'T1'),
  l0AnchorSpec('OC_CODEX_DISABLE_RESPONSE_STORAGE', 'Container/Sandbox/RemotePool', 'app-container', 'Disable Codex upstream response storage', 'T0'),
  l0AnchorSpec('OC_CODEX_MODEL_PROVIDER', 'Container/Sandbox/RemotePool', 'app-container', 'Codex model provider label', 'T1'),
  l0AnchorSpec('OC_CODEX_PREFERRED_AUTH_METHOD', 'Container/Sandbox/RemotePool', 'app-container', 'Codex auth method', 'T1'),
  l0AnchorSpec('OC_CODEX_PROVIDER_NAME', 'Container/Sandbox/RemotePool', 'app-container', 'Codex provider display name', 'T0'),
  l0AnchorSpec('OC_CODEX_WIRE_API', 'Container/Sandbox/RemotePool', 'app-container', 'Codex wire API flavor', 'T1'),
  l0AnchorSpec('OC_SEED_DEFAULT_CRON', 'Container/Sandbox/RemotePool', 'app-container', 'Disable default cron seeding in hosted containers', 'T0'),
  l0AnchorSpec('OC_SELFHOST_REMOTE_POOL_V4_UID', 'Container/Sandbox/RemotePool', 'app-container', 'Container owner UID for remote pool V4 lane', 'T1'),
  l0AnchorSpec('OPENCLAUDE_BASELINE_SKILLS_DIR', 'Container/Sandbox/RemotePool', 'app-container', 'Container read-only baseline skills directory', 'T1'),
  l0AnchorSpec('OC_V3_CCB_BASELINE_DIR', 'Container/Sandbox/RemotePool', 'app-container', 'Host slot ccb-baseline mount directory injected by systemd unit', 'T2'),
  l0AnchorSpec('OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC', 'Container/Sandbox/RemotePool', 'app-container', 'Enable local semantic core memory in container', 'T0'),
  l0AnchorSpec('OPENCLAUDE_DEFAULT_WORKSPACE', 'Container/Sandbox/RemotePool', 'app-container', 'Container default workspace path', 'T1'),
  l0AnchorSpec('OPENCLAUDE_PLATFORM_PROMPTS_DIR', 'Container/Sandbox/RemotePool', 'app-container', 'Container platform prompts mount directory', 'T1'),
  l0AnchorSpec('OPENCLAUDE_USER_SKILLS_DIR', 'Container/Sandbox/RemotePool', 'app-container', 'Container user skills directory', 'T1'),
  l0AnchorSpec('OPENCLAUDE_WEB_CONTEXT_BIN', 'Container/Sandbox/RemotePool', 'app-container', 'Container web-context binary path', 'T1'),
  l0AnchorSpec('USE_BUILTIN_RIPGREP', 'Container/Sandbox/RemotePool', 'app-container', 'Use system ripgrep binary in container', 'T0'),
  l0AnchorSpec('OC_RUNTIME_IMAGE', 'Infra/Boot', 'app-container', 'Container runtime Docker image reference', 'T2'),
  l0AnchorSpec('OC_RUNTIME_IMAGE_ID', 'Infra/Boot', 'app-container', 'Pinned container runtime Docker image digest', 'T2'),
  l0AnchorSpec('OC_PLATFORM_BUNDLE', 'Infra/Boot', 'app-container', 'Pinned platform bundle path/version', 'T2'),
  l0AnchorSpec('OC_PLATFORM_BUNDLE_REV', 'Infra/Boot', 'app-container', 'Injected platform bundle revision', 'T1'),
  l0AnchorSpec('OC_PLATFORM_BUNDLE_OPTIONAL', 'Infra/Boot', 'app-container', 'Allow missing platform bundle in dev', 'T1'),
  l0AnchorSpec('OC_PLATFORM_ROOT', 'Infra/Boot', 'app-container', 'Host platform artifacts root directory', 'T2'),
  l0AnchorSpec('OC_RUNTIME_RELEASE', 'Infra/Boot', 'app-container', 'Pinned runtime release identifier', 'T2'),
  l0AnchorSpec('OC_RUNTIME_RELEASES_ROOT', 'Infra/Boot', 'app-container', 'Host runtime releases root directory', 'T2'),
  l0AnchorSpec('OC_RUNTIME_RELEASES_DIR', 'Infra/Boot', 'app-container', 'Container mount target for runtime releases', 'T2'),
  l0AnchorSpec('OC_RUNTIME_CURRENT_DIR', 'Infra/Boot', 'app-container', 'Container symlink target for active runtime release', 'T2'),
  l0AnchorSpec('OC_RUNTIME_MOUNT_MODE', 'Infra/Boot', 'app-container', 'Container runtime mount mode', 'T2'),
  l0AnchorSpec('OC_RUNTIME_SYMLINK_MOUNT', 'Infra/Boot', 'app-container', 'Enable symlink mount for runtime releases', 'T2'),
  l0AnchorSpec('OC_RUNTIME_EMERGENCY_TUPLE', 'Infra/Boot', 'app-container', 'Emergency runtime tuple override', 'T2'),
  l0AnchorSpec('AGENT_IMAGE', 'Container/Sandbox/RemotePool', 'app-container', 'Legacy agent container image name', 'T2'),
  l0AnchorSpec('AGENT_NETWORK', 'Container/Sandbox/RemotePool', 'app-container', 'Docker bridge network name for containers', 'T2'),
  l0AnchorSpec('AGENT_SECCOMP_PATH', 'Container/Sandbox/RemotePool', 'app-container', 'Host seccomp JSON profile path', 'T2'),
  l0AnchorSpec('AGENT_DOCKER_SOCKET', 'Container/Sandbox/RemotePool', 'app-container', 'Host Docker daemon socket path', 'T2'),
  l0AnchorSpec('AGENT_RPC_SOCKET_DIR', 'Container/Sandbox/RemotePool', 'app-container', 'Host RPC socket directory', 'T2'),
  l0AnchorSpec('OC_STUDIO_FFMPEG_IMAGE_ID', 'Media/Studio/Muse', 'media-studio', 'Pinned studio-ffmpeg container image sha256 digest', 'T2'),

  // Host & container filesystem paths and safety roots
  l0AnchorSpec('OPENCLAUDE_HOME', 'Infra/Boot', 'platform-config', 'OpenClaude state home directory', 'T2'),
  l0AnchorSpec('CLAUDE_CONFIG_DIR', 'Container/Sandbox/RemotePool', 'app-container', 'Claude Code config directory path', 'T2'),
  l0AnchorSpec('CODEX_HOME', 'Container/Sandbox/RemotePool', 'app-container', 'Codex CLI home directory path', 'T2'),
  l0AnchorSpec('OC_GOVERNOR_ROOT', 'Infra/Boot', 'platform-config', 'Host governance harness root path', 'T2'),
  l0AnchorSpec('OC_GOVERNANCE_COCKPIT_DIR', 'Infra/Boot', 'platform-config', 'Governance cockpit state directory', 'T2'),
  l0AnchorSpec('OC_V5_GOVERNOR_BIN', 'Infra/Boot', 'platform-config', 'Host governor CLI binary path', 'T2'),
  l0AnchorSpec('OC_V5_SELFHOST_REPO_ROOT', 'Infra/Boot', 'platform-config', 'Selfhost repository root directory', 'T2'),
  l0AnchorSpec('OC_V5_DEPLOY_SCRIPT', 'Infra/Boot', 'platform-config', 'Host V5 deploy script path', 'T2'),
  l0AnchorSpec('OC_V5_DEPLOY_LOCK_PATH', 'Infra/Boot', 'platform-config', 'Host V5 deploy lockfile path', 'T2'),
  l0AnchorSpec('OC_STUDIO_ROOT', 'Media/Studio/Muse', 'media-studio', 'Media Studio work/blob root directory', 'T2'),
  l0AnchorSpec('HOST_REPO_ROOT', 'Infra/Boot', 'mcp-memory', 'Host repository root path as seen inside containers (default /opt/openclaude/openclaude-v5-selfhost)', 'T2'),
  l0AnchorSpec('OC_STATE_DIR', 'Infra/Boot', 'platform-config', 'Instance persistent state directory root (default /var/lib/openclaude-v5-selfhost)', 'T2'),
  l0AnchorSpec('OC_LOG_DIR', 'Infra/Boot', 'platform-config', 'Instance log directory root (default /var/log/openclaude-v5-selfhost)', 'T2'),
  l0AnchorSpec('OC_RUN_DIR', 'Infra/Boot', 'platform-config', 'Instance runtime socket directory root (default /run/openclaude-v5-selfhost)', 'T2'),
  l0AnchorSpec('OC_MUSE_STATE_ROOT', 'Media/Studio/Muse', 'muse', 'Muse staging state root directory', 'T2'),
  l0AnchorSpec('MEDIA_GENERATION_STATE_ROOT', 'Media/Studio/Muse', 'media', 'Media generation state root directory', 'T2'),
  l0AnchorSpec('OC_ARTIFACT_CAS_ROOT', 'Infra/Boot', 'platform-pg', 'Host Artifact CAS root directory', 'T2'),
  l0AnchorSpec('OPENCLAUDE_WEB_CONTEXT_SAFE_ROOTS', 'Auth/Security/Secrets', 'gateway-mcp', 'Allowed filesystem roots for web-context MCP server', 'T2'),
  l0AnchorSpec('OPENCLAUDE_ACTION_POLICY_PATH', 'Infra/Boot', 'pending-decisions', 'Path to action-policy.yaml file', 'T2'),
  l0AnchorSpec('OC_SESSIONS_MANIFEST_PATH', 'Infra/Boot', 'platform-pg', 'Sessions manifest filesystem path', 'T2'),
  l0AnchorSpec('OC_V3_MASTER_HOME', 'Infra/Boot', 'inbox', 'Legacy V3 master home path for session migration', 'T2'),
  l0AnchorSpec('OC_V5_CURSOR_AUTH_DIR', 'Auth/Security/Secrets', 'accounts', 'Owner-scoped Cursor auth mount directory', 'T2'),
  l0AnchorSpec('OC_BOX_REPLAY_DIR', 'Infra/Boot', 'egress', 'Host Box replay capture directory', 'T2'),
  l0AnchorSpec('OC_CONTAINER_PREVIEW_CLOUDFLARED_BIN', 'Infra/Boot', 'commercial-bootstrap', 'Host cloudflared binary path', 'T2'),
  l0AnchorSpec('OC_HOST_BIN', 'Infra/Boot', 'platform-net', 'Host helper CLI binary path', 'T2'),
  l0AnchorSpec('OC_REMOTE_CUTOVER_SNAPSHOT_DIR', 'Infra/Boot', 'accounts', 'Remote cutover snapshot directory', 'T2'),
  l0AnchorSpec('OC_RESEARCH_BLOB_DIR', 'Infra/Boot', 'research', 'Host Research blob directory', 'T2'),
  l0AnchorSpec('OPENCLAUDE_NODE_AGENT_BIN', 'Infra/Boot', 'compute-pool', 'Compute-pool node agent binary path', 'T2'),
  l0AnchorSpec('OC_CONTENT_REVIEW_DB', 'Auth/Security/Secrets', 'gateway-runtime', 'Local SQLite content review database path', 'T2'),

  // Process identity, subprocess IPC context & L0 allowlists
  l0AnchorSpec('NODE_ENV', 'Infra/Boot', 'platform-config', 'Node runtime environment mode', 'T2'),
  l0AnchorSpec('OC_INSTANCE_ID', 'Infra/Boot', 'identity', 'Stable process slot identity (e.g. master-A)', 'T2'),
  l0AnchorSpec('OC_SLOT', 'Infra/Boot', 'platform-config', 'Blue-green deployment slot identifier', 'T2'),
  l0AnchorSpec('OC_RUNTIME_CHANNEL', 'Infra/Boot', 'platform-net', 'Runtime channel selector (v3/v5)', 'T2'),
  l0AnchorSpec('OC_EGRESS_PROCESS', 'Infra/Boot', 'egress', 'Process role marker for egress daemon', 'T2'),
  l0AnchorSpec('OC_AGENT_ID', 'Infra/Boot', 'gateway-runtime', 'Per-invocation agent identifier', 'T0'),
  l0AnchorSpec('OPENCLAUDE_AGENT_ID', 'Infra/Boot', 'gateway-runtime', 'Per-subprocess agent identifier', 'T0'),
  l0AnchorSpec('OC_SESSION_KEY', 'Infra/Boot', 'gateway-runtime', 'Per-subprocess session key', 'T0'),
  l0AnchorSpec('OPENCLAUDE_DELEGATION_DEPTH', 'Infra/Boot', 'mcp-memory', 'Subprocess delegation depth counter', 'T0'),
  l0AnchorSpec('OPENCLAUDE_ENGINE', 'Infra/Boot', 'mcp-memory', 'Subprocess engine selector', 'T0'),
  l0AnchorSpec('OPENCLAUDE_DELEGATE_CONTEXT_FILE', 'Infra/Boot', 'mcp-memory', 'Subprocess delegation context JSON path', 'T0'),
  l0AnchorSpec('OPENCLAUDE_ADVISOR_READ_ONLY', 'Infra/Boot', 'mcp-memory', 'Subprocess advisor read-only marker', 'T1'),
  l0AnchorSpec('EGRESS_DRAIN_MS', 'Infra/Boot', 'egress', 'Egress graceful shutdown drain timeout (ms)', 'T1'),
  l0AnchorSpec('DRAIN_BILLING_MS', 'Infra/Boot', 'interface-ws', 'Graceful shutdown billing drain timeout (ms)', 'T1'),
  l0AnchorSpec('OC_ASK_USER_MCP', 'Infra/Boot', 'mcp-memory', 'Subprocess ask-user MCP toggle', 'T0'),
  l0AnchorSpec('OPENCLAUDE_CC_VERSION_FOR_OAUTH', 'Auth/Security/Secrets', 'accounts', 'Claude Code version string for OAuth headers', 'T1'),
  l0AnchorSpec('OPENCLAUDE_MCP_MEMORY_DISABLE', 'Infra/Boot', 'mcp-memory', 'Subprocess MCP memory disable marker', 'T0'),
  l0AnchorSpec('OPENCLAUDE_SKILL_EVAL_MODE', 'Infra/Boot', 'mcp-memory', 'Subprocess skill evaluation mode marker', 'T0'),
  l0AnchorSpec('OPENCLAUDE_SKILL_TRAIN_RUN_ID', 'Infra/Boot', 'mcp-memory', 'Subprocess skill training run ID', 'T0'),
  l0AnchorSpec('COMPUTE_POOL_SELF_HOST_UUID', 'Infra/Boot', 'compute-pool', 'Self-host compute pool UUID', 'T1'),
  l0AnchorSpec('GITHUB_REPOSITORY', 'Infra/Boot', 'platform-config', 'GitHub repository slug for release metadata', 'T0'),
  l0AnchorSpec('HOME', 'Infra/Boot', 'platform-config', 'Process OS HOME directory', 'T1'),
  l0AnchorSpec('INVOCATION_ID', 'Infra/Boot', 'remote-relay', 'systemd invocation ID', 'T0'),
  l0AnchorSpec('LANG', 'Infra/Boot', 'platform-config', 'OS locale LANG', 'T0'),
  l0AnchorSpec('LC_ALL', 'Infra/Boot', 'platform-config', 'OS locale LC_ALL', 'T0'),
  l0AnchorSpec('LC_CTYPE', 'Infra/Boot', 'platform-config', 'OS locale LC_CTYPE', 'T0'),
  l0AnchorSpec('MODE', 'Infra/Boot', 'web-lib', 'Vite build mode', 'T0'),
  l0AnchorSpec('NODE_EXTRA_CA_CERTS', 'Infra/Boot', 'gateway-mcp', 'Node extra CA certificate bundle path', 'T2'),
  l0AnchorSpec('NODE_OPTIONS', 'Infra/Boot', 'gateway-engines', 'Node CLI runtime options', 'T1'),
  l0AnchorSpec('REFRESH_ROTATION_GRACE_SECONDS', 'Auth/Security/Secrets', 'identity', 'JWT refresh rotation grace window (seconds)', 'T1'),
  l0AnchorSpec('MEDIA_GENERATION_ALLOW_USER_IDS', 'Auth/Security/Secrets', 'media', 'L0 allowed user IDs for media generation', 'T1'),
  l0AnchorSpec('OC_BOX_GPT_WEB_ALLOWED_UIDS', 'Auth/Security/Secrets', 'adapters-providers', 'L0 fallback UID allowlist for box-gpt-web', 'T1'),
  l0AnchorSpec('OC_MUSE_ALLOWED_UIDS', 'Auth/Security/Secrets', 'muse', 'L0 allowed UIDs for Muse bridge', 'T1'),
  l0AnchorSpec('OC_STUDIO_ALLOWED_UIDS', 'Auth/Security/Secrets', 'media-studio', 'L0 allowed UIDs for Media Studio', 'T1'),
  l0AnchorSpec('OC_V5_CURSOR_CREDENTIAL_UIDS', 'Auth/Security/Secrets', 'adapters-providers', 'L0 shared Cursor credential mount UIDs', 'T2'),
  l0AnchorSpec('OC_V5_CURSOR_OWNER_UID', 'Auth/Security/Secrets', 'adapters-providers', 'L0 Cursor credential owner UID', 'T2'),
  l0AnchorSpec('OC_BOX_EXEC_TARGET_UIDS', 'Auth/Security/Secrets', 'adapters-providers', 'L0 explicit UID allowlist for Box exec target', 'T2'),

  // Wave 1 P0 architecture optimization controls (OCV5-1145/1146/1148)
  l0AnchorSpec('COMMERCIAL_PG_POOL_MAX', 'Infra/Boot', 'platform-pg', 'PostgreSQL main pool max connection cap (5..50)', 'T1'),
  l0AnchorSpec('COMMERCIAL_PG_LISTEN_HUB_DISABLED', 'Infra/Boot', 'platform-pg', 'Disable shared PG LISTEN hub and fall back to dedicated clients', 'T1'),
  l0AnchorSpec('COMMERCIAL_LIVE_FRAME_RETIRED_RETENTION_DAYS', 'Infra/Boot', 'platform-pg', 'Retention days before pruning retired dispatch live frames', 'T1'),
  l0AnchorSpec('COMMERCIAL_LIVE_FRAME_LEGACY_RETENTION_DAYS', 'Infra/Boot', 'platform-pg', 'Retention days before pruning retired legacy live frames', 'T1'),
  l0AnchorSpec('COMMERCIAL_TAPE_COMPRESS_WRITE', 'Infra/Boot', 'platform-pg', 'Enable gzip compression on new turn tape payload writes (0/false disables)', 'T1'),
  l0AnchorSpec('COMMERCIAL_TAPE_COLD_CAS_DIR', 'Infra/Boot', 'platform-pg', 'Local CAS directory for cold turn tape blob storage', 'T2'),
  l0AnchorSpec('COMMERCIAL_TAPE_COLD_ARCHIVE_ENABLED', 'Infra/Boot', 'platform-pg', 'Enable background cold turn tape CAS archiver scheduler', 'T1'),
  l0AnchorSpec('COMMERCIAL_TAPE_COLD_ARCHIVE_INTERVAL_MS', 'Infra/Boot', 'platform-pg', 'Cold turn tape archiver tick interval (ms)', 'T1'),
  l0AnchorSpec('COMMERCIAL_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS', 'Infra/Boot', 'platform-pg', 'Age threshold (days) before offloading finalized cold turn tapes to CAS', 'T1'),
  l0AnchorSpec('COMMERCIAL_TAPE_COLD_ARCHIVE_BATCH_TAPES', 'Infra/Boot', 'platform-pg', 'Max cold turn tapes processed per archiver tick', 'T1'),
  l0AnchorSpec('OC_V5_PERSIST_BACKLOG_PROBE', 'Infra/Boot', 'dispatch', 'Enable per-dispatch persist backlog probe in turnDispatchReconciler (0 disables)', 'T1'),
  l0AnchorSpec('OC_V5_PG_ONLY_MIGRATION_INSTALL', 'Infra/Boot', 'dispatch', 'Route migration install receipts strictly through PG CAS state machine (0 disables)', 'T1'),
  l0AnchorSpec('OC_GATEWAY_UNIFIED_MODEL_PROGRESS', 'Container/Sandbox/RemotePool', 'gateway-engines', 'Emit unified edge-triggered model_progress heartbeats across all engines (0 disables)', 'T1'),
  l0AnchorSpec('OC_TOOL_BROKER_SYNC_WAL', 'Container/Sandbox/RemotePool', 'gateway-engines', 'Rollback switch (=1): force legacy synchronous node:fs WAL/DiskSpill in ToolBrokerServer instead of the async node:fs/promises hot path (OCV5-1153 P1-5a)', 'T1'),
  l0AnchorSpec('OC_SELFHEAL_MAX_BODY_BYTES', 'Infra/Boot', 'admin-ops', 'Max inbound selfheal webhook raw body size in bytes', 'T1'),
  l0AnchorSpec('OC_MCP_MEMORY_DAEMON', 'Container/Sandbox/RemotePool', 'mcp-memory', 'Kill switch (=0|false|off|no): engines launch the legacy per-session oc-memory-mcp.cjs instead of the thin proxy onto the single container-wide oc-memory-daemon (OCV5-1153 P1-5b)', 'T1'),
  l0AnchorSpec('OC_MCP_MEMORY_DAEMON_SOCKET', 'Container/Sandbox/RemotePool', 'mcp-memory', 'Explicit Unix socket path for oc-memory-daemon (default <OC_MCP_MEMORY_DAEMON_DIR|/tmp>/oc-memory-<uid>/mcp-<env-fingerprint>.sock, dir 0700, socket 0600)', 'T2'),
  l0AnchorSpec('OC_MCP_MEMORY_DAEMON_DIR', 'Container/Sandbox/RemotePool', 'mcp-memory', 'Base directory for the private oc-memory-<uid> daemon socket dir', 'T2'),
  l0AnchorSpec('OC_MCP_MEMORY_DAEMON_IDLE_MS', 'Container/Sandbox/RemotePool', 'mcp-memory', 'oc-memory-daemon exits after this many ms with zero connections (default 600000, 0 = never)', 'T2'),
  l0AnchorSpec('OC_MCP_MEMORY_DAEMON_CMD', 'Container/Sandbox/RemotePool', 'mcp-memory', 'JSON array [bin,...args] the stdio proxy uses to start the full server / daemon (tests and dev trees; default node + sibling oc-memory-mcp.cjs)', 'T2'),
]

// ─── 3. All 28 `system_settings` Keys (26 existing + 2 remote-pool) ──────────

const SYSTEM_SETTING_SPECS_LIST: readonly ConfigKeySpec<any>[] = [
  l1IntSpec({
    id: 'idle_sweep_min',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'app-container',
    description: 'Docker container idle minutes before idle-sweep recycling (1..1440)',
    min: 1,
    max: 1440,
    defaultValue: 30,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'allow_registration',
    domain: 'Auth/Security/Secrets',
    owner: 'identity',
    description: 'Allow new user signups (false returns 403 on /api/auth/register)',
    defaultValue: false,
    riskTier: 'T2',
  }),
  {
    id: 'default_effort',
    settingKey: 'default_effort',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T0',
    owner: 'identity',
    domain: 'Model/Catalog/Billing',
    description: 'Default reasoning effort for newly registered users',
    schema: z.enum(PLATFORM_REASONING_EFFORTS),
    defaultValue: 'medium',
    uiMeta: { kind: 'enum', enumValues: [...PLATFORM_REASONING_EFFORTS] },
  } satisfies ConfigKeySpec<(typeof PLATFORM_REASONING_EFFORTS)[number]>,
  l1IntSpec({
    id: 'rate_limit_chat_per_min',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'platform-ratelimit',
    description: 'Per-user chat request rate limit per minute (1..1000)',
    min: 1,
    max: 1000,
    defaultValue: 60,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'maintenance_mode',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'admin-ops',
    description: 'Site-wide maintenance mode (true returns 503 to non-admin /api/*)',
    defaultValue: false,
    riskTier: 'T2',
  }),
  l1BoolSpec({
    id: 'alerts_enabled',
    envKey: 'COMMERCIAL_ALERTS_DISABLED',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'admin-ops',
    description: 'Global polled alert rules toggle (inverted fallback to COMMERCIAL_ALERTS_DISABLED)',
    defaultValue: true,
    riskTier: 'T1',
    parseEnv: parseInvertedBoolEnv,
  }),
  l1IntSpec({
    id: 'alerts_signup_spike_threshold',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'admin-ops',
    description: 'risk.signup_spike threshold (signups within window)',
    min: 1,
    max: 10_000,
    defaultValue: 20,
    riskTier: 'T0',
  }),
  l1IntSpec({
    id: 'alerts_signup_window_min',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'admin-ops',
    description: 'risk.signup_spike window in minutes',
    min: 1,
    max: 240,
    defaultValue: 10,
    riskTier: 'T0',
  }),
  l1IntSpec({
    id: 'alerts_rate_limit_spike_threshold',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'admin-ops',
    description: 'risk.rate_limit_spike threshold (blocked events within window)',
    min: 1,
    max: 100_000,
    defaultValue: 200,
    riskTier: 'T0',
  }),
  l1IntSpec({
    id: 'alerts_rate_limit_window_min',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'admin-ops',
    description: 'risk.rate_limit_spike window in minutes',
    min: 1,
    max: 240,
    defaultValue: 10,
    riskTier: 'T0',
  }),
  l1IntSpec({
    id: 'alerts_login_failure_spike_threshold',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'admin-ops',
    description: 'risk.login_failure_spike threshold (throttled logins within window)',
    min: 1,
    max: 10_000,
    defaultValue: 30,
    riskTier: 'T0',
  }),
  l1IntSpec({
    id: 'alerts_login_failure_window_min',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'admin-ops',
    description: 'risk.login_failure_spike window in minutes',
    min: 1,
    max: 240,
    defaultValue: 10,
    riskTier: 'T0',
  }),
  l1IntSpec({
    id: 'alerts_silent_new_user_threshold',
    domain: 'RateLimit/Alerts/Admin',
    owner: 'admin-ops',
    description: 'risk.silent_new_user_cohort 24h threshold',
    min: 1,
    max: 10_000,
    defaultValue: 5,
    riskTier: 'T0',
  }),
  l1BoolSpec({
    id: 'onboarding_enabled',
    domain: 'Inbox/Channels/Notifications',
    owner: 'inbox',
    description: 'Automated onboarding inbox outreach toggle',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'onboarding_dry_run',
    domain: 'Inbox/Channels/Notifications',
    owner: 'inbox',
    description: 'Onboarding outreach dry-run mode (rolls back writes)',
    defaultValue: false,
    riskTier: 'T0',
  }),
  {
    id: 'register_email_domain_blocklist',
    settingKey: 'register_email_domain_blocklist',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'identity',
    domain: 'Auth/Security/Secrets',
    description: 'Blocked disposable email domains for registration and email verification (max 500)',
    schema: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .min(3)
          .max(253)
          .regex(
            /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
            'invalid domain',
          ),
      )
      .max(500),
    defaultValue: [...DEFAULT_REGISTER_EMAIL_DOMAIN_BLOCKLIST],
    uiMeta: { kind: 'string_array', max: 500 },
  } satisfies ConfigKeySpec<string[]>,
  {
    id: 'phase6_account_uuid_enforce',
    settingKey: 'phase6_account_uuid_enforce',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T2',
    owner: 'accounts',
    domain: 'AccountPool/Proxy',
    description: 'Phase 6 OAuth account_uuid anchoring enforcement mode',
    schema: z.enum(['off', 'fail_open', 'fail_closed']),
    defaultValue: 'fail_open',
    uiMeta: { kind: 'enum', enumValues: ['off', 'fail_open', 'fail_closed'] },
  } satisfies ConfigKeySpec<'off' | 'fail_open' | 'fail_closed'>,
  {
    id: 'session_pin_mode',
    settingKey: 'session_pin_mode',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T2',
    owner: 'accounts',
    domain: 'AccountPool/Proxy',
    description: 'chat_session_account_pin scheduling mode (off / observe / enforce)',
    schema: z.enum(['off', 'observe', 'enforce']),
    defaultValue: 'enforce',
    uiMeta: { kind: 'enum', enumValues: ['off', 'observe', 'enforce'] },
  } satisfies ConfigKeySpec<'off' | 'observe' | 'enforce'>,
  l1IntSpec({
    id: 'pool_affinity_max_users_per_subscription',
    domain: 'AccountPool/Proxy',
    owner: 'accounts',
    description: 'Max users bound per subscription account (new bindings only)',
    min: 1,
    max: 1000,
    defaultValue: 8,
    riskTier: 'T1',
  }),
  l1IntSpec({
    id: 'pool_affinity_rate_per_min',
    domain: 'AccountPool/Proxy',
    owner: 'accounts',
    description: 'Max new requests per minute per subscription account before spill',
    min: 1,
    max: 10_000,
    defaultValue: 30,
    riskTier: 'T1',
  }),
  l1IntSpec({
    id: 'pool_affinity_antigravity_inflight',
    domain: 'AccountPool/Proxy',
    owner: 'accounts',
    description: 'Max concurrent Antigravity turns per Google account before spill',
    min: 1,
    max: 100,
    defaultValue: 3,
    riskTier: 'T1',
  }),
  l1IntSpec({
    id: 'pool_affinity_antigravity_rate_per_min',
    domain: 'AccountPool/Proxy',
    owner: 'accounts',
    description: 'Max Antigravity turns per minute per Google account before spill',
    min: 1,
    max: 10_000,
    defaultValue: 20,
    riskTier: 'T1',
  }),
  {
    id: 'auto_dream_model',
    settingKey: 'auto_dream_model',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'app-jobs',
    domain: 'Model/Catalog/Billing',
    description: 'Auto-Dream background consolidator model ID (validated against live catalog on write)',
    schema: z.string().min(1).max(64),
    defaultValue: PLATFORM_DEFAULT_MODEL,
    uiMeta: { kind: 'model' },
  } satisfies ConfigKeySpec<string>,
  l1BoolSpec({
    id: 'desktop_virtual_container',
    l0GateEnvKey: 'OC_DESKTOP_VIRTUAL_CONTAINER',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'identity',
    description: 'Desktop virtual container hot switch (requires L0 OC_DESKTOP_VIRTUAL_CONTAINER=1)',
    defaultValue: false,
    riskTier: 'T1',
  }),
  {
    id: 'desktop_allowlist',
    settingKey: 'desktop_allowlist',
    l0GateEnvKey: 'OC_DESKTOP_VIRTUAL_CONTAINER',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'identity',
    domain: 'Container/Sandbox/RemotePool',
    description: 'Allowed desktop enrollment user UIDs (requires L0 OC_DESKTOP_VIRTUAL_CONTAINER=1)',
    schema: z.array(z.string().trim().regex(UID_RE)).max(10_000),
    defaultValue: [] as string[],
    uiMeta: { kind: 'string_array', max: 10_000 },
  } satisfies ConfigKeySpec<string[]>,
  {
    id: 'log_level',
    settingKey: 'log_level',
    envKey: 'LOG_LEVEL',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T0',
    owner: 'commercial-logging',
    domain: 'Observability/Logging',
    description: 'Master/Egress runtime log level (env = inherit startup LOG_LEVEL)',
    parseEnv: parseLogLevelEnv,
    schema: z.enum(['env', 'trace', 'debug', 'info', 'warn', 'error']),
    defaultValue: 'env',
    uiMeta: { kind: 'enum', enumValues: ['env', 'trace', 'debug', 'info', 'warn', 'error'] },
  } satisfies ConfigKeySpec<'env' | 'trace' | 'debug' | 'info' | 'warn' | 'error'>,
  {
    id: 'legacy_remote_tracks_retirement',
    settingKey: 'legacy_remote_tracks_retirement',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T2',
    owner: 'accounts',
    domain: 'Container/Sandbox/RemotePool',
    description: 'PG-authoritative retirement state for legacy remote tracks (codex-app-server-v1 / cc5-interactive-v1)',
    schema: legacyRemoteTracksRetirementSchema,
    defaultValue: DEFAULT_LEGACY_RETIREMENT_STATE,
    uiMeta: { kind: 'json' },
  } satisfies ConfigKeySpec<z.infer<typeof legacyRemoteTracksRetirementSchema>>,
  {
    id: 'remote_driver_verification_policy',
    settingKey: 'remote_driver_verification_policy',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'accounts',
    domain: 'Container/Sandbox/RemotePool',
    description: 'OCV5-749 R12 remote-driver-v4 verification budget & profile binding policy',
    schema: remoteDriverVerificationPolicySchema,
    defaultValue: DEFAULT_REMOTE_DRIVER_VERIFICATION_POLICY,
    uiMeta: { kind: 'json' },
  } satisfies ConfigKeySpec<z.infer<typeof remoteDriverVerificationPolicySchema>>,
]

// ─── 4. Wave 1 High-Pain Control-Plane Env Keys (15 additional; LOG_LEVEL above) ─

const WAVE1_L1_SPECS: readonly ConfigKeySpec<any>[] = [
  {
    id: 'openclaude_log_level',
    settingKey: 'openclaude_log_level',
    envKey: 'OPENCLAUDE_LOG_LEVEL',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T0',
    owner: 'gateway-core',
    domain: 'Observability/Logging',
    description: 'Shared gateway logger level fallback',
    parseEnv: parseConcreteLogLevelEnv,
    schema: z.enum(['trace', 'debug', 'info', 'warn', 'error']),
    defaultValue: 'info',
    uiMeta: { kind: 'enum', enumValues: ['trace', 'debug', 'info', 'warn', 'error'] },
  } satisfies ConfigKeySpec<'trace' | 'debug' | 'info' | 'warn' | 'error'>,
  l1BoolSpec({
    id: 'provider_health_enforce',
    envKey: 'OC_PROVIDER_HEALTH_ENFORCE',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Enforce 503 blocking for degraded static providers on proxy hot path',
    defaultValue: false,
    riskTier: 'T2',
    parseEnv: parseStrictOneEnv,
  }),
  l1BoolSpec({
    id: 'box_model_api',
    envKey: 'OC_BOX_MODEL_API',
    domain: 'AccountPool/Proxy',
    owner: 'llm-proxy',
    description: 'Enable Box model API proxy routing',
    defaultValue: false,
    riskTier: 'T1',
    parseEnv: parseStrictOneEnv,
  }),
  l1BoolSpec({
    id: 'box_tool_bridge',
    envKey: 'OC_BOX_TOOL_BRIDGE',
    domain: 'AccountPool/Proxy',
    owner: 'llm-proxy',
    description: 'Enable Box tool bridge proxy routing',
    defaultValue: false,
    riskTier: 'T1',
    parseEnv: parseStrictOneEnv,
  }),
  l1BoolSpec({
    id: 'image2_enabled',
    envKey: 'OC_IMAGE2_ENABLED',
    domain: 'Media/Studio/Muse',
    owner: 'billing',
    description: 'Enable Image2 generation pipeline & billing path',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'remote_pool_execution_enabled',
    envKey: 'OC_REMOTE_POOL_EXECUTION_ENABLED',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'accounts',
    description: 'Enable remote brain pool execution routing across catalog & commissioning',
    defaultValue: true,
    riskTier: 'T2',
  }),
  l1BoolSpec({
    id: 'system_actions_enabled',
    envKey: 'OC_SYSTEM_ACTIONS_ENABLED',
    domain: 'System/Assistant',
    owner: 'system-assistant',
    description: 'Enable system assistant internal actions endpoint',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'community_blog_enabled',
    envKey: 'OC_COMMUNITY_BLOG_ENABLED',
    domain: 'Marketplace/Tutorials',
    owner: 'tutorials',
    description: 'Enable community tutorials/blog image endpoints',
    defaultValue: false,
    riskTier: 'T0',
  }),
  l1BoolSpec({
    id: 'idle_sweep_enabled',
    envKey: 'OC_IDLE_SWEEP_DISABLED',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'app-container',
    description: 'Enable periodic idle container sweep (inverted fallback to OC_IDLE_SWEEP_DISABLED)',
    defaultValue: true,
    riskTier: 'T1',
    parseEnv: parseInvertedBoolEnv,
  }),
  l1BoolSpec({
    id: 'commercial_control_plane_disabled',
    envKey: 'COMMERCIAL_CONTROL_PLANE_DISABLED',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Disable commercial control-plane background loops',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'commercial_image_usage_sweep_disabled',
    envKey: 'COMMERCIAL_IMAGE_USAGE_SWEEP_DISABLED',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Disable image usage sweep background scheduler',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'commercial_live_frame_maintenance_disabled',
    envKey: 'COMMERCIAL_LIVE_FRAME_MAINTENANCE_DISABLED',
    domain: 'Infra/Boot',
    owner: 'platform-pg',
    description: 'Disable live frame maintenance background scheduler',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'github_workspace_sweeper_disabled',
    envKey: 'OC_GITHUB_WORKSPACE_SWEEPER_DISABLED',
    domain: 'Infra/Boot',
    owner: 'adapters-github',
    description: 'Disable GitHub workspace cleanup sweeper',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'knowledge_planet_automation_disabled',
    envKey: 'OC_KNOWLEDGE_PLANET_AUTOMATION_DISABLED',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Disable Knowledge Planet automation scheduler',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'remote_driver_drift_disabled',
    envKey: 'OC_REMOTE_DRIVER_DRIFT_DISABLED',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'accounts',
    description: 'Disable remote driver drift verification scheduler',
    defaultValue: false,
    riskTier: 'T1',
  }),
]

// ─── 5. Wave 2 Key L1 Operational Keys ───────────────────────────────────────

const WAVE2_L1_SPECS: readonly ConfigKeySpec<any>[] = [
  // Auth / Security operational L1
  l1BoolSpec({
    id: 'turnstile_enforce',
    envKey: 'TURNSTILE_ENFORCE',
    domain: 'Auth/Security/Secrets',
    owner: 'identity',
    description: 'Enforce Cloudflare Turnstile CAPTCHA verification on auth routes',
    defaultValue: true,
    riskTier: 'T2',
  }),
  l1BoolSpec({
    id: 'require_email_verified',
    envKey: 'REQUIRE_EMAIL_VERIFIED',
    domain: 'Auth/Security/Secrets',
    owner: 'identity',
    description: 'Require email_verified=true before login succeeds',
    defaultValue: false,
    riskTier: 'T1',
  }),

  // Provider Health 8 thresholds + gate TTL + disabled + interval
  l1IntSpec({
    id: 'provider_health_window_min',
    envKey: 'OC_PROVIDER_HEALTH_WINDOW_MIN',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Provider health degradation evaluation window (minutes, 1..120)',
    min: 1,
    max: 120,
    defaultValue: 10,
  }),
  l1IntSpec({
    id: 'provider_health_recover_window_min',
    envKey: 'OC_PROVIDER_HEALTH_RECOVER_WINDOW_MIN',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Provider health recovery evaluation window (minutes, 1..120)',
    min: 1,
    max: 120,
    defaultValue: 5,
  }),
  l1IntSpec({
    id: 'provider_health_min_samples',
    envKey: 'OC_PROVIDER_HEALTH_MIN_SAMPLES',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Minimum non-aborted samples required before degrading a provider',
    min: 1,
    max: 10_000,
    defaultValue: 5,
  }),
  l1NumberSpec({
    id: 'provider_health_degrade_rate',
    envKey: 'OC_PROVIDER_HEALTH_DEGRADE_RATE',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Failure rate threshold (0..1) to degrade a provider',
    min: 0,
    max: 1,
    defaultValue: 0.6,
  }),
  l1IntSpec({
    id: 'provider_health_consec_fails',
    envKey: 'OC_PROVIDER_HEALTH_CONSEC_FAILS',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Consecutive failures required to immediately degrade a provider',
    min: 1,
    max: 10_000,
    defaultValue: 8,
  }),
  l1NumberSpec({
    id: 'provider_health_recover_rate',
    envKey: 'OC_PROVIDER_HEALTH_RECOVER_RATE',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Failure rate ceiling (0..1) in recovery window to restore healthy status',
    min: 0,
    max: 1,
    defaultValue: 0.2,
  }),
  l1IntSpec({
    id: 'provider_health_latency_aux_consec',
    envKey: 'OC_PROVIDER_HEALTH_LATENCY_AUX_CONSEC',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Consecutive latency-probe failures that lower the degrade rate threshold',
    min: 1,
    max: 10_000,
    defaultValue: 3,
  }),
  l1NumberSpec({
    id: 'provider_health_degrade_rate_aux',
    envKey: 'OC_PROVIDER_HEALTH_DEGRADE_RATE_AUX',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Lowered failure rate threshold (0..1) when latency auxiliary signal is active',
    min: 0,
    max: 1,
    defaultValue: 0.5,
  }),
  l1IntSpec({
    id: 'provider_health_gate_ttl_ms',
    envKey: 'OC_PROVIDER_HEALTH_GATE_TTL_MS',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'In-process TTL cache duration (ms) for provider health gate snapshots',
    min: 0,
    max: 300_000,
    defaultValue: 15_000,
  }),
  l1BoolSpec({
    id: 'provider_health_disabled',
    envKey: 'OC_PROVIDER_HEALTH_DISABLED',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Disable provider health evaluation scheduler',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'provider_health_interval_ms',
    envKey: 'OC_PROVIDER_HEALTH_INTERVAL_MS',
    domain: 'AccountPool/Proxy',
    owner: 'provider-ops',
    description: 'Provider health evaluation scheduler tick interval (ms)',
    min: 5_000,
    max: 3_600_000,
    defaultValue: 60_000,
  }),

  // Background scheduler disabled & interval knobs
  l1BoolSpec({
    id: 'commercial_account_slot_reaper_disabled',
    envKey: 'COMMERCIAL_ACCOUNT_SLOT_REAPER_DISABLED',
    domain: 'Infra/Boot',
    owner: 'accounts',
    description: 'Disable account slot lease reaper scheduler',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'commercial_account_slot_reaper_interval_ms',
    envKey: 'COMMERCIAL_ACCOUNT_SLOT_REAPER_INTERVAL_MS',
    domain: 'Infra/Boot',
    owner: 'accounts',
    description: 'Account slot lease reaper interval (ms)',
    min: 5_000,
    max: 3_600_000,
    defaultValue: 60_000,
  }),
  l1BoolSpec({
    id: 'commercial_cooldown_recovery_disabled',
    envKey: 'COMMERCIAL_COOLDOWN_RECOVERY_DISABLED',
    domain: 'Infra/Boot',
    owner: 'accounts',
    description: 'Disable account cooldown recovery scheduler',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'commercial_cooldown_recovery_interval_ms',
    envKey: 'COMMERCIAL_COOLDOWN_RECOVERY_INTERVAL_MS',
    domain: 'Infra/Boot',
    owner: 'accounts',
    description: 'Account cooldown recovery interval (ms)',
    min: 5_000,
    max: 3_600_000,
    defaultValue: 60_000,
  }),
  l1BoolSpec({
    id: 'commercial_cron_wake_disabled',
    envKey: 'COMMERCIAL_CRON_WAKE_DISABLED',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Disable cron container wake scheduler',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'commercial_cron_wake_cooldown_min',
    envKey: 'COMMERCIAL_CRON_WAKE_COOLDOWN_MIN',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Minimum cooldown minutes between cron container wakes',
    min: 1,
    max: 1440,
    defaultValue: 5,
  }),
  l1IntSpec({
    id: 'commercial_cron_wake_max_per_tick',
    envKey: 'COMMERCIAL_CRON_WAKE_MAX_PER_TICK',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Max containers woken per cron wake tick',
    min: 1,
    max: 500,
    defaultValue: 10,
  }),
  l1BoolSpec({
    id: 'commercial_onboarding_disabled',
    envKey: 'COMMERCIAL_ONBOARDING_DISABLED',
    domain: 'Infra/Boot',
    owner: 'inbox',
    description: 'Disable onboarding scheduler loop',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'commercial_onboarding_interval_ms',
    envKey: 'COMMERCIAL_ONBOARDING_INTERVAL_MS',
    domain: 'Infra/Boot',
    owner: 'inbox',
    description: 'Onboarding scheduler tick interval (ms)',
    min: 10_000,
    max: 86_400_000,
    defaultValue: 300_000,
  }),
  l1BoolSpec({
    id: 'commercial_refresh_events_sweep_disabled',
    envKey: 'COMMERCIAL_REFRESH_EVENTS_SWEEP_DISABLED',
    domain: 'Infra/Boot',
    owner: 'accounts',
    description: 'Disable OAuth refresh events sweeper',
    defaultValue: false,
  }),
  l1BoolSpec({
    id: 'commercial_tape_materialization_disabled',
    envKey: 'COMMERCIAL_TAPE_MATERIALIZATION_DISABLED',
    domain: 'Infra/Boot',
    owner: 'platform-pg',
    description: 'Disable turn-tape materialization scheduler',
    defaultValue: false,
  }),
  l1BoolSpec({
    id: 'commercial_turn_dispatch_reconciler_disabled',
    envKey: 'COMMERCIAL_TURN_DISPATCH_RECONCILER_DISABLED',
    domain: 'Infra/Boot',
    owner: 'dispatch',
    description: 'Disable turn dispatch reconciler scheduler',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'commercial_turn_dispatch_reconciler_interval_ms',
    envKey: 'COMMERCIAL_TURN_DISPATCH_RECONCILER_INTERVAL_MS',
    domain: 'Infra/Boot',
    owner: 'dispatch',
    description: 'Turn dispatch reconciler tick interval (ms)',
    min: 5_000,
    max: 3_600_000,
    defaultValue: 30_000,
  }),
  l1IntSpec({
    id: 'commercial_turn_dispatch_stuck_ms',
    envKey: 'COMMERCIAL_TURN_DISPATCH_STUCK_MS',
    domain: 'Infra/Boot',
    owner: 'dispatch',
    description: 'Threshold (ms) before a dispatched turn is considered stuck',
    min: 10_000,
    max: 3_600_000,
    defaultValue: 120_000,
  }),
  l1BoolSpec({
    id: 'commercial_antigravity_reconciler_disabled',
    envKey: 'COMMERCIAL_ANTIGRAVITY_RECONCILER_DISABLED',
    domain: 'AccountPool/Proxy',
    owner: 'accounts',
    description: 'Disable Antigravity account reconciler',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'commercial_antigravity_reconciler_interval_ms',
    envKey: 'COMMERCIAL_ANTIGRAVITY_RECONCILER_INTERVAL_MS',
    domain: 'AccountPool/Proxy',
    owner: 'accounts',
    description: 'Antigravity account reconciler tick interval (ms)',
    min: 5_000,
    max: 86_400_000,
    defaultValue: 60_000,
  }),
  l1BoolSpec({
    id: 'desktop_enroll_sweep_disabled',
    envKey: 'OC_DESKTOP_ENROLL_SWEEP_DISABLED',
    domain: 'Infra/Boot',
    owner: 'identity',
    description: 'Disable expired desktop enrollment sweeper',
    defaultValue: false,
  }),
  l1BoolSpec({
    id: 'migration_reconciler_disabled',
    envKey: 'OC_MIGRATION_RECONCILER_DISABLED',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Disable container migration reconciler scheduler',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'commercial_live_frame_maintenance_interval_ms',
    envKey: 'COMMERCIAL_LIVE_FRAME_MAINTENANCE_INTERVAL_MS',
    domain: 'Infra/Boot',
    owner: 'platform-pg',
    description: 'Live frame maintenance tick interval (ms)',
    min: 5_000,
    max: 86_400_000,
    defaultValue: 60_000,
  }),
  l1IntSpec({
    id: 'commercial_live_frame_prune_max_batches',
    envKey: 'COMMERCIAL_LIVE_FRAME_PRUNE_MAX_BATCHES',
    domain: 'Infra/Boot',
    owner: 'platform-pg',
    description: 'Max batches pruned per live frame maintenance tick',
    min: 1,
    max: 500,
    defaultValue: 20,
  }),
  l1IntSpec({
    id: 'commercial_live_frame_retire_min_age_ms',
    envKey: 'COMMERCIAL_LIVE_FRAME_RETIRE_MIN_AGE_MS',
    domain: 'Infra/Boot',
    owner: 'platform-pg',
    description: 'Minimum age (ms) before retiring live turn frames',
    min: 1_000,
    max: 86_400_000,
    defaultValue: 300_000,
  }),
  l1IntSpec({
    id: 'commercial_inbox_email_interval_ms',
    envKey: 'COMMERCIAL_INBOX_EMAIL_INTERVAL_MS',
    domain: 'Infra/Boot',
    owner: 'inbox',
    description: 'Inbox email notification dispatch interval (ms)',
    min: 5_000,
    max: 86_400_000,
    defaultValue: 60_000,
  }),

  // Muse / Studio / Sites / Voice / Pool / ClawHub operational quotas
  l1BoolSpec({
    id: 'muse_bridge_enabled',
    envKey: 'OC_MUSE_BRIDGE_ENABLED',
    domain: 'Media/Studio/Muse',
    owner: 'muse',
    description: 'Enable Muse media bridge routes and hub',
    defaultValue: false,
  }),
  {
    id: 'muse_video_backend',
    settingKey: 'muse_video_backend',
    envKey: 'OC_MUSE_VIDEO_BACKEND',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'muse',
    domain: 'Media/Studio/Muse',
    description: 'Muse video routing backend mode',
    parseEnv: (raw) => {
      const v = raw?.trim()
      if (v === 'hatch' || v === 'box-exec' || v === 'hatch-with-box-fallback') return v
      return undefined
    },
    schema: z.enum(['hatch', 'box-exec', 'hatch-with-box-fallback']),
    defaultValue: 'hatch',
    uiMeta: { kind: 'enum', enumValues: ['hatch', 'box-exec', 'hatch-with-box-fallback'] },
  } satisfies ConfigKeySpec<'hatch' | 'box-exec' | 'hatch-with-box-fallback'>,
  l1BoolSpec({
    id: 'muse_box_exec_fallback_hatch',
    envKey: 'OC_MUSE_BOX_EXEC_FALLBACK_HATCH',
    domain: 'Media/Studio/Muse',
    owner: 'muse',
    description: 'Allow Box Exec Muse video jobs to fall back to hatch bridge when down',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'muse_concurrency',
    envKey: 'OC_MUSE_CONCURRENCY',
    domain: 'Media/Studio/Muse',
    owner: 'muse',
    description: 'Site-wide concurrent Muse jobs (1..32)',
    min: 1,
    max: 32,
    defaultValue: 1,
  }),
  l1IntSpec({
    id: 'muse_queue_max',
    envKey: 'OC_MUSE_QUEUE_MAX',
    domain: 'Media/Studio/Muse',
    owner: 'muse',
    description: 'Site-wide maximum queued Muse jobs (1..1000)',
    min: 1,
    max: 1_000,
    defaultValue: 3,
  }),
  l1IntSpec({
    id: 'muse_image_per_hour',
    envKey: 'OC_MUSE_IMAGE_PER_HOUR',
    domain: 'Media/Studio/Muse',
    owner: 'muse',
    description: 'Per-user hourly Muse image quota',
    min: 1,
    max: 10_000,
    defaultValue: 20,
  }),
  l1IntSpec({
    id: 'muse_image_per_day',
    envKey: 'OC_MUSE_IMAGE_PER_DAY',
    domain: 'Media/Studio/Muse',
    owner: 'muse',
    description: 'Per-user daily Muse image quota',
    min: 1,
    max: 100_000,
    defaultValue: 100,
  }),
  l1IntSpec({
    id: 'muse_video_per_hour',
    envKey: 'OC_MUSE_VIDEO_PER_HOUR',
    domain: 'Media/Studio/Muse',
    owner: 'muse',
    description: 'Per-user hourly Muse video quota',
    min: 1,
    max: 10_000,
    defaultValue: 10,
  }),
  l1IntSpec({
    id: 'muse_video_per_day',
    envKey: 'OC_MUSE_VIDEO_PER_DAY',
    domain: 'Media/Studio/Muse',
    owner: 'muse',
    description: 'Per-user daily Muse video quota',
    min: 1,
    max: 100_000,
    defaultValue: 50,
  }),
  l1BoolSpec({
    id: 'studio_enabled',
    envKey: 'OC_STUDIO_ENABLED',
    domain: 'Media/Studio/Muse',
    owner: 'media-studio',
    description: 'Enable Media Studio routes and compose workers',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'studio_compose_concurrency',
    envKey: 'OC_STUDIO_COMPOSE_CONCURRENCY',
    domain: 'Media/Studio/Muse',
    owner: 'media-studio',
    description: 'Site-wide concurrent Media Studio compose containers (1..8)',
    min: 1,
    max: 8,
    defaultValue: 2,
  }),
  l1BoolSpec({
    id: 'sites_enabled',
    envKey: 'OC_SITES_ENABLED',
    domain: 'Connector/Site/Literature',
    owner: 'sites',
    description: 'Enable persistent static Sites hosting',
    defaultValue: false,
  }),
  l1IntSpec({
    id: 'sites_max_per_user',
    envKey: 'OC_SITES_MAX_PER_USER',
    domain: 'Connector/Site/Literature',
    owner: 'sites',
    description: 'Maximum hosted static sites per user',
    min: 1,
    max: 10_000,
    defaultValue: 20,
  }),
  l1IntSpec({
    id: 'sites_max_site_bytes',
    envKey: 'OC_SITES_MAX_SITE_BYTES',
    domain: 'Connector/Site/Literature',
    owner: 'sites',
    description: 'Maximum bundle size per hosted site in bytes (up to 256 MiB)',
    min: 1,
    max: 256 * 1024 * 1024,
    defaultValue: 50 * 1024 * 1024,
  }),
  {
    id: 'voice_asr_model',
    settingKey: 'voice_asr_model',
    envKey: 'VOICE_ASR_MODEL',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T0',
    owner: 'interface-ws',
    domain: 'Media/Studio/Muse',
    description: 'Voice streaming ASR model identifier',
    parseEnv: parseStringEnv,
    schema: z.string().trim().min(1).max(64),
    defaultValue: 'nova-3',
    uiMeta: { kind: 'string' },
  } satisfies ConfigKeySpec<string>,
  {
    id: 'voice_asr_language',
    settingKey: 'voice_asr_language',
    envKey: 'VOICE_ASR_LANGUAGE',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T0',
    owner: 'interface-ws',
    domain: 'Media/Studio/Muse',
    description: 'Voice ASR language hint',
    parseEnv: parseStringEnv,
    schema: z.string().trim().min(2).max(16),
    defaultValue: 'multi',
    uiMeta: { kind: 'string' },
  } satisfies ConfigKeySpec<string>,
  {
    id: 'voice_polish_model',
    settingKey: 'voice_polish_model',
    envKey: 'VOICE_POLISH_MODEL',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T0',
    owner: 'interface-ws',
    domain: 'Media/Studio/Muse',
    description: 'Voice transcript polishing model identifier',
    parseEnv: parseStringEnv,
    schema: z.string().trim().min(1).max(64),
    defaultValue: PLATFORM_DEFAULT_MODEL,
    uiMeta: { kind: 'model' },
  } satisfies ConfigKeySpec<string>,
  l1IntSpec({
    id: 'voice_max_seconds',
    envKey: 'VOICE_MAX_SECONDS',
    domain: 'Media/Studio/Muse',
    owner: 'interface-ws',
    description: 'Max duration per voice transcription session (seconds)',
    min: 1,
    max: 300,
    defaultValue: 300,
    riskTier: 'T0',
  }),
  l1IntSpec({
    id: 'voice_max_per_user',
    envKey: 'VOICE_MAX_PER_USER',
    domain: 'Media/Studio/Muse',
    owner: 'interface-ws',
    description: 'Max concurrent voice transcription sessions per user',
    min: 1,
    max: 10,
    defaultValue: 3,
    riskTier: 'T0',
  }),
  l1IntSpec({
    id: 'voice_max_global',
    envKey: 'VOICE_MAX_GLOBAL',
    domain: 'Media/Studio/Muse',
    owner: 'interface-ws',
    description: 'Max global concurrent voice transcription sessions',
    min: 1,
    max: 500,
    defaultValue: 100,
    riskTier: 'T0',
  }),
  l1IntSpec({
    id: 'minimax_media_window_max_calls',
    envKey: 'OC_MINIMAX_MEDIA_WINDOW_MAX_CALLS',
    domain: 'Media/Studio/Muse',
    owner: 'adapters-providers',
    description: 'Global 5-hour soft cap on MiniMax media API calls (0 = unlimited)',
    min: 0,
    max: 1_000_000,
    defaultValue: 0,
  }),
  l1IntSpec({
    id: 'account_slot_lease_ttl_ms',
    envKey: 'ACCOUNT_SLOT_LEASE_TTL_MS',
    domain: 'AccountPool/Proxy',
    owner: 'accounts',
    description: 'Account pool slot lease TTL (ms)',
    min: 1_000,
    max: 3_600_000,
    defaultValue: 120_000,
  }),
  l1IntSpec({
    id: 'codex_session_max_ms',
    envKey: 'CODEX_SESSION_MAX_MS',
    domain: 'AccountPool/Proxy',
    owner: 'accounts',
    description: 'Maximum Codex session lifetime (ms)',
    min: 10_000,
    max: 86_400_000,
    defaultValue: 3_600_000,
  }),
  l1IntSpec({
    id: 'ws_max_per_user',
    envKey: 'OC_WS_MAX_PER_USER',
    domain: 'Infra/Boot',
    owner: 'interface-ws',
    description: 'Maximum concurrent chat WebSocket connections per user',
    min: 1,
    max: 100,
    defaultValue: 8,
  }),
  l1IntSpec({
    id: 'container_preview_max_sessions',
    envKey: 'OC_CONTAINER_PREVIEW_MAX_SESSIONS',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'interface-ws',
    description: 'Maximum global concurrent container web preview sessions',
    min: 1,
    max: 1_000,
    defaultValue: 50,
  }),
  l1IntSpec({
    id: 'live_browser_max_sessions',
    envKey: 'OC_LIVE_BROWSER_MAX_SESSIONS',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'interface-ws',
    description: 'Maximum global concurrent live browser stream sessions',
    min: 1,
    max: 1_000,
    defaultValue: 20,
  }),
  l1IntSpec({
    id: 'antigravity_max_inflight_per_route',
    envKey: 'OC_ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE',
    domain: 'AccountPool/Proxy',
    owner: 'llm-proxy',
    description: 'Per-route Antigravity primary relay concurrency cap (0 = unlimited)',
    min: 0,
    max: 1_000,
    defaultValue: 0,
  }),
  l1IntSpec({
    id: 'antigravity_aux_max_inflight_per_route',
    envKey: 'OC_ANTIGRAVITY_AUX_MAX_INFLIGHT_PER_ROUTE',
    domain: 'AccountPool/Proxy',
    owner: 'llm-proxy',
    description: 'Per-route Antigravity auxiliary relay concurrency cap (0 = unlimited)',
    min: 0,
    max: 1_000,
    defaultValue: 0,
  }),
  {
    id: 'clawhub_registry',
    settingKey: 'clawhub_registry',
    envKey: 'CLAWHUB_REGISTRY',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'storage',
    domain: 'Marketplace/Tutorials',
    description: 'ClawHub skill registry base URL',
    parseEnv: parseStringEnv,
    schema: z.string().trim().url().max(256),
    defaultValue: 'https://clawhub.ai',
    uiMeta: { kind: 'string' },
  } satisfies ConfigKeySpec<string>,
  l1BoolSpec({
    id: 'durable_metric_rollups',
    envKey: 'OC_DURABLE_METRIC_ROLLUPS',
    domain: 'Observability/Logging',
    owner: 'provider-ops',
    description: 'Enable durable metric rollup persistence',
    defaultValue: true,
    riskTier: 'T0',
  }),
  l1BoolSpec({
    id: 'intelligent_ui',
    envKey: 'OC_INTELLIGENT_UI',
    domain: 'Web/Features',
    owner: 'sessions',
    description: 'Enable Intelligent UI generation',
    defaultValue: true,
    riskTier: 'T0',
  }),
  l1BoolSpec({
    id: 'input_prediction',
    envKey: 'OC_INPUT_PREDICTION',
    domain: 'Web/Features',
    owner: 'sessions',
    description: 'Enable composer input prediction',
    defaultValue: false,
    riskTier: 'T0',
  }),
  l1BoolSpec({
    id: 'wechat_broker_enabled',
    envKey: 'WECHAT_BROKER_ENABLED',
    domain: 'Inbox/Channels/Notifications',
    owner: 'adapters-channels',
    description: 'Enable WeChat broker architecture path',
    defaultValue: false,
  }),
  l1BoolSpec({
    id: 'file_proxy_enabled',
    envKey: 'FILE_PROXY_ENABLED',
    domain: 'Connector/Site/Literature',
    owner: 'interface-http',
    description: 'Enable container file proxy endpoint',
    defaultValue: true,
  }),
  l1BoolSpec({
    id: 'feature_remote_ssh',
    envKey: 'FEATURE_REMOTE_SSH',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'compute-pool',
    description: 'Enable remote SSH compute host feature',
    defaultValue: false,
  }),
]

// ─── 6. Wave 3 L2 Cross-Process Keys (Projected to Containers & Browser) ─────

const WAVE3_L2_SPECS: readonly ConfigKeySpec<any>[] = [
  // 6 UI feature flags -> `features.*`
  l2FeatureSpec({
    id: 'feature_chips',
    envKey: 'OC_P5_CHIPS',
    wireKey: 'chips',
    description: 'P5b remember/save-as-skill chips on finished assistant messages',
    defaultValue: false,
  }),
  l2FeatureSpec({
    id: 'feature_recipe_schedule',
    envKey: 'OC_P5_RECIPE_SCHEDULE',
    wireKey: 'recipeSchedule',
    description: 'P5c one-click scheduled recipes on project home',
    defaultValue: false,
  }),
  l2FeatureSpec({
    id: 'feature_unfiled_suggest',
    envKey: 'OC_P5_UNFILED_SUGGEST',
    wireKey: 'unfiledSuggest',
    description: 'P5 project suggestion for unfiled chats',
    defaultValue: false,
  }),
  l2FeatureSpec({
    id: 'feature_timeline_shadow',
    envKey: 'OC_TIMELINE_LIFECYCLE_SHADOW',
    wireKey: 'timelineShadow',
    description: 'OCV5-630 timeline lifecycle projector shadow comparison',
    defaultValue: false,
  }),
  l2FeatureSpec({
    id: 'feature_taskboard',
    envKey: 'OC_TASKBOARD_ENABLED',
    wireKey: 'taskboard',
    description: 'Taskboard UI & API availability (replaces frozen VITE_TASKBOARD_ENABLED)',
    defaultValue: true,
    parseEnv: (raw) => {
      if (raw === undefined || raw.trim() === '') return undefined
      return raw.trim() !== '0' && raw.trim().toLowerCase() !== 'false'
    },
  }),
  l2FeatureSpec({
    id: 'feature_filecard_sniff',
    envKey: 'VITE_OC_FILECARD_SNIFF',
    wireKey: 'filecardSniff',
    description: 'FileCard MIME sniffing UI flag (unfreezes VITE_OC_FILECARD_SNIFF)',
    defaultValue: false,
  }),

  // 18 DELEGATE_KNOB_CONTAINER_ENV_KEYS -> `runtime.*`
  l2RuntimeIntSpec({
    id: 'delegate_max_concurrent',
    envKey: 'OPENCLAUDE_DELEGATE_MAX_CONCURRENT',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Max concurrent subagent delegations per container',
    min: 1,
    max: 64,
    defaultValue: 6,
  }),
  l2RuntimeIntSpec({
    id: 'delegate_review_reserved_slots',
    envKey: 'OPENCLAUDE_DELEGATE_REVIEW_RESERVED_SLOTS',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Reserved delegation slots for reviewer subagents',
    min: 0,
    max: 32,
    defaultValue: 1,
  }),
  l2RuntimeIntSpec({
    id: 'delegate_max_per_parent',
    envKey: 'OPENCLAUDE_DELEGATE_MAX_PER_PARENT',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Max concurrent delegations spawned by a single parent turn',
    min: 1,
    max: 64,
    defaultValue: 6,
  }),
  l2RuntimeIntSpec({
    id: 'team_member_delegations_per_turn',
    envKey: 'OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Max team member delegations per turn',
    min: 0,
    max: 64,
    defaultValue: 4,
  }),
  l2RuntimeIntSpec({
    id: 'hidden_delegations_per_turn',
    envKey: 'OPENCLAUDE_HIDDEN_DELEGATIONS_PER_TURN',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Max hidden delegations per turn',
    min: 0,
    max: 64,
    defaultValue: 2,
  }),
  l2RuntimeIntSpec({
    id: 'delegate_queue_wait_ms',
    envKey: 'OPENCLAUDE_DELEGATE_QUEUE_WAIT_MS',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Max queue wait time (ms) for a delegation slot',
    min: 1_000,
    max: 600_000,
    defaultValue: 120_000,
  }),
  l2RuntimeBoolSpec({
    id: 'delegate_sm',
    envKey: 'OC_DELEGATE_SM',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable delegation state machine',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'delegate_durable',
    envKey: 'OC_DELEGATE_DURABLE',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable durable delegation persistence',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'delegate_notifier',
    envKey: 'OC_DELEGATE_NOTIFIER',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable delegation completion notifier',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'delegate_cutover',
    envKey: 'OC_DELEGATE_CUTOVER',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable delegation cutover protocol',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'delegate_inflight_surface',
    envKey: 'OC_DELEGATE_INFLIGHT_SURFACE',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable inflight delegation surface tracking',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'delegate_inline_push_ccb',
    envKey: 'OC_DELEGATE_INLINE_PUSH_CCB',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable inline delegation push for CCB',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'delegate_inline_push_codex',
    envKey: 'OC_DELEGATE_INLINE_PUSH_CODEX',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable inline delegation push for Codex',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'delegate_cursor_mcp_wait',
    envKey: 'OC_DELEGATE_CURSOR_MCP_WAIT',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable delegation Cursor MCP wait synchronization',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'cursor_sand_official_cc',
    envKey: 'OC_CURSOR_SAND_OFFICIAL_CC',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable Cursor sandbox official CC path',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'cursor_sand_box_cc',
    envKey: 'OC_CURSOR_SAND_BOX_CC',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable Cursor sandbox Box CC path',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'box_interactive_master',
    envKey: 'OC_BOX_INTERACTIVE_MASTER',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable Box interactive master delegation mode',
    defaultValue: false,
  }),
  l2RuntimeBoolSpec({
    id: 'ccb_official_cc',
    envKey: 'OC_CCB_OFFICIAL_CC',
    domain: 'Delegation/Swarm',
    owner: 'gateway-delegation',
    description: 'Enable CCB official Claude Code path',
    defaultValue: false,
  }),

  // Workspace / Observability / Retention / Swarm / Advisor / ActionPolicy -> `runtime.*`
  l2RuntimeBoolSpec({
    id: 'tool_failure_audit',
    envKey: 'OC_TOOL_FAILURE_AUDIT',
    domain: 'Observability/Logging',
    owner: 'gateway-master-client',
    description: 'Report container tool failure audit events to master',
    defaultValue: false,
    riskTier: 'T0',
  }),
  l2RuntimeBoolSpec({
    id: 'project_context',
    envKey: 'OC_PROJECT_CONTEXT',
    domain: 'Workspace/Skills/Memory',
    owner: 'gateway-session',
    description: 'Enable project context runtime injection',
    defaultValue: false,
    riskTier: 'T0',
  }),
  l2RuntimeBoolSpec({
    id: 'p5_project_search',
    envKey: 'OC_P5_PROJECT_SEARCH',
    domain: 'Workspace/Skills/Memory',
    owner: 'gateway-session',
    description: 'Enable P5a project file search',
    defaultValue: false,
    riskTier: 'T0',
  }),
  l2RuntimeBoolSpec({
    id: 'research_workspace',
    envKey: 'OC_RESEARCH_WORKSPACE',
    domain: 'Workspace/Skills/Memory',
    owner: 'research',
    description: 'Enable Research workspace integration in containers',
    defaultValue: false,
    riskTier: 'T0',
  }),
  l2RuntimeBoolSpec({
    id: 'local_observability_retention',
    envKey: 'OC_LOCAL_OBSERVABILITY_RETENTION',
    domain: 'Observability/Logging',
    owner: 'gateway-runtime',
    description: 'Enable local observability retention sweeper inside containers',
    defaultValue: true,
    riskTier: 'T0',
  }),
  l2RuntimeIntSpec({
    id: 'local_event_retention_days',
    envKey: 'OC_LOCAL_EVENT_RETENTION_DAYS',
    domain: 'Observability/Logging',
    owner: 'gateway-runtime',
    description: 'Container local event retention period in days',
    min: 1,
    max: 365,
    defaultValue: 14,
    riskTier: 'T0',
  }),
  l2RuntimeIntSpec({
    id: 'local_usage_retention_days',
    envKey: 'OC_LOCAL_USAGE_RETENTION_DAYS',
    domain: 'Observability/Logging',
    owner: 'gateway-runtime',
    description: 'Container local usage retention period in days',
    min: 1,
    max: 365,
    defaultValue: 30,
    riskTier: 'T0',
  }),
  l2RuntimeBoolSpec({
    id: 'redact_tool_event_previews',
    envKey: 'OC_REDACT_TOOL_EVENT_PREVIEWS',
    domain: 'Auth/Security/Secrets',
    owner: 'gateway-session',
    description: 'Redact sensitive payloads in persisted tool event previews',
    defaultValue: true,
    riskTier: 'T1',
  }),
  l2RuntimeIntSpec({
    id: 'max_concurrent_local_swarms',
    envKey: 'OC_MAX_CONCURRENT_LOCAL_SWARMS',
    domain: 'Delegation/Swarm',
    owner: 'gateway-runtime',
    description: 'Max concurrent local swarms per container',
    min: 1,
    max: 16,
    defaultValue: 2,
    riskTier: 'T1',
  }),
  l2RuntimeBoolSpec({
    id: 'capsule_runtime_enabled',
    envKey: 'OC_CAPSULE_RUNTIME_ENABLED',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'gateway-runtime',
    description: 'Enable engine state capsule runtime inside containers',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l2RuntimeBoolSpec({
    id: 'market_skill_usage',
    envKey: 'OC_MARKET_SKILL_USAGE',
    domain: 'Marketplace/Tutorials',
    owner: 'gateway-master-client',
    description: 'Enable marketplace skill usage telemetry reporting',
    defaultValue: true,
    riskTier: 'T0',
  }),
  {
    id: 'skill_shadow_sample_rate',
    settingKey: 'skill_shadow_sample_rate',
    envKey: 'OC_SKILL_SHADOW_SAMPLE_RATE',
    tier: 'L2',
    sensitivity: 'internal',
    riskTier: 'T0',
    owner: 'gateway-master-client',
    domain: 'Workspace/Skills/Memory',
    description: 'Sampling rate (0..1) for container skill shadow reporting',
    parseEnv: parseFloatEnv,
    schema: z.number().min(0).max(1),
    defaultValue: 0,
    containerProjection: {
      wireKey: 'OC_SKILL_SHADOW_SAMPLE_RATE',
      surface: 'runtime',
    },
    uiMeta: { kind: 'number', min: 0, max: 1 },
  } satisfies ConfigKeySpec<number>,
  l2RuntimeBoolSpec({
    id: 'container_preview_enabled',
    envKey: 'OC_CONTAINER_PREVIEW_ENABLED',
    domain: 'Container/Sandbox/RemotePool',
    owner: 'gateway-runtime',
    description: 'Enable container web preview inside V5 containers',
    defaultValue: true,
    riskTier: 'T0',
  }),
  l2RuntimeBoolSpec({
    id: 'prompt_queue_v1',
    envKey: 'OC_PROMPT_QUEUE_V1',
    domain: 'Workspace/Skills/Memory',
    owner: 'gateway-turn',
    description: 'Enable V5 prompt queue runtime in containers',
    defaultValue: false,
    riskTier: 'T1',
  }),
  {
    id: 'advisor_open_engines',
    settingKey: 'advisor_open_engines',
    envKey: 'OC_ADVISOR_OPEN_ENGINES',
    tier: 'L2',
    sensitivity: 'internal',
    riskTier: 'T0',
    owner: 'gateway-advisor',
    domain: 'Delegation/Swarm',
    description: 'Advisor engines open for collaboration (codex, antigravity)',
    parseEnv: parseAdvisorOpenEnginesEnv,
    schema: z.array(z.enum(['codex', 'antigravity'])).max(4),
    defaultValue: [] as ('codex' | 'antigravity')[],
    containerProjection: {
      wireKey: 'OC_ADVISOR_OPEN_ENGINES',
      surface: 'runtime',
    },
    uiMeta: { kind: 'string_array', max: 4 },
  } satisfies ConfigKeySpec<('codex' | 'antigravity')[]>,
  l2RuntimeBoolSpec({
    id: 'action_policy_enabled',
    envKey: 'OPENCLAUDE_ACTION_POLICY',
    domain: 'Auth/Security/Secrets',
    owner: 'gateway-runtime',
    description: 'Enable external action-policy enforcement in container gateway',
    defaultValue: true,
    riskTier: 'T1',
  }),
  l2RuntimeBoolSpec({
    id: 'upload_retention_enabled',
    envKey: 'OC_UPLOAD_RETENTION_ENABLED',
    domain: 'Workspace/Skills/Memory',
    owner: 'gateway-runtime',
    description: 'Enable periodic upload retention cleanup inside containers',
    defaultValue: true,
    riskTier: 'T0',
  }),
  l2RuntimeBoolSpec({
    id: 'selfhost_engine_local_turns',
    envKey: 'OC_SELFHOST_ENGINE_LOCAL_TURNS',
    domain: 'Delegation/Swarm',
    owner: 'app-container',
    description: 'Enable selfhost local engine turns inside containers',
    defaultValue: false,
    riskTier: 'T1',
  }),
  {
    id: 'secondary_model',
    settingKey: 'secondary_model',
    envKey: 'OPENCLAUDE_SECONDARY_MODEL',
    tier: 'L2',
    sensitivity: 'internal',
    riskTier: 'T0',
    owner: 'app-container',
    domain: 'Model/Catalog/Billing',
    description: 'Auxiliary secondary model hint projected to containers',
    parseEnv: parseStringEnv,
    schema: z.string().trim().max(128),
    defaultValue: '',
    containerProjection: {
      wireKey: 'OPENCLAUDE_SECONDARY_MODEL',
      surface: 'runtime',
    },
    uiMeta: { kind: 'string' },
  } satisfies ConfigKeySpec<string>,
  l2RuntimeIntSpec({
    id: 'embedding_batch_size',
    envKey: 'EMBEDDING_BATCH_SIZE',
    domain: 'Workspace/Skills/Memory',
    owner: 'mcp-memory',
    description: 'Core-memory embedding batch size',
    min: 1,
    max: 256,
    defaultValue: 32,
    riskTier: 'T0',
  }),
  l2RuntimeBoolSpec({
    id: 'lossless_turn_tape_runtime_batching',
    envKey: 'LOSSLESS_TURN_TAPE_RUNTIME_BATCHING',
    domain: 'Infra/Boot',
    owner: 'gateway-runtime',
    description: 'Enable lossless turn-tape runtime batching in containers',
    defaultValue: false,
    riskTier: 'T1',
  }),

  // Per-UID allowlist L2 keys (strict cross-tenant isolation: ONLY boolean for scope.uid!)
  {
    id: 'box_gpt_web_container_allowed',
    settingKey: 'box_gpt_web_container_allowed',
    envKey: 'OC_BOX_GPT_WEB_CONTAINER_ALLOWED',
    tier: 'L2',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'adapters-providers',
    domain: 'AccountPool/Proxy',
    description: 'Per-UID allowlist governing Box GPT Web availability inside user containers',
    parseEnv: parsePerUidBoolEnv,
    schema: perUidPolicySchema,
    defaultValue: { enabled: false, allowedUids: [] as string[] },
    containerProjection: {
      wireKey: 'OC_BOX_GPT_WEB_CONTAINER_ALLOWED',
      surface: 'runtime',
      projectForUser: (val, scope) =>
        val.enabled && (scope.role === 'admin' || val.allowedUids.includes(scope.uid)),
    },
    uiMeta: { kind: 'json' },
  } satisfies ConfigKeySpec<PerUidPolicy>,
  {
    id: 'selfhost_remote_pool_v4_enabled',
    settingKey: 'selfhost_remote_pool_v4_enabled',
    envKey: 'OC_SELFHOST_REMOTE_POOL_V4_ENABLED',
    tier: 'L2',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'accounts',
    domain: 'Container/Sandbox/RemotePool',
    description: 'Per-UID allowlist governing selfhost remote pool V4 lane inside user containers',
    parseEnv: parsePerUidBoolEnv,
    schema: perUidPolicySchema,
    defaultValue: { enabled: false, allowedUids: [] as string[] },
    containerProjection: {
      wireKey: 'OC_SELFHOST_REMOTE_POOL_V4_ENABLED',
      surface: 'runtime',
      projectForUser: (val, scope) =>
        val.enabled && (val.allowedUids.length === 0 || val.allowedUids.includes(scope.uid)),
    },
    uiMeta: { kind: 'json' },
  } satisfies ConfigKeySpec<PerUidPolicy>,
]

// ─── 7. OCV5-1166 U5 — flavor-agnostic instance configuration keys ───────────
//
// Replaces hard-coded `flavor === 'selfhost'` forks with ConfigRegistry keys.
// Every key keeps a legacy fallback in its consumer (see `legacyCompat.ts`):
// when the key is unset (provenance `default`) the pre-U5 flavor-derived value wins,
// so existing deployments behave identically until an operator sets the key explicitly.

const ENUM_OVERFLOW_MODES = ['rate-only', 'strict'] as const
const ENUM_BOX_CAPACITY_PROFILES = ['default', 'high-concurrency'] as const

function parseEnumEnv<T extends string>(
  values: readonly T[],
): (raw: string | undefined) => T | undefined {
  return (raw) => {
    const v = raw?.trim().toLowerCase()
    return v !== undefined && (values as readonly string[]).includes(v) ? (v as T) : undefined
  }
}

function parseCommaListEnv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  return items.length > 0 ? items : undefined
}

export const identityAgentAliasSchema = z.object({
  uid: z.string().trim().regex(UID_RE),
  profileId: z.string().trim().min(1).max(128),
  legacyAgentId: z.string().trim().min(1).max(128),
  canonicalAgentId: z.string().trim().min(1).max(128),
  localPersonaPath: z.string().trim().min(1).max(512),
  localSkillStorageId: z.string().trim().min(1).max(128),
})
export type IdentityAgentAlias = z.infer<typeof identityAgentAliasSchema>
export const identityAgentAliasesSchema = z.array(identityAgentAliasSchema).max(1_000)

function parseIdentityAliasesEnv(raw: string | undefined): IdentityAgentAlias[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  try {
    const parsed = identityAgentAliasesSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

const UNIFY_U5_SPECS: readonly ConfigKeySpec<any>[] = [
  // C — scheduler gating (commercialSchedulerPolicy.ts)
  l1BoolSpec({
    id: 'scheduler_tutorial_moderation_enabled',
    envKey: 'OC_SCHEDULER_TUTORIAL_MODERATION_ENABLED',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Run the tutorial moderation background scheduler (unset = legacy flavor default)',
    defaultValue: true,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'scheduler_marketplace_ai_review_enabled',
    envKey: 'OC_SCHEDULER_MARKETPLACE_AI_REVIEW_ENABLED',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Run the marketplace AI review background scheduler (unset = legacy flavor default)',
    defaultValue: true,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'scheduler_pending_orders_expirer_enabled',
    envKey: 'OC_SCHEDULER_PENDING_ORDERS_EXPIRER_ENABLED',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description: 'Run the pending-orders expirer scheduler (unset = legacy flavor/payment default)',
    defaultValue: true,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'scheduler_site_pay_sweeper_enabled',
    envKey: 'OC_SCHEDULER_SITE_PAY_SWEEPER_ENABLED',
    domain: 'Infra/Boot',
    owner: 'site-pay',
    description: 'Run the site-pay T+3 maturation / expiry / periodic patrol sweeper (unset = legacy default)',
    defaultValue: true,
    riskTier: 'T1',
  }),
  // C — developer API gate (auth/developerApiPolicy.ts)
  l1BoolSpec({
    id: 'developer_api_public',
    envKey: 'OC_DEVELOPER_API_PUBLIC',
    domain: 'Auth/Security/Secrets',
    owner: 'commercial-auth',
    description: 'Open Developer API (/api/me/api-keys*, /api/v1*) to non-admin users',
    defaultValue: false,
    riskTier: 'T1',
  }),
  // C — account pool delegate overflow (account-pool/policy/affinity.ts)
  {
    id: 'account_pool_delegate_overflow_mode',
    settingKey: 'account_pool_delegate_overflow_mode',
    envKey: 'OC_ACCOUNT_POOL_DELEGATE_OVERFLOW_MODE',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'accounts',
    domain: 'AccountPool/Proxy',
    description: 'Delegate overflow mode when an affinity account is full (rate-only | strict)',
    parseEnv: parseEnumEnv(ENUM_OVERFLOW_MODES),
    schema: z.enum(ENUM_OVERFLOW_MODES),
    defaultValue: 'strict',
    uiMeta: { kind: 'enum', enumValues: [...ENUM_OVERFLOW_MODES] },
  } satisfies ConfigKeySpec<'rate-only' | 'strict'>,
  // C — remote pool v4 (flavor-neutral name; `selfhost_remote_pool_v4_enabled` stays as compat alias)
  {
    id: 'remote_pool_v4_enabled',
    settingKey: 'remote_pool_v4_enabled',
    envKey: 'OC_REMOTE_POOL_V4_ENABLED',
    tier: 'L2',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'accounts',
    domain: 'Container/Sandbox/RemotePool',
    description:
      'Per-UID allowlist governing remote pool V4 lane inside user containers (supersedes selfhost_remote_pool_v4_enabled)',
    parseEnv: parsePerUidBoolEnv,
    schema: perUidPolicySchema,
    defaultValue: { enabled: false, allowedUids: [] as string[] },
    containerProjection: {
      wireKey: 'OC_REMOTE_POOL_V4_ENABLED',
      surface: 'runtime',
      projectForUser: (val, scope) =>
        val.enabled && (val.allowedUids.length === 0 || val.allowedUids.includes(scope.uid)),
    },
    uiMeta: { kind: 'json' },
  } satisfies ConfigKeySpec<PerUidPolicy>,
  // C — Box egress capacity profile (http/proxy/boxCapacityPolicy.ts)
  {
    id: 'box_egress_capacity_profile',
    settingKey: 'box_egress_capacity_profile',
    envKey: 'OC_BOX_EGRESS_CAPACITY_PROFILE',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'adapters-providers',
    domain: 'AccountPool/Proxy',
    description: 'Box capacity baseline: default (single run) or high-concurrency (10 runs/account)',
    parseEnv: parseEnumEnv(ENUM_BOX_CAPACITY_PROFILES),
    schema: z.enum(ENUM_BOX_CAPACITY_PROFILES),
    defaultValue: 'default',
    uiMeta: { kind: 'enum', enumValues: [...ENUM_BOX_CAPACITY_PROFILES] },
  } satisfies ConfigKeySpec<'default' | 'high-concurrency'>,
  l1BoolSpec({
    id: 'changelog_include_preview',
    envKey: 'OC_CHANGELOG_INCLUDE_PREVIEW',
    domain: 'Web/Features',
    owner: 'commercial-http',
    description: 'Include preview-channel entries in the public changelog response',
    defaultValue: false,
    riskTier: 'T0',
  }),
  l1BoolSpec({
    id: 'service_restart_auto_continue',
    envKey: 'OC_SERVICE_RESTART_AUTO_CONTINUE',
    domain: 'Infra/Boot',
    owner: 'commercial-bootstrap',
    description:
      'Automatically continue SERVICE_RESTART turns whose owning container was confirmed rebuilt (unset = legacy flavor default)',
    defaultValue: false,
    riskTier: 'T1',
  }),
  // D — model catalog / availability (billing/modelAvailability.ts)
  l1BoolSpec({
    id: 'local_cc_disabled',
    envKey: 'OC_LOCAL_CC_DISABLED',
    domain: 'Model/Catalog/Billing',
    owner: 'commercial-billing',
    description: 'Disable local Anthropic Claude Code models (claude-* without -remote/-go suffix)',
    defaultValue: false,
    riskTier: 'T1',
  }),
  l1BoolSpec({
    id: 'grok_enabled',
    envKey: 'OC_GROK_ENABLED',
    domain: 'Model/Catalog/Billing',
    owner: 'commercial-billing',
    description: 'Allow grok-build* models to be offered (unset = legacy deploy policy / enabled)',
    defaultValue: true,
    riskTier: 'T1',
  }),
  // D — plugin catalog allowlist (plugins/catalogPolicy.ts)
  {
    id: 'plugin_catalog_allowlist',
    settingKey: 'plugin_catalog_allowlist',
    envKey: 'OC_PLUGIN_CATALOG_ALLOWLIST',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'commercial-plugins',
    domain: 'Workspace/Skills/Memory',
    description: 'Connector plugin slugs available on this instance (empty = full catalog)',
    parseEnv: parseCommaListEnv,
    schema: z.array(z.string().trim().min(1).max(128)).max(500),
    defaultValue: [] as string[],
    uiMeta: { kind: 'string_array' },
  } satisfies ConfigKeySpec<string[]>,
  // D — identity agent aliases (identity/identityCompat.ts)
  {
    id: 'identity_agent_aliases_json',
    settingKey: 'identity_agent_aliases_json',
    envKey: 'OC_IDENTITY_AGENT_ALIASES_JSON',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'commercial-identity',
    domain: 'Auth/Security/Secrets',
    description: 'Per-uid legacy agent id → canonical agent id compat registrations',
    parseEnv: parseIdentityAliasesEnv,
    schema: identityAgentAliasesSchema,
    defaultValue: [] as IdentityAgentAlias[],
    uiMeta: { kind: 'json' },
  } satisfies ConfigKeySpec<IdentityAgentAlias[]>,
]

// ─── OCV5-1172: Site Pay Plan B Config Specs ──────────────────────────────────

const ENUM_SITE_PAY_PROVIDERS = ['wechat_v3', 'hupijiao', 'dev_mock'] as const

const SITE_PAY_SPECS: readonly ConfigKeySpec<any>[] = [
  // Secrets (L0, sensitivity=secret; kept separate from L0_SECRET_SPECS historical 66-key pin)
  l0SecretSpec('SITE_PAY_WECHAT_API_V3_KEY', 'Auth/Security/Secrets', 'site-pay', 'WeChat Pay V3 APIv3 symmetric decryption key for site payments'),
  l0SecretSpec('SITE_PAY_WECHAT_PRIVATE_KEY_PEM', 'Auth/Security/Secrets', 'site-pay', 'WeChat Pay V3 merchant RSA private key PEM for site payments'),
  l0SecretSpec('SITE_PAY_WECHAT_PUBLIC_KEY_PEM', 'Auth/Security/Secrets', 'site-pay', 'WeChat Pay V3 platform/public RSA key PEM for callback signature verification'),
  // Non-secret anchors
  l0AnchorSpec('SITE_PAY_WECHAT_MCH_ID', 'Payment/Billing', 'site-pay', 'WeChat Pay V3 merchant ID for site payments', 'T1'),
  l0AnchorSpec('SITE_PAY_WECHAT_APP_ID', 'Payment/Billing', 'site-pay', 'WeChat Pay V3 app ID for site payments', 'T1'),
  l0AnchorSpec('SITE_PAY_WECHAT_SERIAL_NO', 'Payment/Billing', 'site-pay', 'WeChat Pay V3 merchant certificate serial number', 'T1'),
  l0AnchorSpec('SITE_PAY_WECHAT_NOTIFY_URL', 'Payment/Billing', 'site-pay', 'WeChat Pay V3 callback notify URL for site payments', 'T1'),
  l0AnchorSpec('SITE_PAY_WECHAT_PUBLIC_KEY_ID', 'Payment/Billing', 'site-pay', 'WeChat Pay V3 platform public key ID', 'T1'),
  l0AnchorSpec('SITE_PAY_HUPIJIAO_CALLBACK_URL', 'Payment/Billing', 'site-pay', 'Hupijiao callback URL for site payments', 'T1'),
  l0AnchorSpec('SITE_PAY_DEV_MOCK_ENABLED', 'Payment/Billing', 'site-pay', 'Enable dev_mock site payment provider in non-production environments', 'T2'),
  l0AnchorSpec('SITE_PAY_SWEEPER_DISABLED', 'Payment/Billing', 'site-pay', 'Disable site-pay background sweeper', 'T1'),
  l1BoolSpec({
    id: 'site_pay_enabled',
    envKey: 'SITE_PAY_ENABLED',
    domain: 'Payment/Billing',
    owner: 'site-pay',
    description: 'Enable Site Pay Plan B hosted site payments and creator earnings',
    defaultValue: true,
    riskTier: 'T1',
  }),
  {
    id: 'site_pay_provider',
    settingKey: 'site_pay_provider',
    envKey: 'SITE_PAY_PROVIDER',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'site-pay',
    domain: 'Payment/Billing',
    description: 'Explicit site payment provider override (wechat_v3 | hupijiao | dev_mock)',
    parseEnv: parseEnumEnv(ENUM_SITE_PAY_PROVIDERS),
    schema: z.enum(ENUM_SITE_PAY_PROVIDERS),
    defaultValue: 'wechat_v3',
    uiMeta: { kind: 'enum', enumValues: [...ENUM_SITE_PAY_PROVIDERS] },
  } satisfies ConfigKeySpec<(typeof ENUM_SITE_PAY_PROVIDERS)[number]>,
  l1IntSpec({
    id: 'site_pay_sweeper_interval_ms',
    envKey: 'SITE_PAY_SWEEPER_INTERVAL_MS',
    domain: 'Payment/Billing',
    owner: 'site-pay',
    description: 'Site-pay sweeper tick interval in milliseconds (T+3 maturation, expiry, L3 patrol)',
    min: 5_000,
    max: 3_600_000,
    defaultValue: 60_000,
    riskTier: 'T1',
  }),
  {
    id: 'site_pay_ai_review_model',
    settingKey: 'site_pay_ai_review_model',
    envKey: 'SITE_PAY_AI_REVIEW_MODEL',
    tier: 'L1',
    sensitivity: 'internal',
    riskTier: 'T1',
    owner: 'site-pay',
    domain: 'Payment/Billing',
    description: 'AI review model used for site-pay onboarding, publish diff, withdrawal and L3 patrol checks',
    parseEnv: parseStringEnv,
    schema: z.string().trim().min(1).max(128),
    defaultValue: 'antigravity-gemini-4-hydrogen',
    uiMeta: { kind: 'string' },
  } satisfies ConfigKeySpec<string>,
]

// ─── Unified Exports ──────────────────────────────────────────────────────────

export const SYSTEM_SETTING_SPECS: readonly ConfigKeySpec<any>[] = Object.freeze([
  ...SYSTEM_SETTING_SPECS_LIST,
])

export const ALL_CONFIG_SPECS: readonly ConfigKeySpec<any>[] = Object.freeze([
  ...L0_SECRET_SPECS,
  ...L0_NON_SECRET_SPECS,
  ...SYSTEM_SETTING_SPECS_LIST,
  ...WAVE1_L1_SPECS,
  ...WAVE2_L1_SPECS,
  ...WAVE3_L2_SPECS,
  ...UNIFY_U5_SPECS,
  ...SITE_PAY_SPECS,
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
])
