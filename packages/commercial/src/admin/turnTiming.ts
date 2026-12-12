// Pure projection shared with oc-trace. Never use a session match as a dispatch match.
type Row = Record<string, string>
/** Normalize both UTC and psql timestamps including a +08 offset. */
export function toIso(ts: string | undefined): string | undefined {
  if (!ts) return undefined
  const d = new Date(ts.includes('T') ? ts : ts.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'))
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

const revision = (value?: string) => (value && /^[a-f0-9]{7,40}$/.test(value) ? value : null)

export function timing(d: Row, traces: Row[]) {
  // A retry can have another trace; never substitute a trace/session match for the dispatch.
  let first: Row | undefined
  let firstVisibleAt: string | undefined
  for (const t of traces) {
    if (t.dispatch_id !== d.dispatch_id || !t.first_visible_at) continue
    if (t.user_id && d.user_id && t.user_id !== d.user_id) continue
    const at = toIso(t.first_visible_at)
    if (!first || (at && (!firstVisibleAt || at < firstVisibleAt))) {
      first = t
      firstVisibleAt = at
    }
  }
  const gaps: string[] = []
  const times = {
    admitted_at: toIso(d.admitted_at),
    accepted_at: toIso(d.accepted_at),
    first_visible_at: firstVisibleAt,
  }
  for (const [key, at] of Object.entries(times)) {
    const raw = key === 'first_visible_at' ? first?.first_visible_at : d[key]
    if (!at) gaps.push(`${raw ? 'invalid' : 'missing'}:${key}`)
  }
  function elapsed(from: keyof typeof times, to: keyof typeof times) {
    const start = times[from]
    const end = times[to]
    if (!start || !end) return null
    const ms = Date.parse(end) - Date.parse(start)
    if (ms >= 0) return ms
    gaps.push(`out-of-order:${to}<${from}`)
    return null
  }
  return {
    admittedAt: times.admitted_at ?? null,
    acceptedAt: times.accepted_at ?? null,
    firstVisibleAt: firstVisibleAt ?? null,
    firstVisibleKind: first?.first_visible_kind || null,
    firstVisibleTraceId: first?.trace_id || null,
    runtimeCommit: revision(first?.runtime_source_commit),
    controlPlaneCommit: revision(first?.control_plane_commit),
    admittedToAcceptedMs: elapsed('admitted_at', 'accepted_at'),
    acceptedToFirstVisibleMs: elapsed('accepted_at', 'first_visible_at'),
    admittedToFirstVisibleMs: elapsed('admitted_at', 'first_visible_at'),
    gaps,
  }
}
