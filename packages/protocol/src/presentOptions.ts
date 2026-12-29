/** The options fence is portable. Engine visibility and call budgets belong to the adapters. */
export type PresentOption = { label: string; desc?: string }
export type PresentOptionsPayload = {
  question?: string
  multi?: true
  options: PresentOption[]
}

type PresentOptionsLimits = Readonly<{
  question: number
  label: number
  desc: number
  options: number
}>

export const PRESENT_OPTIONS_LIMITS: PresentOptionsLimits = Object.freeze({
  question: 2000,
  label: 300,
  desc: 1000,
  options: 12,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Direct options take precedence. The legacy questions wrapper can carry one question only. */
function unwrapQuestion(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null
  if (Array.isArray(raw.options)) return raw
  if (!Array.isArray(raw.questions) || raw.questions.length !== 1) return null
  const item = raw.questions[0]
  if (!isRecord(item)) return null
  return {
    question: item.question ?? raw.question,
    multi: item.multi === true || item.multiSelect === true,
    options: item.options,
  }
}

function normalizeOption(item: unknown, limits: PresentOptionsLimits): PresentOption | null {
  if (typeof item === 'string') {
    const label = item.trim()
    return label && label.length <= limits.label ? { label } : null
  }
  if (!isRecord(item) || typeof item.label !== 'string') return null
  const label = item.label.trim()
  if (!label || label.length > limits.label) return null
  const desc = typeof item.desc === 'string' ? item.desc : item.description
  // Descriptions are optional: preserve whitespace and drop oversize text, not the whole option.
  return typeof desc === 'string' && desc.length > 0 && desc.length <= limits.desc
    ? { label, desc }
    : { label }
}

export function createPresentOptionsCodec(limits = PRESENT_OPTIONS_LIMITS) {
  function normalizePresentOptions(raw: unknown): PresentOptionsPayload | null {
    const rec = unwrapQuestion(raw)
    if (!rec) return null
    const items = rec.options
    if (!Array.isArray(items) || items.length < 1 || items.length > limits.options) return null
    const options: PresentOption[] = []
    for (const item of items) {
      const option = normalizeOption(item, limits)
      if (!option) return null
      options.push(option)
    }
    if (rec.question != null && typeof rec.question !== 'string') return null
    const question = rec.question?.trim()
    if (question && question.length > limits.question) return null
    const multi = rec.multi === true || rec.multiSelect === true
    return {
      ...(question ? { question } : {}),
      ...(multi ? { multi: true as const } : {}),
      options,
    }
  }

  function formatPresentOptionsFence(raw: unknown): string | null {
    const payload = normalizePresentOptions(raw)
    return payload ? ['```options', JSON.stringify(payload), '```'].join('\n') : null
  }

  return { normalizePresentOptions, formatPresentOptionsFence }
}
