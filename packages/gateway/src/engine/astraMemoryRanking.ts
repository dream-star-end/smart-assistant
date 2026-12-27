/** Memory-only ranking. Unlike skills or collaborators, a Core slug is also a
 * useful bag of word aliases. Keep the query bounded and scores additive across
 * title and hook, but count repeated tokens just once. */
const words = /[a-z0-9]+(?:\.[0-9]+)*|(?=([\p{Script=Han}]{2}))/gu
const filler =
  /(?:请帮我|帮我|帮忙|之前|上次|我的|任务|进展|进度|情况|继续|处理|那个|记得|关于|偏好|复查|请问|工作|如何|怎么样|做一份|安排一下|请帮|制作|推进|跟一下|检查一下|看看|需要|一下|这个|使用|分析|专家|委派)|\b(?:please|could|would|should|explain|about|can|for|give|from|your|all|was|when|where|why|which|some|have|is|are|that|this|the|and|you|with|what|how|help|make|check|show|tell|more)\b/gi

// Small bilingual aliases only add evidence; an alias alone cannot trigger
// injection. Keep these separate from model-written content and permissions.
const aliases = new Map([
  ['queue', '队列'],
  ['busy', '繁忙'],
  ['report', '报告'],
  ['budget', '预算'],
  ['style', '风格'],
  ['project', '项目'],
  ['weekly', '周报'],
  ['audit', '审计'],
  ['invoice', '发票'],
  ['client', '客户'],
  ['plan', '计划'],
  ['email', '邮件'],
  ['release', '发布'],
  ['policy', '政策'],
  ['error', '错误'],
  ['search', '检索'],
])

function normalize(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\b(?:[a-z]\.)+[a-z]+\b/g, (match) => match.replaceAll('.', ''))
    .replace(/\.(?![a-z0-9])/g, ' ')
}

function keys(text: string) {
  const out = new Set<string>()
  for (const match of text.matchAll(words)) {
    const key = match[1] || match[0]
    if (key.length >= 2) out.add(key)
  }
  return out
}

// Segment the short query once, not every Han bigram in every title on
// every turn. The text side only needs word boundaries for ASCII tokens.
function hasToken(text: string, token: string) {
  if (!/^[a-z0-9]/.test(token)) return text.includes(token)
  for (let pos = text.indexOf(token); pos >= 0; pos = text.indexOf(token, pos + 1)) {
    if (
      !/[a-z0-9.]/.test(text.charAt(pos - 1)) &&
      !/[a-z0-9.]/.test(text.charAt(pos + token.length))
    )
      return true
  }
  return false
}

/** Higher specificity breaks ties with generic prefixes or near-identical
 * siblings. Never substring-match Latin names ("art" is not "cart"). */
export function memoryRanker(query: string) {
  const normalized = normalize(query.slice(0, 320))
  const topic = normalized
    .replace(filler, ' ')
    .replace(/(?:功能)?(?:优化|改进|调整|更新|说明|设置)[。？！]?$/u, '')
    .trim()
  // Ticket/slug identifiers are one piece of evidence. Tokenizing DOC-418
  // as "doc" and "418" admits any DOC-* sibling on the prefix alone.
  // Keep separate query words eligible (e.g. "DOC-418 and weekly report").
  const identifiers = new Set<string>()
  const terms = keys(topic.replace(/(?<![a-z0-9_-])[a-z][a-z0-9]*(?:[-_][a-z][a-z0-9]*)*[-_]\d+(?![a-z0-9._-])/g, id => {
    identifiers.add(id)
    return ' '
  }))
  const version = /\b[v]?\d+(?:\.\d+)+\b/g
  const requested = topic.match(version)?.map((n) => n.replace(/^v/, ''))
  const translations = [...aliases].flatMap(([en, zh]) => {
    if (terms.has(en) === terms.has(zh)) return []
    return [terms.has(en) ? { from: en, to: zh } : { from: zh, to: en }]
  })
  return (title: string, hook: string) => {
    if (!terms.size && !identifiers.size) return 0
    const direct = normalize(title)
    const indirect = normalize(hook)
    // An explicit conflicting version is not a match, even if the product
    // name and boilerplate overlap. A title with no version is still eligible.
    if (requested?.length) {
      const offered = `${direct} ${indirect}`.match(version)
      if (offered && !offered.some((n) => requested.includes(n.replace(/^v/, '')))) return 0
    }
    let score = 0
    if (identifiers.size) {
      for (const token of (direct + ' ' + indirect).match(/[a-z0-9]+(?:[-_.][a-z0-9]+)*/g) ?? []) {
        if (identifiers.has(token)) {
          score = 24
          break
        }
      }
    }
    for (const term of terms) {
      const titleHit = hasToken(direct, term)
      if (titleHit || hasToken(indirect, term)) {
        // A title is more specific than a passing mention in the description.
        // One standalone topic word can suffice, unlike an isolated bigram
        // copied from the middle of a longer sentence.
        const latin = /^[a-z]/.test(term)
        const qualified = latin && term.length >= 3 && titleHit
        const exact = term === topic && !/^\d+$/.test(term)
        score += Math.max(Math.min(12, term.length), qualified || exact ? 6 : 0)
      }
    }
    for (const { from, to } of translations) {
      if (
        !hasToken(direct, from) &&
        !hasToken(indirect, from) &&
        (hasToken(direct, to) || hasToken(indirect, to))
      )
        score += 3
    }
    return score
  }
}
