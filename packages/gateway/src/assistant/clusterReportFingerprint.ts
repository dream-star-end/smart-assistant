import { createHash } from 'node:crypto'
import { redactTraceText } from './clusterRunsStore.js'

// Only the report's own clock is editorial. Never erase event times, amounts,
// versions, status words, or numbers from evidence. Unknown formats stay distinct.
const clock =
  /^(?:\d{4}-\d{2}-\d{2}[ T])?\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?: *(?:Z|(?:UTC)?[+-]\d{1,2}(?::?\d{2})?))?$/
const checked =
  /^(?:\*\*)?(?:巡检|检查|核验|复核|核查|报告|汇报|对账)时间(?:\*\*)? *[:：] *([^|｜]+)(?:[|｜] *(.*))?$/u
const conclusion = /^(?:\*\*)?结论（([^）]+)）(?:\*\*)? *[:：] *(.*)$/u
const field = /^(?:[-*] +)?(?:\*\*)?(影响|下一步|证据)(?:\*\*)? *[:：](?:\*\*)? */u

function canonicalBody(body: string): string {
  const raw = body.trim().replace(/\r\n/g, '\n')
  if (raw.includes('```') || raw.includes('~~~')) return raw
  const lines = raw.split('\n')
  const first = lines[0]!
  const stamp = checked.exec(first)
  const heading = conclusion.exec(first)
  if (stamp && clock.test(stamp[1]!.trim())) lines[0] = stamp[2] ?? ''
  if (heading && clock.test(heading[1]!.trim())) lines[0] = `结论：${heading[2]}`
  const content = lines.filter((line) => line.trim() !== '')
  if (!content.length) return raw
  content[0] = content[0]!.replace(/^#{1,6} +/, '').replace(/^\*\*([^*]+)\*\*$/, '$1')
  return content.map((line) => line.trimEnd().replace(field, '$1：')).join('\n')
}

export function reportFingerprint(text: string): string | null {
  // Never persist a digest derived from credentials or compare redaction placeholders
  // in place of changed evidence. A redundant notice is safer than a missed alert.
  if (redactTraceText(text, Number.MAX_SAFE_INTEGER) !== text) return null
  return createHash('sha256').update(canonicalBody(text)).digest('hex')
}
