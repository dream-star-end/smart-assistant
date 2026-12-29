/** OCV5-1719: retain attributed evidence, not inferred permissions or a second source of truth. */
import { unwrapMessageReplyCurrentText } from '@openclaude/protocol'

export interface CheckpointSource {
  role: string
  text: string
}

interface Rules {
  split: (text: string) => string[]
  negative: RegExp
  decision: RegExp
}

type Kind = 'redline' | 'withdraw' | 'action' | 'revision' | 'conflict' | 'decision' | 'note'
interface Entry {
  source: string
  text: string
  kind: Kind
  historical: boolean
  replaces?: string
  omitted?: boolean
}

const WITHDRAW = /撤销|撤回|收回授权|取消|作废|废止|撤权|失效|\b(?:revoke[ds]?|withdrawn?|rescind(?:ed)?|cancel(?:led|ed)?)\b/i
const REVISION = /改为|改成|改用|改回|换成|纠偏|纠正|更正|改口|取代|以(?:本次|这次|此)为准|\b(?:switch(?:ed)? to|instead of|correction|replace[ds]?|actually)\b/i
const AMBIGUOUS = /[?？]|是否|待确认|有冲突|未定|待定|如果|假设|比如|举例|建议|可以考虑|明天|下周|下月|生效|\b(?:if|perhaps|propose[ds]?|conflict|pending)\b/i
const ACTION = /(?:已(?:经)?(?:执行|提交|外发|发送|转账|支付|付款|扣款|退款|创建|下单|发布|推送|部署)|(?:外发|发送|转账|支付|付款|扣款|退款|创建|下单)(?:完成|成功|超时))|\b(?:sent|paid|submitted|deployed|transferred|refunded|published|already created)\b/i
const SOURCE: Record<string, string> = { user: 'U', assistant: 'A', tool: 'T', goal: 'G', plan: 'P' }

/**
 * Only link unambiguous, unconditional single-field statements. Never group by a project
 * name substring, the last number in a sentence, or a guessed "current project". Preserve
 * qualifiers, ids and case; unrecognised or multi-field statements remain independent.
 */
function assignment(text: string): { key: string; value: string } | undefined {
  if (text.length > 160 || AMBIGUOUS.test(text)) return
  const body = text.replace(/^(?:最终决定|决定|更正|纠正|撤回|撤销|取消)[：: ]*/, '')
    .replace(/[。！!;；.]$/, '').replace(/[,，]以(?:本次|这次|此)为准$/, '')
  const tax = /^([^，,：:]{1,64}项目)(?:以|采用|改为|改成|改用|改回|换成)((?:含税|不含税|未税|税前|税后)(?:净|总|单)?价)(?:为准)?$/.exec(body)
  if (tax) return { key: tax[1] + ':计税口径', value: tax[2]! }
  const field = /^([^，,：:]{1,64}?)(预算|端口|上限|下限|阈值|并发|超时|配额|价格|税率|口径|方案|负责人|\bport|\bbudget)\s*(?:[=:：]|改为|改成|改用|改回|换成|设为|为|是|(?=\d|$))\s*([\w.+%/-]{1,40}\s*(?:万?元|亿?元|万|亿|千|百|秒|天|美元)?|[\u4e00-\u9fff]{1,8})?$/i.exec(body)
  if (!field) return
  return { key: field[1]!.trim() + ':' + field[2], value: field[3] ?? '' }
}

/** Only the actual current reply is a new user source. A prior checkpoint is never one. */
function splitHistory(text: string): { prior?: string; current: string } {
  if (text.startsWith('## Rolling Context Checkpoint\n')) return { prior: text, current: '' }
  const wrapper = /^<(openclaude_rolling_checkpoint|openclaude_native_model_handoff)>\n/.exec(text)
  if (!wrapper) return { current: text }
  const close = `</${wrapper[1]}>`
  const end = text.lastIndexOf(close)
  if (end < 0) return { prior: text, current: '' }
  const current = text.slice(end + close.length).trim()
    .replace(/^<current_user_message>\n/, '').replace(/\n<\/current_user_message>$/, '')
  return { prior: text.slice(0, end), current }
}

