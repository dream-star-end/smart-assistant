/**
 * OCV5-1155 — Zero-cycle in-memory ConfigRegistry implementation.
 *
 * Layer: L2 (`platform-config`, scope: `master`, `egress`).
 * Strictly zero `db/` or `pg` imports. Receives DB snapshots via `applyDbSnapshot()`
 * pushed by L3 `ConfigSyncBus`.
 */

import { createHash } from 'node:crypto'
import { SENSITIVE_KEY_RE, type AdminConfigCatalogItem } from '@openclaude/protocol'
import { ALL_CONFIG_SPECS } from './specs.js'
import {
  ConfigRegistryInvariantError,
  type ConfigCatalogFilter,
  type ConfigChangeEvent,
  type ConfigContainerScope,
  type ConfigKeySpec,
  type ConfigOverrideEntry,
  type ConfigRegistry,
  type ConfigRegistryOptions,
  type ProjectedL2Config,
  type ResolvedConfig,
} from './types.js'

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

function isSensitiveSpec(spec: ConfigKeySpec): boolean {
  return (
    spec.sensitivity === 'secret' ||
    SENSITIVE_KEY_RE.test(spec.id) ||
    (spec.envKey !== undefined && SENSITIVE_KEY_RE.test(spec.envKey)) ||
    (spec.settingKey !== undefined && SENSITIVE_KEY_RE.test(spec.settingKey))
  )
}

function defaultOnListenerError(id: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err)
  process.stderr.write(`[ConfigRegistry] onChange listener failed for "${id}": ${msg}\n`)
}

