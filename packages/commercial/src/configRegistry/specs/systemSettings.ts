import { z } from 'zod'
import { PLATFORM_REASONING_EFFORTS } from '@openclaude/protocol'
import { PLATFORM_DEFAULT_MODEL } from '../../platformDefaults.js'
import type { ConfigKeySpec } from '../types.js'
import { UID_RE, l1BoolSpec, l1IntSpec, parseInvertedBoolEnv, parseLogLevelEnv } from './helpers.js'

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
    // VerificationBudget binds this to the *current* deployment's live owner.
    uid: z.union([z.literal(1), z.literal(3)]),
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

// ─── 3. All 28 `system_settings` Keys (26 existing + 2 remote-pool) ──────────

export const SYSTEM_SETTING_SPECS_LIST: readonly ConfigKeySpec<any>[] = [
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
    description: 'Allowed desktop enrollment user UIDs or "*" for all active users (requires L0 OC_DESKTOP_VIRTUAL_CONTAINER=1)',
    schema: z.array(z.string().trim().regex(/^(?:\*|[1-9][0-9]{0,18})$/)).max(10_000),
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

export const SYSTEM_SETTING_SPECS: readonly ConfigKeySpec<any>[] = Object.freeze([
  ...SYSTEM_SETTING_SPECS_LIST,
])
