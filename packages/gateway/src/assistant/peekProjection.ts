// Pure read projection. Owner checks, signed scope, data access and audit
// stay in the boot gateway. Never retain a message or a storage handle here.
type Message = {
  role: 'user' | 'assistant' | 'system'
  text?: unknown
  content?: unknown
  ts?: unknown
  coordinationDelivery?: unknown
}

function conversational(value: unknown): value is Message {
  if (!value || typeof value !== 'object') return false
  const m = value as { role?: unknown; _hiddenRuntimeEvent?: unknown }
  return m._hiddenRuntimeEvent !== true &&
    (m.role === 'user' || m.role === 'assistant' || m.role === 'system')
}

function select(rows: readonly unknown[], limit: number) {
  return rows.filter(conversational).slice(-limit)
}

function project(rows: readonly unknown[], limit: number, personal: boolean) {
  return select(rows, limit).map(m => {
    const text = m.text ?? m.content
    const delivery = personal && m.role === 'user' ? m.coordinationDelivery : undefined
    return {
      role: m.role,
      text: typeof text === 'string' ? text.slice(0, 240) : '',
      ts: typeof m.ts === 'number' ? m.ts : undefined,
      ...(typeof delivery === 'string' &&
        ['completed', 'failed', 'interrupted', 'not_accepted', 'pending', 'unknown'].includes(delivery)
        ? { coordinationDelivery: delivery } : {}),
    }
  })
}

// No side effects: the resident-only runner bundle need not retain hot code.
export const peekProjection = /* @__PURE__ */ Object.freeze({ select, project })
export type PeekProjection = typeof peekProjection
