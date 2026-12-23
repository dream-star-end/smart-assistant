import { z } from 'zod'
import type { ConfigKeySpec } from '../types.js'

// ─── Env parsers ──────────────────────────────────────────────────────────────

export function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (v === '') return undefined
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return undefined
}

export function parseStrictOneEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  return raw.trim() === '1'
}

export function parseInvertedBoolEnv(raw: string | undefined): boolean | undefined {
  const b = parseBoolEnv(raw)
  return b === undefined ? undefined : !b
}

export function parseIntEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw.trim())
  return Number.isSafeInteger(n) ? n : undefined
}

export function parseFloatEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw.trim())
  return Number.isFinite(n) ? n : undefined
}

export function parseStringEnv(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function parseLogLevelEnv(
  raw: string | undefined,
): 'env' | 'trace' | 'debug' | 'info' | 'warn' | 'error' | undefined {
  const v = raw?.trim().toLowerCase()
  if (v === 'trace' || v === 'debug' || v === 'info' || v === 'warn' || v === 'error') {
    return v
  }
  return undefined
}

export function parseConcreteLogLevelEnv(
  raw: string | undefined,
): 'trace' | 'debug' | 'info' | 'warn' | 'error' | undefined {
  const v = raw?.trim().toLowerCase()
  if (v === 'trace' || v === 'debug' || v === 'info' || v === 'warn' || v === 'error') {
    return v
  }
  return undefined
}

const ADVISOR_OPEN_ENGINE_SET = new Set<string>(['codex', 'antigravity'])

export function parseAdvisorOpenEnginesEnv(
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

export const UID_RE = /^[1-9][0-9]{0,18}$/

export const perUidPolicySchema = z.object({
  enabled: z.boolean(),
  allowedUids: z.array(z.string().trim().regex(UID_RE)).max(10_000),
})

export type PerUidPolicy = z.infer<typeof perUidPolicySchema>

export function parsePerUidBoolEnv(raw: string | undefined): PerUidPolicy | undefined {
  const b = parseBoolEnv(raw)
  if (b === undefined) return undefined
  return { enabled: b, allowedUids: [] }
}

export function parseEnumEnv<T extends string>(
  values: readonly T[],
): (raw: string | undefined) => T | undefined {
  return (raw) => {
    const v = raw?.trim().toLowerCase()
    return v !== undefined && (values as readonly string[]).includes(v) ? (v as T) : undefined
  }
}

export function parseCommaListEnv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  return items.length > 0 ? items : undefined
}

// ─── Helpers for concise spec definitions ─────────────────────────────────────

const optionalStringSchema = z.string().optional()

export function l0SecretSpec(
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

export function l0AnchorSpec(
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

export function l1BoolSpec(opts: {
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

export function l1IntSpec(opts: {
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

export function l1NumberSpec(opts: {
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

export function l2FeatureSpec(opts: {
  id: string
  envKey?: string
  wireKey: string
  description: string
  defaultValue: boolean
  parseEnv?: (raw: string | undefined) => boolean | undefined
}): ConfigKeySpec<boolean> {
  return {
    id: opts.id,
    settingKey: opts.id,
    ...(opts.envKey ? { envKey: opts.envKey } : {}),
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

export function l2RuntimeBoolSpec(opts: {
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

export function l2RuntimeIntSpec(opts: {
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