function classify(text: string, user: boolean, rules: Rules): Kind | undefined {
  if (rules.negative.test(text)) return 'redline'
  if (ACTION.test(text)) return 'action'
  if (!user) return
  if (WITHDRAW.test(text)) return 'withdraw'
  if (REVISION.test(text)) return 'revision'
  if (rules.decision.test(text) || /冲突|待确认|待定/.test(text)) return 'decision'
}

/** An excerpt is evidence to re-read, never a partial imperative. Keep the polarity and tail. */
function excerpt(text: string, rules: Rules): string {
  const line = text.replace(/\s+/g, ' ').trim()
  if (line.length <= 220) return line
  const focus = rules.negative.exec(line) ?? WITHDRAW.exec(line) ?? REVISION.exec(line) ?? ACTION.exec(line)
  let start = Math.max(0, (focus?.index ?? 0) - 32)
  let end = Math.min(line.length, start + 145)
  let tail = Math.max(end, line.length - 58)
  const low = (i: number) => line.charCodeAt(i) >= 0xdc00 && line.charCodeAt(i) <= 0xdfff
  if (low(start)) start--
  if (low(end)) end--
  if (low(tail)) tail--
  return `[截断·回查原文]${start ? '…' : ''}${line.slice(start, end)}${tail > end ? '…' : ''}${line.slice(tail)}`
}

function collect(sources: readonly CheckpointSource[], rules: Rules): Entry[] {
  const entries: Entry[] = []
  const fields = new Map<string, Array<{ entry: Entry; value: string }>>()
  const add = (entry: Entry): void => {
    entries.push(entry)
    if (!entry.source.startsWith('U') || !['decision', 'revision', 'withdraw', 'conflict'].includes(entry.kind)) return
    const field = assignment(entry.text)
    if (!field || (!field.value && entry.kind !== 'withdraw')) return
    const earlier = fields.get(field.key) ?? []
    if (entry.kind === 'withdraw' && field.value && field.value !== earlier.at(-1)?.value) return
    if (entry.kind === 'revision' || entry.kind === 'withdraw') {
      // A withdrawal is a tombstone, not an instruction to pop back to an older value.
      entry.replaces = earlier.at(-1)?.entry.source ?? entry.replaces
      for (const old of earlier) old.entry.omitted = true
      earlier.length = 0
    } else if (
      entry.kind !== 'conflict' &&
      earlier.length &&
      (earlier.at(-1)!.value !== field.value || earlier.some((item) => item.entry.kind === 'conflict'))
    ) {
      earlier.at(-1)!.entry.kind = 'conflict'
      entry.kind = 'conflict'
    }
    if (entry.kind !== 'withdraw') earlier.push({ entry, value: field.value })
    fields.set(field.key, earlier)
  }

  let turn = 0
  for (const row of sources) {
    const user = row.role === 'user'
    if (user) turn++
    const label = SOURCE[row.role]
    if (!label) continue
    const source = label + turn
    if (row.role === 'tool') {
      // Never copy a tool's free-form prose into the user ledger or claim a confirmed success.
      const output = row.text.indexOf('\nOutput: ')
      const match = ACTION.exec(output < 0 ? row.text : row.text.slice(output + '\nOutput: '.length))
      if (match) add({ source, text: match[0], kind: 'action', historical: false })
      continue
    }
    const { prior, current } = splitHistory(user ? unwrapMessageReplyCurrentText(row.text) : row.text)
    if (prior) {
      // Read bounded attributed bullets once. Do not re-scan the summary as new user prose.
      let inNotes = false
      for (const line of prior.split('\n')) {
        if (/^(?:- \*\*|### )/.test(line)) {
          inNotes = /^- \*\*(?:Hard Constraints \/ Redlines|Mid-Session Decisions & Corrections)\*\*:/.test(line)
        }
        if (!inNotes || !line.startsWith('  - ')) continue
        const m = /^  - \[(?:历史 )?([UATGPH]\d+) ([^\]]+)\] (.+)$/.exec(line)
        if (!m) {
          // Checkpoints written before attributed entries have no reliable author or turn.
          const text = line.slice(4)
          const kind = classify(text, true, rules)
          if (kind) add({ source: 'H0', text, kind, historical: true })
          continue
        }
        const kind = classify(m[3]!, /^[UH]/.test(m[1]!), rules)
        if (kind) add({
          source: m[1]!, text: m[3]!, historical: true,
          kind: m[2]!.startsWith('冲突') ? 'conflict' : kind,
          replaces: /替代 (U\d+)$/.exec(m[2]!)?.[1],
        })
      }
    }
    const before = entries.length
    for (const clause of rules.split(current)) {
      const kind = classify(clause, user, rules)
      if (kind) add({ source, text: clause, kind, historical: false })
    }
    if (user && current.length > 480 && before === entries.length) {
      add({ source, text: current.slice(-180).replace(/^[\uDC00-\uDFFF]/, ''), kind: 'note', historical: false })
    }
  }
  return entries
}

