import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { createLogger } from '../logger.js'
import { isEngineLocalTurnExempt as observeNativeDelegation } from '../gatewayRuntimeSettings.js'

const log = createLogger({ module: 'codexRelayEvidence' })
const digest = (...ids: string[]) => createHash('sha256').update(JSON.stringify(ids)).digest('hex')
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9-]{36}$/i.test(v)
type Link = { root: string; member: string | null; request: string | null }
type Proof = Link | { root: string; member: string; state: string; cliTokens: number | null }
type Pending = { at: number; bound: Set<string>; held: Link[] }

/** Correlation, not authority. Only app-server parent binding AND a matching
 * child turn can release a relay observation. No request/response bodies,
 * account ids, task arguments or raw identifiers. A missing/expired link
 * means unknown, never zero. A transport close is NOT a cancellation. */
export class CodexRelayEvidence {
  private readonly turns = new Map<string, Pending>()
  constructor(private readonly report: (proof: Proof) => void) {}

  private entry(root: string): Pending {
    const now = Date.now()
    const old = this.turns.get(root)
    if (old && now - old.at < 3600000) return old
    this.turns.delete(root)
    if (this.turns.size >= 256) this.turns.delete(this.turns.keys().next().value!)
    const value = { at: now, held: [], bound: new Set<string>() }
    this.turns.set(root, value)
    return value
  }

  /** Only a master-generated request id can be joined with the existing
   * codex_relay_timing account/usage records. Skip caller supplied ids. */
  observe(headers: IncomingHttpHeaders, requestId: string | null): void {
    try {
      if (!observeNativeDelegation()) return
      const raw = headers['x-codex-turn-metadata']
      if (typeof raw !== 'string' || raw.length > 8192) return
      const p = JSON.parse(raw)
      if (!id(p?.session_id) || !id(p.thread_id) || !id(p.turn_id) || !id(p.root_turn_id) ||
          headers['thread-id'] !== p.thread_id) return
      const child = p.thread_id !== p.session_id
      if (child ? p.parent_thread_id !== p.session_id || p.parent_turn_id !== p.root_turn_id ||
            p.turn_id === p.root_turn_id || headers['x-codex-parent-thread-id'] !== p.session_id
          : p.turn_id !== p.root_turn_id || p.parent_thread_id != null ||
            p.parent_turn_id != null || headers['x-codex-parent-thread-id'] != null) return
      const root = digest('root', p.session_id, p.root_turn_id)
      const member = child ? digest(root, p.thread_id, p.turn_id) : null
      const request = headers['x-request-id'] === undefined && requestId && /^[0-9a-f]{32}$/.test(requestId)
        ? digest('relay', requestId) : null
      const e = this.entry(root)
      const link = { root, member, request }
      if (member ? e.bound.has(member) : e.bound.size) this.report(link)
      else if (e.held.length < 128) e.held.push(link)
    } catch { /* passive only, including malformed metadata and logger failures */ }
  }

  bound(parent: string, turn: string, child: string, childTurn: string, state: string, tokens?: number): void {
    try {
      if (!observeNativeDelegation() || ![parent, turn, child, childTurn].every(id) ||
          child === parent || childTurn === turn) return
      const root = digest('root', parent, turn)
      const member = digest(root, child, childTurn)
      const e = this.entry(root)
      if (!e.bound.has(member)) {
        if (e.bound.size >= 64) return
        e.bound.add(member)
        const release = e.held.filter(row => !row.member || row.member === member)
        e.held = e.held.filter(row => row.member && row.member !== member)
        for (const row of release) this.report(row)
      }
      this.report({ root, member, state, cliTokens: tokens ?? null })
    } catch { /* diagnostic events cannot affect a tool result */ }
  }
}

export const codexRelayEvidence = new CodexRelayEvidence(proof => {
  log.info('codex_native_link', { ...proof, provisional: true })
})
