/**
 * The loopback and runner share a process. Egress may have switched accounts
 * before turn/start returns its id. Keep only opaque Codex turn ids (never
 * fall back to a thread's latest request), bounded even for orphaned turns.
 */
export const CODEX_REPLAY_HEADER = 'x-openclaude-codex-replayed'
const replayed = new Set<string>()

const isTurnId = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 128

export function noteCodexReplay(metadata: string | string[] | undefined): void {
  if (typeof metadata !== 'string' || metadata.length > 8192) return
  let meta: { turn_id?: unknown; root_turn_id?: unknown } | null
  try { meta = JSON.parse(metadata) } catch { return }
  if (!isTurnId(meta?.turn_id)) return
  for (const id of [meta.turn_id, meta.root_turn_id]) {
    if (!isTurnId(id)) continue
    replayed.delete(id)
    replayed.add(id)
    if (replayed.size > 512) replayed.delete(replayed.values().next().value!)
  }
}

export function takeCodexReplay(turnId: string | null): boolean {
  return turnId !== null && replayed.delete(turnId)
}