const LABELS: Record<Kind, string> = {
  redline: '限制', withdraw: '撤回·不恢复旧值', action: '回执待核实·勿重复', revision: '修订',
  conflict: '冲突·仅确认该字段', decision: '原话', note: '尾注·回查',
}

/** Choose by priority/newest first, then emit in the source order within each section. */
export function renderCheckpointDecisions(
  sources: readonly CheckpointSource[], rules: Rules, budget: number,
): string[] {
  const entries = collect(sources, rules)
  const ranked = entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => !entry.omitted)
  const priority = (e: Entry) => {
    if (e.kind === 'withdraw') return 6
    if (e.kind === 'redline') return e.source.startsWith('U') ? 5 : 4
    if (e.kind === 'decision' || e.kind === 'note') return e.kind === 'decision' ? 1 : 0
    return e.kind === 'action' ? 2 : 3
  }
  ranked.sort((a, b) => priority(b.entry) - priority(a.entry)
    || Number(a.entry.historical) - Number(b.entry.historical) || b.index - a.index)
  const lines: string[] = []
  const guard = '- U/A/T/P/G=用户/助手/工具/计划/目标+轮次；历史非新授权。按对象、字段和生效时间核对；撤销不恢复旧值，冲突、截断或缺项先回查。'
  if (!ranked.length || budget < guard.length + 1) return lines
  lines.push(guard)
  let remaining = budget - guard.length - 1
  // A long run of echoed assistant constraints must not starve the actual correction.
  const reserve = ranked.some(({ entry }) => priority(entry) === 3) ? Math.min(310, Math.floor(remaining / 3)) : 0
  for (const hard of [true, false]) {
    const header = hard ? '- **Hard Constraints / Redlines**:' : '- **Mid-Session Decisions & Corrections**:'
    let room = remaining - (hard ? reserve : 0) - header.length - 1
    const selected: Array<{ index: number; line: string }> = []
    const seen = new Set<string>()
    for (const { entry, index } of ranked) {
      if (room <= 0) break
      if (hard !== (priority(entry) >= 4)) continue
      // Only protected evidence may borrow idle space above the original 520-char allowance.
      if (!hard && priority(entry) < 2 && remaining - room >= 520) break
      const key = entry.source[0] + ':' + entry.text
      if (seen.has(key)) continue
      seen.add(key)
      const ref = entry.replaces ? `·替代 ${entry.replaces}` : ''
      const status = AMBIGUOUS.test(entry.text) ? '待核实' : LABELS[entry.kind]
      const line = `  - [${entry.historical ? '历史 ' : ''}${entry.source} ${status}${ref}] ${excerpt(entry.text, rules)}`
      if (line.length + 1 > room || (!hard && priority(entry) < 2 && remaining - room + line.length + 1 > 520)) continue
      selected.push({ index, line })
      room -= line.length + 1
    }
    if (selected.length) {
      lines.push(header, ...selected.sort((a, b) => a.index - b.index).map((s) => s.line))
      remaining = room + (hard ? reserve : 0)
    }
  }
  return lines
}
