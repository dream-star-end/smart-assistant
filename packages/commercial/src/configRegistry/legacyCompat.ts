/**
 * OCV5-1166 U5 — legacy-compatible reads for flavor-agnostic ConfigRegistry keys.
 *
 * Resolution order:
 *   1. `opts.env` supplied (tests / injected env): parse `spec.envKey` from that env only.
 *   2. Otherwise the registry's effective value (DB override > env > default).
 * If nothing explicit is configured, `legacy()` (the pre-U5 flavor-derived value) is used;
 * when it returns `undefined`, the spec default applies.
 */
import { configRegistry } from './registry.js'

export function resolveConfigWithLegacy<T>(
  id: string,
  legacy?: () => T | undefined,
  opts?: { readonly env?: NodeJS.ProcessEnv },
): T {
  const injected = opts?.env
  if (injected !== undefined && injected !== process.env) {
    const spec = configRegistry.getSpec(id)
    const parsed = spec?.envKey ? spec.parseEnv?.(injected[spec.envKey]) : undefined
    if (parsed !== undefined) return parsed as T
    const fromLegacy = legacy?.()
    return fromLegacy !== undefined ? fromLegacy : (spec?.defaultValue as T)
  }
  const r = configRegistry.resolve<T>(id)
  if (r.provenance !== 'default') return r.value
  const fromLegacy = legacy?.()
  return fromLegacy !== undefined ? fromLegacy : r.value
}

/** Explicitly configured value (DB override or env), or `undefined` while the key is unset. */
export function readExplicitConfig<T>(id: string): T | undefined {
  const r = configRegistry.resolve<T>(id)
  return r.provenance === 'default' ? undefined : r.value
}
