import { GEMINI_DECISION_2_MODEL } from '@openclaude/protocol'
import { GEMINI_EMBEDDING_BASE_URL, personalMemoryEmbeddingConfig } from './embeddingSettings.js'
import { canEmbedMemoryText } from './memoryGemini.js'

export type MemoryDecisionQuestion =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] }

export type MemoryDecisionAnswer =
  | { type: 'noul'; noul: number }
  | { type: 'choice'; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: 'score'; score: number }

export type MemoryDecision = (
  input: string,
  questions: Record<string, MemoryDecisionQuestion>,
  signal?: AbortSignal,
) => Promise<Record<string, MemoryDecisionAnswer> | null>

const field = /^[A-Za-z0-9_-]{1,64}$/

function assignedKey(env?: Readonly<NodeJS.ProcessEnv>): string | undefined {
  try {
    const key = personalMemoryEmbeddingConfig(env)?.apiKey
    return key && !/[\r\n\0]/.test(key) ? key.trim() : undefined
  } catch {
    return undefined
  }
}

export function memoryDecisionAvailable(): boolean {
  return !!assignedKey()
}

// An MCP connection's environment is exclusive, including when it has no key.
export function memoryDecisionForEnv(env?: Readonly<NodeJS.ProcessEnv>): MemoryDecision | null {
  return assignedKey(env) ? (input, questions, signal) => decide(input, questions, signal, env) : null
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && canEmbedMemoryText(value)
}

// Only the declared fields go on the wire. IDs are local labels, never file paths or titles.
function question(q: MemoryDecisionQuestion): MemoryDecisionQuestion | null {
  if (!cleanText(q.instructions, 1024)) return null
  const { type, instructions } = q
  if (type === 'noul') return { type, instructions }
  if (type === 'score' && Array.isArray(q.criteria)) {
    const criteria = [...q.criteria]
    if (criteria.length >= 2 && criteria.length <= 10 && criteria.every(v => cleanText(v, 512))) {
      return { type, instructions, criteria }
    }
  }
  if (type === 'choice' && object(q.criteria)) {
    const entries = Object.entries(q.criteria)
    if (entries.length >= 2 && entries.length <= 24 &&
        entries.every(([k, v]) => field.test(k) && cleanText(v, 512))) {
      return { type, instructions, criteria: Object.fromEntries(entries) }
    }
  }
  return null
}

function probability(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1
}

function answer(q: MemoryDecisionQuestion, a: unknown): MemoryDecisionAnswer | null {
  if (!object(a) || a.type !== q.type) return null
  if (q.type === 'noul') return probability(a.noul) ? { type: 'noul', noul: a.noul } : null
  if (q.type === 'score') {
    return typeof a.score === 'number' && a.score >= 0 && a.score <= q.criteria.length - 1
      ? { type: 'score', score: a.score } : null
  }
  const { choice, confidence, probabilities } = a
  if (typeof choice !== 'string' || !Object.hasOwn(q.criteria, choice) ||
      !probability(confidence) || !object(probabilities)) return null
  const keys = Object.keys(q.criteria)
  if (keys.length !== Object.keys(probabilities).length) return null
  const winner = probabilities[choice]
  if (!probability(winner)) return null
  let total = 0
  const values: [string, number][] = []
  for (const key of keys) {
    const p = probabilities[key]
    if (!probability(p) || p > winner) return null
    total += p
    values.push([key, p])
  }
  // Confidence is calibrated separately, not necessarily the winning probability.
  if (Math.abs(total - 1) > 0.02) return null
  return { type: 'choice', choice, confidence, probabilities: Object.fromEntries(values) }
}

// Callers validate grants, scope and freshness both before and after the request.
// An unavailable decision is not evidence for or against any candidate.
export const decideMemory: MemoryDecision = (input, questions, signal) => decide(input, questions, signal)

async function decide(
  input: string,
  questions: Record<string, MemoryDecisionQuestion>,
  signal?: AbortSignal,
  env?: Readonly<NodeJS.ProcessEnv>,
): Promise<Record<string, MemoryDecisionAnswer> | null> {
  try {
    if (signal?.aborted || !cleanText(input, 4096)) return null
    const key = assignedKey(env)
    if (!key || !object(questions)) return null
    const entries = Object.entries(questions)
    if (!entries.length || entries.length > 8) return null
    const checked: Record<string, MemoryDecisionQuestion> = Object.create(null)
    for (const [id, q] of entries) {
      const valid = field.test(id) && question(q)
      if (!valid) return null
      checked[id] = valid
    }

    const timeout = AbortSignal.timeout(1600)
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout
    const request = async () => {
      const response = await fetch(`${GEMINI_EMBEDDING_BASE_URL}/decisions`, {
        method: 'POST',
        signal: active,
        redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ model: GEMINI_DECISION_2_MODEL, input, questions: checked }),
      })
      if (!response.ok || active.aborted) {
        void response.body?.cancel().catch(() => {})
        return null
      }
      const data: unknown = await response.json()
      if (active.aborted || !object(data) || !object(data.answers) ||
          Object.keys(data.answers).length !== entries.length) return null
      const result: [string, MemoryDecisionAnswer][] = []
      for (const [id, q] of Object.entries(checked)) {
        const value = answer(q, data.answers[id])
        if (!value) return null
        result.push([id, value])
      }
      return Object.fromEntries(result)
    }

    let cancel!: () => void
    const stopped = new Promise<null>(resolve => {
      cancel = () => resolve(null)
      active.addEventListener('abort', cancel, { once: true })
    })
    try {
      return await Promise.race([request(), stopped])
    } finally {
      active.removeEventListener('abort', cancel)
    }
  } catch {
    // Never log upstream errors, payloads or credentials. This path does not retry.
    return null
  }
}