export function createConfigRegistry(options: ConfigRegistryOptions = {}): ConfigRegistry {
  const envProvider = options.envProvider ?? (() => process.env)
  const onListenerError = options.onListenerError ?? defaultOnListenerError

  const specsById = new Map<string, ConfigKeySpec>()
  const specsBySettingKey = new Map<string, ConfigKeySpec>()
  const projectionKeys = new Set<string>()
  const listenersById = new Map<string, Set<(ev: ConfigChangeEvent<any>) => void>>()

  let dbOverrides = new Map<string, ConfigOverrideEntry>()
  let currentEpoch = 0n

  function register<T>(spec: ConfigKeySpec<T>): void {
    if (!spec.id || typeof spec.id !== 'string') {
      throw new ConfigRegistryInvariantError(
        String(spec.id),
        'INVALID_ID',
        'spec.id must be a non-empty string',
      )
    }
    if (specsById.has(spec.id)) {
      throw new ConfigRegistryInvariantError(
        spec.id,
        'DUPLICATE_ID',
        `duplicate config key id "${spec.id}"`,
      )
    }

    const storedSpec = spec as unknown as ConfigKeySpec<unknown>
    const sensitive = isSensitiveSpec(storedSpec)

    if (spec.tier === 'L0' || sensitive) {
      if (spec.settingKey !== undefined) {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'L0_OR_SECRET_SETTING_KEY_FORBIDDEN',
          'L0 or secret keys must never declare settingKey',
        )
      }
      if (spec.containerProjection !== undefined) {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'L0_OR_SECRET_PROJECTION_FORBIDDEN',
          'L0 or secret keys must never declare containerProjection',
        )
      }
    }

    if (sensitive && spec.tier !== 'L0') {
      throw new ConfigRegistryInvariantError(
        spec.id,
        'SECRET_MUST_BE_L0',
        `sensitive key "${spec.id}" must be classified as tier L0`,
      )
    }

    if (spec.tier === 'L0') {
      if (!spec.envKey) {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'L0_MISSING_ENV_KEY',
          'L0 keys must declare envKey',
        )
      }
    } else {
      if (!spec.settingKey) {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'MISSING_SETTING_KEY',
          `${spec.tier} keys must declare settingKey`,
        )
      }
      if (!spec.schema) {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'MISSING_SCHEMA',
          `${spec.tier} keys must declare a Zod schema`,
        )
      }
      if (specsBySettingKey.has(spec.settingKey)) {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'DUPLICATE_SETTING_KEY',
          `duplicate settingKey "${spec.settingKey}"`,
        )
      }
    }

    if (spec.containerProjection !== undefined) {
      if (spec.tier !== 'L2') {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'PROJECTION_REQUIRES_L2',
          'containerProjection is only allowed on tier L2 keys',
        )
      }
      if (SENSITIVE_KEY_RE.test(spec.containerProjection.wireKey)) {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'PROJECTION_SENSITIVE_WIRE_KEY',
          `containerProjection wireKey "${spec.containerProjection.wireKey}" matches SENSITIVE_KEY_RE`,
        )
      }
      const projSlot = `${spec.containerProjection.surface}:${spec.containerProjection.wireKey}`
      if (projectionKeys.has(projSlot)) {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'DUPLICATE_PROJECTION_WIRE_KEY',
          `duplicate containerProjection target "${projSlot}"`,
        )
      }
      projectionKeys.add(projSlot)
    }

    specsById.set(spec.id, storedSpec)
    if (spec.settingKey !== undefined) {
      specsBySettingKey.set(spec.settingKey, storedSpec)
    }
  }

  function resolveSpec<T>(spec: ConfigKeySpec<T>): ResolvedConfig<T> {
    const env = envProvider()

    if (spec.tier === 'L0') {
      const raw = spec.envKey ? env[spec.envKey] : undefined
      const parsedEnv = spec.parseEnv ? spec.parseEnv(raw) : (raw as T | undefined)
      if (parsedEnv !== undefined) {
        const checked = spec.schema.safeParse(parsedEnv)
        if (checked.success) {
          return {
            value: checked.data,
            provenance: 'l0_env_only',
            epoch: currentEpoch,
            updatedAt: null,
            updatedBy: null,
          }
        }
      }
      return {
        value: spec.defaultValue,
        provenance: 'l0_env_only',
        epoch: currentEpoch,
        updatedAt: null,
        updatedBy: null,
      }
    }

    if (spec.l0GateEnvKey !== undefined) {
      const gateRaw = env[spec.l0GateEnvKey]
      if (gateRaw !== '1') {
        return {
          value: spec.defaultValue,
          provenance: 'l0_gate_blocked',
          epoch: currentEpoch,
          updatedAt: null,
          updatedBy: null,
        }
      }
    }

    if (spec.settingKey !== undefined) {
      const override = dbOverrides.get(spec.settingKey)
      if (override !== undefined) {
        const checked = spec.schema.safeParse(override.value)
        if (checked.success) {
          return {
            value: checked.data,
            provenance: 'db_override',
            epoch: currentEpoch,
            updatedAt: override.updatedAt,
            updatedBy: override.updatedBy,
          }
        }
      }
    }

    if (spec.envKey !== undefined) {
      const raw = env[spec.envKey]
      if (raw !== undefined && raw !== '') {
        const parsedEnv = spec.parseEnv ? spec.parseEnv(raw) : (raw as T | undefined)
        if (parsedEnv !== undefined) {
          const checked = spec.schema.safeParse(parsedEnv)
          if (checked.success) {
            return {
              value: checked.data,
              provenance: 'env_fallback',
              epoch: currentEpoch,
              updatedAt: null,
              updatedBy: null,
            }
          }
        }
      }
    }

    return {
      value: spec.defaultValue,
      provenance: 'default',
      epoch: currentEpoch,
      updatedAt: null,
      updatedBy: null,
    }
  }

  function resolve<T = unknown>(id: string): ResolvedConfig<T> {
    const spec = specsById.get(id)
    if (!spec) {
      throw new ConfigRegistryInvariantError(id, 'UNKNOWN_KEY', `unregistered config key "${id}"`)
    }
    return resolveSpec(spec as ConfigKeySpec<T>)
  }

  function get<T = unknown>(id: string): T {
    return resolve<T>(id).value
  }

  function resolveBySettingKey<T = unknown>(settingKey: string): ResolvedConfig<T> {
    const spec = specsBySettingKey.get(settingKey)
    if (!spec) {
      throw new ConfigRegistryInvariantError(
        settingKey,
        'UNKNOWN_SETTING_KEY',
        `unregistered settingKey "${settingKey}"`,
      )
    }
    return resolveSpec(spec as ConfigKeySpec<T>)
  }

  function getBySettingKey<T = unknown>(settingKey: string): T {
    return resolveBySettingKey<T>(settingKey).value
  }

  function applyDbSnapshot(
    overrides: ReadonlyMap<string, ConfigOverrideEntry>,
    epoch: bigint,
  ): void {
    const watchedIds = [...listenersById.keys()].filter((id) => specsById.has(id))
    const beforeMap = new Map<string, ResolvedConfig>()
    for (const id of watchedIds) {
      beforeMap.set(id, resolve(id))
    }

    const sanitized = new Map<string, ConfigOverrideEntry>()
    for (const [key, entry] of overrides.entries()) {
      const spec = specsBySettingKey.get(key)
      if (!spec) continue
      if (spec.tier === 'L0' || isSensitiveSpec(spec)) continue
      sanitized.set(key, entry)
    }

    dbOverrides = sanitized
    currentEpoch = epoch

    for (const id of watchedIds) {
      const before = beforeMap.get(id)!
      const after = resolve(id)
      if (canonicalJson(before.value) === canonicalJson(after.value)) continue
      const listeners = listenersById.get(id)
      if (!listeners || listeners.size === 0) continue
      const event: ConfigChangeEvent = { id, before, after, epoch }
      for (const listener of [...listeners]) {
        try {
          listener(event)
        } catch (err) {
          onListenerError(id, err)
        }
      }
    }
  }

  function onChange<T = unknown>(
    id: string,
    listener: (ev: ConfigChangeEvent<T>) => void,
  ): () => void {
    if (!specsById.has(id)) {
      throw new ConfigRegistryInvariantError(id, 'UNKNOWN_KEY', `cannot subscribe to unknown key "${id}"`)
    }
    let set = listenersById.get(id)
    if (!set) {
      set = new Set()
      listenersById.set(id, set)
    }
    set.add(listener as (ev: ConfigChangeEvent<any>) => void)
    return () => {
      const current = listenersById.get(id)
      if (!current) return
      current.delete(listener as (ev: ConfigChangeEvent<any>) => void)
      if (current.size === 0) listenersById.delete(id)
    }
  }

  function listCatalog(filter?: ConfigCatalogFilter): readonly AdminConfigCatalogItem[] {
    const env = envProvider()
    const epochStr = currentEpoch.toString()
    const domainFilter = filter?.domain?.trim().toLowerCase()
    const queryFilter = filter?.q?.trim().toLowerCase()
    const out: AdminConfigCatalogItem[] = []

    for (const spec of specsById.values()) {
      if (filter?.tier && spec.tier !== filter.tier) continue
      if (domainFilter && spec.domain.toLowerCase() !== domainFilter) continue
      if (queryFilter) {
        const haystack = [
          spec.id,
          spec.envKey ?? '',
          spec.settingKey ?? '',
          spec.domain,
          spec.owner,
          spec.description,
        ]
          .join('\n')
          .toLowerCase()
        if (!haystack.includes(queryFilter)) continue
      }

      const resolved = resolveSpec(spec)
      const storedSpec = spec as unknown as ConfigKeySpec<unknown>
    const sensitive = isSensitiveSpec(storedSpec)

      if (sensitive) {
        const raw = spec.envKey ? env[spec.envKey] : undefined
        const configured = typeof raw === 'string' && raw.trim().length > 0
        out.push({
          id: spec.id,
          ...(spec.envKey !== undefined ? { envKey: spec.envKey } : {}),
          tier: spec.tier,
          sensitivity: spec.sensitivity,
          riskTier: spec.riskTier,
          owner: spec.owner,
          description: spec.description,
          domain: spec.domain,
          effectiveValue: null,
          configured,
          redacted: true,
          provenance: resolved.provenance,
          updatedAt: null,
          updatedBy: null,
          epoch: epochStr,
        })
        continue
      }

      const rawEnv = spec.envKey ? env[spec.envKey] : undefined
      const configured =
        spec.tier === 'L0'
          ? typeof rawEnv === 'string' && rawEnv.trim().length > 0
          : resolved.provenance === 'db_override' || resolved.provenance === 'env_fallback'

      out.push({
        id: spec.id,
        ...(spec.envKey !== undefined ? { envKey: spec.envKey } : {}),
        ...(spec.settingKey !== undefined ? { settingKey: spec.settingKey } : {}),
        tier: spec.tier,
        sensitivity: spec.sensitivity,
        riskTier: spec.riskTier,
        owner: spec.owner,
        description: spec.description,
        domain: spec.domain,
        effectiveValue: spec.redact ? spec.redact(resolved.value) : resolved.value,
        configured,
        redacted: Boolean(spec.redact),
        provenance: resolved.provenance,
        updatedAt: resolved.updatedAt,
        updatedBy: resolved.updatedBy,
        epoch: epochStr,
      })
    }

    return out
  }

  function projectL2ForContainer(scope: ConfigContainerScope): ProjectedL2Config {
    const features: Record<string, boolean> = {}
    const runtime: Record<string, unknown> = {}
    const allowedFeatureKeys = new Set<string>()
    const allowedRuntimeKeys = new Set<string>()

    for (const spec of specsById.values()) {
      if (spec.tier !== 'L2') continue
      if (spec.sensitivity === 'secret') continue
      if (!spec.containerProjection) continue

      const proj = spec.containerProjection
      // Secondary fail-closed egress check before reading or projecting
      if (isSensitiveSpec(spec) || SENSITIVE_KEY_RE.test(proj.wireKey)) {
        throw new ConfigRegistryInvariantError(
          spec.id,
          'PROJECTION_SECURITY_VIOLATION',
          `refused to project sensitive key "${spec.id}" (wireKey "${proj.wireKey}")`,
        )
      }

      const resolved = resolveSpec(spec)
      const projected = proj.projectForUser
        ? proj.projectForUser(resolved.value, scope)
        : resolved.value

      if (proj.surface === 'features') {
        if (typeof projected !== 'boolean') {
          throw new ConfigRegistryInvariantError(
            spec.id,
            'PROJECTION_INVALID_FEATURE_VALUE',
            `feature projection "${proj.wireKey}" must produce a boolean`,
          )
        }
        features[proj.wireKey] = projected
        allowedFeatureKeys.add(proj.wireKey)
      } else {
        runtime[proj.wireKey] = projected
        allowedRuntimeKeys.add(proj.wireKey)
      }
    }

    // Final egress boundary assertion across both projected surfaces
    for (const k of Object.keys(features)) {
      if (!allowedFeatureKeys.has(k) || SENSITIVE_KEY_RE.test(k)) {
        throw new ConfigRegistryInvariantError(
          k,
          'PROJECTION_SECURITY_VIOLATION',
          `blocked unauthorized feature key "${k}" at container egress`,
        )
      }
    }
    for (const k of Object.keys(runtime)) {
      if (!allowedRuntimeKeys.has(k) || SENSITIVE_KEY_RE.test(k)) {
        throw new ConfigRegistryInvariantError(
          k,
          'PROJECTION_SECURITY_VIOLATION',
          `blocked unauthorized runtime key "${k}" at container egress`,
        )
      }
    }

    const epoch = currentEpoch.toString()
    const revision = createHash('sha256')
      .update(canonicalJson({ epoch, features, runtime }))
      .digest('hex')
      .slice(0, 16)

    return {
      epoch,
      revision,
      features,
      runtime,
    }
  }

  return {
    register,
    get,
    resolve,
    getBySettingKey,
    resolveBySettingKey,
    getSpec: (id) => specsById.get(id),
    getSpecBySettingKey: (settingKey) => specsBySettingKey.get(settingKey),
    hasSettingKey: (settingKey) => specsBySettingKey.has(settingKey),
    listSpecs: () => [...specsById.values()],
    getEpoch: () => currentEpoch,
    applyDbSnapshot,
    onChange,
    listCatalog,
    projectL2ForContainer,
  }
}

export function createDefaultConfigRegistry(options?: ConfigRegistryOptions): ConfigRegistry {
  const registry = createConfigRegistry(options)
  for (const spec of ALL_CONFIG_SPECS) {
    registry.register(spec)
  }
  return registry
}

export const configRegistry: ConfigRegistry = createDefaultConfigRegistry()
