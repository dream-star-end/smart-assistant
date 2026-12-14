/**
 * Read-only, cumulative projection v1. Scope = existing session + turn owner +
 * tool block id. Index within members is a stable, append-only run slot.
 * Never an execution grant, a platform job id or an independent usage source.
 */
export const NATIVE_MEMBER_LIMIT = 64
export type NativeState = 'accepted' | 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown'
export type NativeEngine = 'codex' | 'antigravity' | 'ccb'
export interface NativeMember {
  state: NativeState
  actualModel?: string
}
export interface NativeDelegation {
  version: 1
  engine: NativeEngine
  revision: number
  members: NativeMember[]
  truncated?: true
}

export function nativeTerminal(state: NativeState): boolean {
  return state === 'completed' || state === 'failed' || state === 'interrupted'
}

export function nativeModel(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/.test(value)
    ? value : undefined
}

// Old clients keep seeing a regular Agent block. Never render untrusted raw keys
// (including paths, child ids and prompts) even when reading an imported history.
export function nativeSnapshot(input: unknown): NativeDelegation | undefined {
  if (!input || typeof input !== 'object') return
  const v = (input as { nativeDelegation?: NativeDelegation }).nativeDelegation
  if (!v || v.version !== 1 || !Number.isSafeInteger(v.revision) || v.revision < 1
      || !['codex', 'antigravity', 'ccb'].includes(v.engine)
      || !Array.isArray(v.members) || v.members.length > NATIVE_MEMBER_LIMIT) return
  const members: NativeMember[] = []
  for (const m of v.members) {
    if (!m || !['accepted', 'running', 'completed', 'failed', 'interrupted', 'unknown'].includes(m.state)) return
    const actualModel = nativeModel(m.actualModel)
    members.push({ state: m.state, ...(actualModel ? { actualModel } : {}) })
  }
  return { version: 1, engine: v.engine, revision: v.revision, members, ...(v.truncated === true ? { truncated: true } : {}) }
}
