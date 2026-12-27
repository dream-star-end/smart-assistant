import { ALLOWED_INBOUND_MODELS } from './inboundModels.js'
import { LocalExecutionRejected } from './executionRejection.js'

/** Only for an explicit request on the baked path. An authoritative descriptor always wins. */
export function assertKnownExplicitDelegateModel(preferred: string | undefined | null): void {
  if (
    typeof preferred === 'string' &&
    preferred !== '' &&
    !ALLOWED_INBOUND_MODELS.has(preferred)
  ) {
    const suggestions = suggestDelegateModels(
      preferred,
      [...ALLOWED_INBOUND_MODELS].map((modelId) => ({ modelId, available: true })),
    )
    const hint =
      suggestions.length > 0
        ? ` 你是不是想填: ${suggestions.map((s) => `'${s}'`).join(' / ')}?`
        : ' 系统提示「委派可用型号」段列出了可填的精确 slug。'
    throw new LocalExecutionRejected(
      'DELEGATE_MODEL_UNKNOWN',
      `unknown explicit delegate model '${preferred}' (not inherited).${hint} model 只能填精确 catalog slug,不要猜或截短。`,
    )
  }
}

/**
 * 给 DELEGATE_MODEL_UNKNOWN 错误挑候选:先前缀/包含,再编辑距离;只从**可路由**集合里挑
 * (不泄露不可用/无权限型号)。最多 `limit` 个;找不到近邻返回空数组(调用方引导查列表)。
 */
export function suggestDelegateModels(
  raw: string,
  models: readonly { modelId: string; available: boolean }[],
  limit = 3,
): string[] {
  const needle = raw.trim().toLowerCase()
  if (!needle) return []
  const pool = models.filter((m) => m.available === true).map((m) => m.modelId)
  const scored: { id: string; score: number }[] = []
  for (const id of pool) {
    const hay = id.toLowerCase()
    let score: number
    if (hay === needle) score = 0
    else if (hay.startsWith(needle)) score = 1
    else if (hay.includes(needle) || needle.includes(hay)) score = 2
    else {
      const d = levenshtein(needle, hay)
      // 编辑距离超过较短串长度一半就不算近邻
      if (d > Math.max(2, Math.floor(Math.min(needle.length, hay.length) / 2))) continue
      score = 3 + d
    }
    scored.push({ id, score })
  }
  scored.sort((a, b) => a.score - b.score || a.id.localeCompare(b.id))
  return scored.slice(0, limit).map((s) => s.id)
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let prev = new Array<number>(b.length + 1)
  let curr = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    ;[prev, curr] = [curr, prev]
  }
  return prev[b.length]
}
