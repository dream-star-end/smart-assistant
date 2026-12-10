import { VALID_AGENT_ID_RE } from './types.js'

let defaultAgentIdResolver: () => string = () => 'main'

export function setDefaultAgentIdResolver(resolver: () => string): void {
  defaultAgentIdResolver = resolver
}

export function getDefaultAgentId(): string {
  return defaultAgentIdResolver()
}

export function defaultAgentScope(): string[] {
  return [getDefaultAgentId()]
}

export function normalizeSkillAgentScope(
  input: unknown,
  fallback: readonly string[] = defaultAgentScope(),
): string[] {
  // Explicit empty array [] is authoritative: it represents a disabled/dormant
  // skill assigned to no agents, and must never silently fall back to ["main"].
  if (Array.isArray(input) && input.length === 0) return []
  const raw = Array.isArray(input) ? input : fallback
  if (Array.isArray(raw) && raw.length === 0) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || !VALID_AGENT_ID_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  if (out.length > 0) return out
  if (raw !== fallback) return normalizeSkillAgentScope(fallback, defaultAgentScope())
  return defaultAgentScope()
}

export function validateSkillAgentScope(input: unknown): {
  ok: boolean
  agentIds?: string[]
  error?: string
} {
  if (!Array.isArray(input)) return { ok: false, error: 'agentIds must be an array' }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (typeof item !== 'string') return { ok: false, error: 'agentIds must be strings' }
    const id = item.trim()
    if (!id || !VALID_AGENT_ID_RE.test(id)) return { ok: false, error: `invalid agentId: ${id}` }
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return { ok: true, agentIds: out }
}
