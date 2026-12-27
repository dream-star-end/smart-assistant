/**
 * Only an explicit native pin overrides session reuse and excludes local/cron
 * model fallback. This is an exact provider id, never a model prefix or alias.
 */
export function requiresNativeCodex(provider: unknown): provider is 'codex-native' {
  return provider === 'codex-native'
}
