import type { MemoryDecision } from '@openclaude/storage'

// A filename is not evidence for a new cloud disclosure. Keep the common
// stem local; only the same subject already sent to Embedding and one fixed
// set of labels are eligible for classification, never names or excerpts.
const axes = [
  { cueA: /手机|手持|掌上|移动端|小屏/u, cueB: /电脑|桌面|pc端/u, first: '移动端', second: '桌面端',
    left: /[-_ ](?:手机端|手机版|移动端|移动版|mobile)$/u, right: /[-_ ](?:桌面端|桌面版|电脑版|pc端|desktop)$/u },
  { cueA: /横|宽屏/u, cueB: /竖|纵向|直式/u, first: '横版', second: '竖版',
    left: /[-_ ](?:横版|横屏|横向|landscape)$/u, right: /[-_ ](?:竖版|竖屏|纵向|portrait)$/u },
  { cueA: /深色|暗色|夜间|深底|暗黑/u, cueB: /浅色|亮色|浅底/u, first: '深色', second: '浅色',
    left: /[-_ ](?:深色|暗色|深色版|dark)$/u, right: /[-_ ](?:浅色|亮色|浅色版|light)$/u },
  { cueA: /中文|汉语/u, cueB: /英语|英文/u, first: '中文', second: '英文',
    left: /[-_ ](?:中文|中文版|zh)$/u, right: /[-_ ](?:英文|英文版|en)$/u },
]

function basename(name: string) {
  return name.normalize('NFKC').toLowerCase().replace(/\.[a-z0-9]+$/, '')
}

/** Only corroborate the unique embedding winner. Label positions are fixed
 * independently of the ranking; no choice can promote a runner-up. */
export async function confirmsMediaVariant(
  subject: string, bestName: string, nextName: string, decide: MemoryDecision, signal: AbortSignal,
): Promise<boolean> {
  const best = basename(bestName)
  const next = basename(nextName)
  for (const { cueA, cueB, first, second, left, right } of axes) {
    const wantsFirst = cueA.test(subject)
    if (wantsFirst === cueB.test(subject)) continue
    const expected = wantsFirst ? 'first' : 'second'
    const [a, b] = wantsFirst ? [best, next] : [next, best]
    if (!left.test(a) || !right.test(b)) continue
    const stem = a.replace(left, '')
    if (!stem || stem !== b.replace(right, '') || signal.aborted) return false
    const answers = await decide(subject, {
      variant: {
        type: 'choice',
        instructions: '仅判断用户明确要求的原件规格。若只描述画面里的物品（如桌面上放着花瓶）、两者都符合、均不符合或不清楚，选 none，不要猜测。',
        criteria: { first, second, none: '没有唯一明确要求' },
      },
    }, signal)
    const pick = answers?.variant
    return !signal.aborted && pick?.type === 'choice' && pick.choice === expected &&
      pick.confidence >= 0.9 && (pick.probabilities[expected] ?? 0) >= 0.9
  }
  return false
}
