/** Metadata contract shared by the prompt, offline search and managed search.
 * It can only rank an already-visible row, not grant access or execute a skill.
 * All object/trigger/exclusion terms are literal strings, never model regexes. */
const editing = /校对|把.{0,100}(?:改写|换成|替换)|润色|翻译|仅提取|只提取|逐字|\b(?:rewrite|proofread|translate)\b/iu
const quoted = /「[^」]*」|“[^”]*”|『[^』]*』|‘[^’]*’|"[^"]*"|`[^`]*`/gu
const negated = /(?:不是|不涉及|排除|不要用|别用|不用|并非|不使用|无需使用)([^，。；、,;!！?？\n]{1,48})/gu

/** A quoted work order in a copy-edit request is data, not a second task. */
export function skillRequestSubject(query: string) {
  const subject = editing.test(query) ? query.replace(quoted, ' ') : query
  return subject.replace(negated, ' ').trim()
}

function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase()
    .replace(/云服务器|云计算实例/gu, '云主机')
    .replace(/标价|售价|价格|定价/gu, '报价')
    .replace(/续订|续一年/gu, '续费')
    .replace(/下单页|订单页/gu, '配置页')
}

function terms(field: string) {
  return normalize(field).split(/[、,|;。]/u).map(x => x.trim()).filter(x => x.length >= 2)
}

function mentions(text: string, term: string) {
  if (!/^[a-z0-9_-]+$/u.test(term)) return text.includes(term)
  return text.split(/[^a-z0-9_-]+/u).includes(term)
}

/** undefined: old scoring; false: unrelated; true: scoped nomination.
 * A named guide always remains accessible through its direct lookup. */
export function skillApplicability(raw: string) {
  const subject = normalize(skillRequestSubject(raw))
  const refused = [...raw.matchAll(negated)].map(m => normalize(m[1]!))
  const positive = (word: string) => mentions(subject, word) && !refused.some(v => mentions(v, word))
  return (description: string, learned = false): boolean | undefined => {
    const structured = /(?:^|[;；。])\s*适用对象[:：]\s*([^;；。]+)/u.exec(description)
    const specific = /(?:^|[;；。])\s*(?:只|仅)适用于([^，。；,;]+)/u.exec(description)
    if (!structured && !specific && !learned) return
    if (structured) {
      const objects = terms(structured[1]!)
      const actions = terms(/(?:^|[;；。])\s*触发[:：]\s*([^;；。]+)/u.exec(description)?.[1] ?? '')
      const exclude = terms(/(?:^|[;；。])\s*排除[:：]\s*([^;；。]+)/u.exec(description)?.[1] ?? '')
      if (exclude.some(positive)) return false
      if (!objects.length) return
      return objects.some(positive) && (!actions.length || actions.some(positive))
    }
    // Legacy prose may name a specific product. Require an object match, not
    // just generic verbs such as "check" plus two unrelated commercial terms.
    if (specific) {
      const scope = normalize(specific[1]!.split('的')[0]!.trim())
      if (scope.length >= 2 && scope.length <= 18 && !/[、和与或\s]/u.test(scope) && !positive(scope)) return false
    }
    if (!learned) return
    const lead = description.split(/[，,、。；;]/u)[0] ?? ''
    const product = /[A-Z][a-zA-Z0-9_-]{2,}/u.exec(lead)?.[0]
    if (!product || positive(product.toLowerCase())) return
    const object = normalize(lead.slice(lead.indexOf(product) + product.length).split('的')[0] ?? '')
    const anchors = [...object.matchAll(/(?=(\p{Script=Han}{3}))/gu)].map(x => x[1]!)
    if (!anchors.length) return
    if (!anchors.some(positive)) return false
    const words = normalize(description.slice(lead.length))
    if ([...subject.matchAll(/(?=(\p{Script=Han}{2}))/gu)].some(x => words.includes(x[1]!))) return true
  }
}
