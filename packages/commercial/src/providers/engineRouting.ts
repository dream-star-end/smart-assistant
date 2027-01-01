/** Exact catalog identities for administrator-managed upstreams. A matching
 * model slug alone must not make a row from another transport eligible. */
interface CatalogRoute {
  engine: string
  provider_id: string | null
  upstream_model_id: string | null
  context_window: number | null
}

export function matchesCcbRoute(
  row: CatalogRoute,
  provider: 'moonshot' | 'opencodego',
  upstream: string,
  window: number,
): boolean {
  return row.engine === 'ccb' && row.provider_id === provider &&
    row.upstream_model_id === upstream && row.context_window === window
}

/** GLM's two transports have the same upstream but not the same effort support.
 * Return fresh arrays because they become part of the caller's mutable profile.
 */
export function glm53Efforts(engine: 'ccb' | 'zcode'): string[] {
  return engine === 'zcode' ? [] : ['high', 'max']
}

export function glm53SwitchTarget(
  row: Pick<CatalogRoute, 'engine' | 'provider_id'>,
  direction: 'ccb-to-zcode' | 'zcode-to-ccb',
): { engine: 'ccb' | 'zcode'; provider_id: 'zai' | 'zcode' } | null {
  if (direction === 'ccb-to-zcode') {
    return row.engine === 'ccb' && row.provider_id === 'zai' ? { engine: 'zcode', provider_id: 'zcode' } : null
  }
  return row.engine === 'zcode' && row.provider_id === 'zcode' ? { engine: 'ccb', provider_id: 'zai' } : null
}

/** A Codex V4 profile needs an exact engine identity, independently of its
 * registered driver IDs. A shared capability or protocol cannot stand in for it. */
export function matchesCodexDriverRoute(
  profile: Record<string, unknown>,
  driver: { readonly driverId: string; readonly engineId: string },
): boolean {
  return profile.engine === 'codex' && profile.driver_id === driver.driverId && profile.engine_id === driver.engineId
}

/** Only drivers with a historical implicit ID may be inferred. In particular
 * grok-build and new drivers must supply their registered ID explicitly. */
export function implicitProbeDriver(engine: unknown): string {
  return engine === 'codex' || engine === 'antigravity' || engine === 'cc' ? engine : ''
}

// The catalog owns exact aliases. Only the provider determines whether
// an upstream uses the effort suffix and Antigravity slug conventions.
export function remoteModelBase(
  engine: string, upstream: string, aliases: ReadonlyMap<string, string>,
): string {
  if (engine !== 'antigravity') return upstream
  const raw = upstream.trim().toLowerCase()
  const alias = aliases.get(raw)
  if (alias !== undefined) return alias
  const base = raw
    .replace(/-(?:low|medium|high|xhigh|max)$/, '')
    .replace(/5-5$/, '5.5')
  return base.startsWith('antigravity-') ? base : `antigravity-${base}`
}

/**
 * Transport compatibility, not model availability. Native v4 drivers carry
 * their own engine binding; only these legacy backends can be inferred.
 */
export function engineWireRoute(engine: unknown) {
  if (engine === 'ccb') return { protocol: 'messages', legacyNative: 'cc5-interactive-v1' } as const
  if (engine === 'codex') return { protocol: 'codex-relay', legacyNative: 'codex-app-server-v1' } as const
  return { protocol: null, legacyNative: null } as const
}
