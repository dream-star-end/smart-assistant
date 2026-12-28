// Typed projection over a live Master snapshot and the local process fallback.
// Polling, persistence, invalidation and snapshot validation stay in the client.
// Never expose the ambient environment object to consumers.
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  SERVER_FEATURE_KEYS, isEnvFlagOn, readServerFeatures,
  type OptionalServerFeatureKey, type RuntimeConfigWirePayload, type ServerFeatureKey,
  type ServerFeatures,
} from '@openclaude/protocol/portable'
import { resolveConnectorEndpoint } from './connectorEndpoint.js'

const CORE_FEATURE_KEYS: readonly ServerFeatureKey[] = SERVER_FEATURE_KEYS
const OPTIONAL_FEATURE_KEYS: readonly OptionalServerFeatureKey[] = ['taskboard', 'filecardSniff']

function defaultLkgPath(env: NodeJS.ProcessEnv): string {
  const home = env.OPENCLAUDE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.openclaude')
  return join(home, 'runtime-config-lkg.json')
}

function parseBoolString(raw: string): boolean | undefined {
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return undefined
}

export abstract class RuntimeSettingsReader {
  private readonly env: NodeJS.ProcessEnv

  protected constructor(env?: NodeJS.ProcessEnv, protected readonly explicitLkgPath?: string) {
    this.env = env ?? process.env
  }

  abstract getSnapshot(): RuntimeConfigWirePayload | null
  abstract getRuntimeValue(key: string): unknown

  protected resolveLkgPath(): string {
    return this.explicitLkgPath ?? defaultLkgPath(this.env)
  }

  protected resolveEndpoint(): { masterBaseUrl: string; containerToken: string } | null {
    try {
      return resolveConnectorEndpoint(this.env)
    } catch {
      return null
    }
  }

  /**
   * Merge live Master `features` with `readServerFeatures(env)` fallback.
   * Preserves core 4 keys and includes optional `taskboard` / `filecardSniff` when provided.
   */
  getServerFeatures(): ServerFeatures {
    const snap = this.getSnapshot()
    const envFeatures = readServerFeatures(this.env)
    if (!snap) return envFeatures

    const out: Record<string, boolean> = {}
    for (const key of CORE_FEATURE_KEYS) {
      const fromSnap = snap.features[key]
      out[key] = typeof fromSnap === 'boolean' ? fromSnap : envFeatures[key]
    }
    for (const optKey of OPTIONAL_FEATURE_KEYS) {
      const fromSnap = snap.features[optKey]
      if (typeof fromSnap === 'boolean') {
        out[optKey] = fromSnap
      }
    }
    return out as ServerFeatures
  }

  /**
   * Synchronously read a boolean runtime setting:
   * Master runtime snapshot > env fallback > `fallback`.
   */
  getRuntimeBoolean(key: string, fallback: boolean): boolean {
    const hot = this.getRuntimeValue(key)
    if (typeof hot === 'boolean') return hot
    if (typeof hot === 'number') return hot !== 0
    if (typeof hot === 'string') {
      const parsed = parseBoolString(hot)
      if (parsed !== undefined) return parsed
    }

    const rawEnv = this.env[key]
    if (rawEnv !== undefined && rawEnv.trim() !== '') {
      const parsed = parseBoolString(rawEnv)
      if (parsed !== undefined) return parsed
      return isEnvFlagOn(rawEnv)
    }
    return fallback
  }

  /**
   * Synchronously read a finite numeric runtime setting:
   * Master runtime snapshot > env fallback > `fallback`.
   */
  getRuntimeNumber(key: string, fallback: number): number {
    const hot = this.getRuntimeValue(key)
    if (typeof hot === 'number' && Number.isFinite(hot)) return hot
    if (typeof hot === 'string' && hot.trim() !== '') {
      const n = Number(hot.trim())
      if (Number.isFinite(n)) return n
    }

    const rawEnv = this.env[key]
    if (rawEnv !== undefined && rawEnv.trim() !== '') {
      const n = Number(rawEnv.trim())
      if (Number.isFinite(n)) return n
    }
    return fallback
  }

  /**
   * Synchronously read a string runtime setting:
   * Master runtime snapshot > env fallback > `fallback`.
   */
  getRuntimeString(key: string, fallback: string): string {
    const hot = this.getRuntimeValue(key)
    if (typeof hot === 'string') return hot
    if (typeof hot === 'number' || typeof hot === 'boolean') return String(hot)

    const rawEnv = this.env[key]
    if (typeof rawEnv === 'string') return rawEnv
    return fallback
  }

  /** Non-secret launch facts are local, never overridden by a master snapshot. */
  getLaunchSetting(key:
    | 'OPENCLAUDE_HOME' | 'OPENCLAUDE_ACTION_POLICY_PATH' | 'OPENCLAUDE_PLATFORM_PROMPTS_DIR'
    | 'OC_USER_ID' | 'OC_CONTAINER_ID' | 'CLAUDE_CONFIG_DIR' | 'OC_SELFHOST_ENGINE_LOCAL_TURNS'
    | 'OC_USER_TZ'
  ): string | undefined {
    return this.env[key]
  }
}
