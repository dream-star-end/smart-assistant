/**
 * Read-only personal diagnostic. Input is a bounded window of JSONL, tagged
 * at collection with {source: "gateway"|"egress", uid, row}. Only feed the
 * selected user's gateway and the corresponding account-bound egress rows.
 * No network, DB, ledger, raw IDs, time-nearest fallback or authority to stop.
 * node --import tsx packages/commercial/scripts/codex-native-receipts.ts <uid>
 */
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

type Row = Record<string, unknown>
type Attempt = {
  context?: string; hint?: string; aborted: boolean; dispatch: number; bad: boolean
  terminal?: { key: string; status: string; input: number | null; output: number | null }
}
type Member = { requests: Set<string>; missing: number; states: Set<string>; cliTokens: number | null; bad: boolean }

const hex = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const decimal = (v: unknown): v is string | number =>
  (typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v) && v > 0)
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null

export function collectNativeReceipts(uid: string) {
  if (!decimal(uid)) throw new Error('expected a positive uid')
  const attempts = new Map<string, Attempt>()
  const roots = new Map<string, Map<string, Member>>()
  const owners = new Map<string, Set<string>>()
  const responses = new Map<string, Set<string>>()
  const hints = new Map<string, Set<string>>()
  const rootsByMember = new Map<string, Set<string>>()
  function index(map: Map<string, Set<string>>, key: string, id: string) {
    if (!map.has(key)) map.set(key, new Set())
    map.get(key)!.add(id)
  }
  function gateway(r: Row) {
    if (r.msg !== 'codex_native_link' || r.provisional !== true || !hex(r.root) ||
        (r.member !== null && !hex(r.member))) return
    const key = r.member ? 'child:' + r.member : 'root:' + r.root
    if (!roots.has(r.root)) roots.set(r.root, new Map())
    const group = roots.get(r.root)!
    index(rootsByMember, key, r.root)
    if (!group.has(key)) group.set(key, { requests: new Set(), missing: 0, states: new Set(), cliTokens: null, bad: false })
    const m = group.get(key)!
    if (r.request === null) m.missing++
    else if (hex(r.request)) {
      index(owners, r.request, r.root + key)
      if (m.requests.has(r.request)) m.bad = true
      m.requests.add(r.request)
    } else if ('request' in r) m.bad = true
    if (r.state === 'completed' || r.state === 'failed' || r.state === 'interrupted') m.states.add(r.state)
    const cumulative = count(r.cliTokens)
    if (cumulative) m.cliTokens = Math.max(m.cliTokens ?? 0, cumulative)
  }
  function egress(r: Row) {
    if (r.msg !== 'codex_relay_timing' || r.operation !== 'responses' || !decimal(r.uid) ||
        String(r.uid) !== uid || typeof r.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(r.requestId)) return
    const id = createHash('sha256').update(JSON.stringify(['relay', r.requestId])).digest('hex')
    if (!attempts.has(id)) attempts.set(id, { aborted: false, dispatch: 0, bad: false })
    const a = attempts.get(id)!
    const fields = [r.codexAccountId, r.containerId, r.traceId]
    const context = JSON.stringify(fields)
    if (!decimal(r.codexAccountId) || !decimal(r.containerId) || typeof r.traceId !== 'string' ||
        !/^[a-f0-9]{32}$/.test(r.traceId) || (a.context && a.context !== context)) a.bad = true
    a.context = context
    if (r.stage === 'upstream_dispatch') {
      a.dispatch++
      if (hex(r.nativeMemberHint) && !('nativeRootHint' in r)) a.hint = 'child:' + r.nativeMemberHint
      else if (hex(r.nativeRootHint) && !('nativeMemberHint' in r)) a.hint = 'root:' + r.nativeRootHint
      else a.bad = true
      if (a.hint) index(hints, a.hint, id)
    } else if (r.stage === 'aborted') a.aborted = true
    else if (r.stage === 'usage' || r.stage === 'native_terminal') {
      const status = r.nativeResponseStatus
      if (!hex(r.nativeResponseKey) || (status !== 'completed' && status !== 'cancelled' &&
          status !== 'failed' && status !== 'incomplete') || (status === 'cancelled') !== (r.stage === 'native_terminal')) {
        a.bad = true
        return
      }
      index(responses, r.nativeResponseKey, id)
      const event = { key: r.nativeResponseKey, status, input: count(r.inputTokens), output: count(r.outputTokens) }
      if (a.terminal && JSON.stringify(a.terminal) !== JSON.stringify(event)) a.bad = true
      a.terminal = event
    }
  }
  function add(value: unknown) {
    if (!value || typeof value !== 'object') return
    const { source, uid: origin, row } = value as Row
    if (!decimal(origin) || String(origin) !== uid || !row || typeof row !== 'object') return
    if (source === 'gateway') gateway(row as Row)
    if (source === 'egress') egress(row as Row)
  }
  function report() {
    return [...roots].map(([root, group]) => {
      const parent = group.get('root:' + root)
      const anchor = attempts.get(parent?.requests.values().next().value ?? '')?.context
      let consistent = !!anchor && group.size > 1
      const members = [...group].map(([key, m]) => {
        const role = m === parent ? 'parent' : 'child'
        const ids = [...m.requests]
        const cli = m.states.size === 1 ? [...m.states][0] : null
        if (m.bad || m.states.size > 1 || rootsByMember.get(key)?.size !== 1 ||
            ids.some(id => owners.get(id)?.size !== 1)) consistent = false
        const extra = [...(hints.get(key) ?? [])].filter(id => !m.requests.has(id))
        // A hint can fill exactly one missing, aborted attempt. It cannot
        // create a turn, replace the parent's header anchor or prove a stop.
        if (m.missing === 1 && extra.length === 1 && !owners.has(extra[0]) &&
            attempts.get(extra[0])?.aborted && (m === parent || cli === 'interrupted')) ids.push(extra[0])
        else if (m.missing || extra.length) consistent = false
        if (!ids.length) consistent = false
        let total: number | null = 0
        const streams = ids.map(id => {
          const a = attempts.get(id)
          const t = a?.terminal
          if (!a || a.bad || a.dispatch !== 1 || a.context !== anchor || a.hint !== key ||
              (t && responses.get(t.key)?.size !== 1)) consistent = false
          if (total !== null && t && t.input !== null && t.output !== null && t.input + t.output > 0 &&
              Number.isSafeInteger(total + t.input + t.output)) total += t.input + t.output
          else total = null
          return { transportAbort: a?.aborted ?? false, upstream: t?.status ?? null }
        })
        return { role, cli, headerMatches: m.requests.size, diagnosticMatches: ids.length - m.requests.size,
          streams, observedTokens: total, cliAgrees: m.cliTokens && total !== null ? m.cliTokens === total : null }
      })
      return { consistent, members: consistent ? members : [], coverage: 'unknown', billableTotal: null,
        providerStopBilling: null }
    })
  }
  return { add, report }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const collector = collectNativeReceipts(process.argv[2])
  let bytes = 0
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    bytes += Buffer.byteLength(line) + 1
    if (bytes > 32 * 1024 * 1024) throw new Error('split input into smaller complete windows')
    if (line.trim()) {
      let tag: unknown
      try { tag = JSON.parse(line) } catch { throw new Error('invalid JSONL record') }
      collector.add(tag)
    }
  }
  console.log(JSON.stringify({ diagnosticOnly: true, turns: collector.report() }))
}
