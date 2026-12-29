import { sha256Hex } from '@openclaude/kernel'
import { memoryControls } from './contracts/featurePorts.js'
import { locateEvidenceSpan } from './memoryProvenance.js'
import type { prepareExcerpts } from './autoDreamQueue.js'
import type { Proposal, ProposalUpsert } from './autoDreamProposal.js'

type Reviewed = Awaited<ReturnType<typeof prepareExcerpts>>
type Source = Reviewed['selected'][number]
type Anchor = { seq: number; start: number; length: number; fingerprint: string }
export type EvidenceAnchors = Record<string, Anchor>

// Evidence is an untrusted substring: "use English" may be quoted from
// "use English for this reply only". Evaluate its enclosing user slice.
const temporary = [
  /(?:请勿|不要|不想|别|不许|禁止)(?:把.{0,24})?(?:存入记忆|(?:保)?存(?=$|[。！；，,.!]|(?:这|本)(?:条|个偏好|次对话|轮))|记住|留到下次|记录这个偏好)|(?:我|用户)撤回(?:刚才|之前|上次)|试行(?:[一二两三四五六七八九十\d]+|几)(?:期|天|周|月|场)/u,
  /\b(?:do not|don['’]t|never) (?:remember|save) (?:this|that)\b/iu,
  /(?:本周|这周|本月|这个月|今天|今晚|本期|这期|这份|本次)(?:[，,：: ]{0,2})(?:单独|破例|例外|暂时|暂且|仅用|改用)|(?:下周|下期|下次|之后)(?:再)?恢复(?:原|默认|正常|中文|英文)/u,
  /\b(?:this (?:week|month|edition) only|only (?:this (?:week|month|time)|today)|just for (?:this week|now))\b/iu,
  /(?:仅|只)(?:限|有|在|针对|是)?(?:今天|本周|本月|今晚|这周|(?:这|本)(?:一)?(?:次|回|轮|份|篇|条|封|场|个请求|个对话))/u,
  /(?:这一次|这次|本次|这一回|本轮)(?!起|开始|以后)(?:先|暂|例外|不用|请|帮|改|用|换|就|要|按|[，,：:])/u,
  /临时(?:用|改|换|调整|要求|例外|先|一下|性)|(?:不|别|不要)(?:把.{0,20})?(?:记成|设为|改成)(?:我的)?(?:长期|默认)/u,
  /\b(?:one[- ]off|just (?:this|for (?:this|today))|this (?:time|once) only|for this (?:reply|response|turn|request|session|document) only|temporar(?:y|ily))\b/iu,
]
export const oneOff = (text: string) => temporary.some(rule => rule.test(text))

function temporaryBound(text: string, quote: string) {
  if (!oneOff(text)) return false
  // A switch of subject can isolate a different, explicitly durable rule.
  // Never carve a quote out of a turn-wide refusal, or a qualified sentence.
  if (/(?:整(?:段|个)对话|本轮|这轮|本次对话|这次对话|所有内容|任何内容|都不要|全部不要|一概不)/u.test(text)) return true
  const parts = text.split(/[。；;！？\n]\s*(?=另外|另一个|另一件|说回|换个话题)/u)
  if (parts.length === 1) return true
  const hits = parts.filter(part => part.includes(quote.replace(/[。；;！？\n]$/u, '')))
  const scoped = hits[0]
  return hits.length !== 1 || !scoped || oneOff(scoped) || !/(?:以后|今后|长期|始终|一律|默认|每次)/u.test(scoped)
}

// Legacy proposals need not carry a quote. Scope a temporary override to
// matching notes only; word overlap is a veto, never evidence of provenance.
function temporaryUnbound(row: ProposalUpsert, slices: string[]) {
  const fields = [row.name, row.description, row.body, row.evidence ?? '']
  if (fields.some(oneOff)) return true
  const temporarySlices = slices.filter(oneOff)
  if (!temporarySlices.length) return false
  if (temporarySlices.length === slices.length) return true
  const matching = slices.filter(text => fields.some(field => field.length >= 2 && text.includes(field)))
  if (matching.length) return matching.some(oneOff)
  const words = new Intl.Segmenter('zh', { granularity: 'word' })
  const tokens = new Set([...words.segment(fields.join(' ').toLowerCase())]
    .filter(part => part.isWordLike && part.segment.length >= 2).map(part => part.segment))
  const related = slices.filter(text => [...words.segment(text.toLowerCase())]
    .some(part => tokens.has(part.segment)))
  // Without any matching context, a paraphrased exception is still ambiguous.
  return !related.length || related.some(oneOff)
}

function sourceFingerprint(row: ProposalUpsert, source: Source, quote: string): string {
  return sha256Hex(JSON.stringify([row.file, row.content, source.seq, source.userHash, quote]))
}

/** Only offsets and a binding digest outlive the paid call, never the quote.
 * A fresh queue read has already verified scope, user hash and slice bounds.
 * Recompute uniqueness too: the saved position is not itself a citation. */
function replayQuote(row: ProposalUpsert, batch: Reviewed, anchor: Anchor): string {
  const index = batch.selected.findIndex(s => s.seq === anchor.seq)
  const slice = batch.userSlices[index]
  if (!slice || !Number.isSafeInteger(anchor.start) || anchor.start < 0 ||
      !Number.isSafeInteger(anchor.length) || anchor.length < 4 || anchor.length > 160 ||
      anchor.start + anchor.length > slice.length) throw new Error('AUTO_DREAM_SOURCE_CHANGED')
  const evidence = slice.slice(anchor.start, anchor.start + anchor.length)
  const source = memoryControls().matchMemorySource(evidence, batch.userSlices, batch.selected)
  if (!source || source.seq !== anchor.seq || sourceFingerprint(row, source, evidence) !== anchor.fingerprint)
    throw new Error('AUTO_DREAM_SOURCE_CHANGED')
  return evidence
}

export function bindLearningEvidence(
  proposal: Proposal, batch: Reviewed, fallback: string, replay?: EvidenceAnchors,
): EvidenceAnchors {
  const anchors: EvidenceAnchors = {}
  const { userSlices, selected } = batch
  const slices = userSlices.length ? userSlices : [fallback]
  proposal.upserts = proposal.upserts.filter(row => {
    const anchor = replay?.[row.file]
    if (anchor) row.evidence = replayQuote(row, batch, anchor)
    const source = memoryControls().matchMemorySource(row.evidence, userSlices, selected)
    if (!source || !row.evidence) return !temporaryUnbound(row, slices)
    const text = userSlices[selected.indexOf(source)]!
    if (temporaryBound(text, row.evidence)) return false
    const span = locateEvidenceSpan(text, row.evidence)
    if (span) {
      const matchedText = text.slice(span.start, span.start + span.length)
      anchors[row.file] = {
        seq: source.seq, start: span.start, length: span.length,
        fingerprint: sourceFingerprint(row, source, matchedText),
      }
    }
    return true
  })
  return anchors
}

export function compactProposal(proposal: Proposal): string {
  return JSON.stringify({
    upserts: proposal.upserts.map(({ file, name, description, type, body }) => ({ file, name, description, type, body })),
    deletes: proposal.deletes,
    summary: '',
  })
}
