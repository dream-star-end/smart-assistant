import { sha256Hex } from '@openclaude/kernel'
import { archiveCorrectedAutoNote, paths } from '@openclaude/storage'
import type { AutoDreamTrigger } from './autoDream.js'
import { oneOff } from './autoDreamEvidence.js'
import type { MemorySnapshot } from './autoDreamProposal.js'
import { sourceAllowed, type prepareExcerpts } from './autoDreamQueue.js'
import type { CoreMemoryFileEntry } from './autoDreamSemanticConsolidator.js'
import { memoryControls } from './contracts/featurePorts.js'

type SourceBatch = Awaited<ReturnType<typeof prepareExcerpts>>
type Context = {
  trigger: AutoDreamTrigger
  batch: SourceBatch
  memory: MemorySnapshot
  enhanced?: true
  authorizationEpoch?: string
  isStillAuthorized: () => Promise<boolean>
}
type Note = CoreMemoryFileEntry
type Change = { topic: string; oldValue: string; newValue: string }

// Only compare literal durations with the same qualifier. A change in how a
// limit is written is not evidence that its value was revoked.
function duration(value: string) {
  const m = /^(至多|至多为|不超过|至少|不少于)?(\d+|[零一二两三四五六七八九十百千]+)(毫秒|秒钟?|分钟|小时|天)$/u.exec(value)
  if (!m) return
  let n = Number(m[2])
  if (Number.isNaN(n)) {
    let total = 0
    let digit = 0
    for (const ch of m[2]!.replaceAll('两', '二')) {
      const unit = '十百千'.indexOf(ch)
      if (unit < 0) digit = '零一二三四五六七八九'.indexOf(ch)
      else {
        total += (digit || 1) * 10 ** (unit + 1)
        digit = 0
      }
    }
    n = total + digit
  }
  const scale: Record<string, number> = { 毫秒: 1, 秒: 1000, 秒钟: 1000, 分钟: 60000, 小时: 3600000, 天: 86400000 }
  const ms = n * scale[m[3]!]!
  if (Number.isSafeInteger(ms)) return { qualifier: m[1], ms }
}

// Whole utterance, literal old/new values. No fuzzy or LLM tie-breaking:
// questions, qualifications, quotes, instructions to forget and exceptions
// must never confer authority to replace a preference.
function explicitChange(text: string): Change | undefined {
  if (text.length > 160 || oneOff(text) || /(?:可能|暂|如果|或者?|还是|也许|比如|试试|示例|不要|仅|只限|本周|本月|今天|这次|不确定|考虑|建议|假如|吗|呢|吧)/u.test(text)) return
  const match = /^(?:从现在起|以后|今后|长期|永久)[，, ]?([\p{L}\d_-]{2,32}?)从([\p{L}\d_-]{1,48}?)(?:改为|改成|换成)([\p{L}\d_-]{1,48})[。.]?$/u.exec(text)
  if (!match || match[2] === match[3]) return
  const previous = duration(match[2]!)
  const next = duration(match[3]!)
  if (previous && next && previous.qualifier === next.qualifier && previous.ms === next.ms) return
  return { topic: match[1]!, oldValue: match[2]!, newValue: match[3]! }
}

function matchingNote(notes: Note[], value: string) {
  return notes.find(note => {
    const body = note.body.replace(/[。.]$/u, '')
    return body === value || body === `${note.name}：${value}` || body === `${note.name}: ${value}`
  })
}

async function evidenceValid(ctx: Context, pair: Note[]): Promise<boolean> {
  const { trigger, batch } = ctx
  const { agentId, userId } = trigger
  const i = batch.selected.findIndex(s => s.seq === trigger.markerSeq && s.id === trigger.sessionKey)
  const source = batch.selected[i]
  const slice = batch.reviewed[i]
  if (!source?.peerId || source.channel !== 'webchat' || source.seq !== slice?.seq ||
      slice.offset !== 0 || !slice.done || !(await sourceAllowed(source, trigger))) return false
  for (const note of pair) {
    const proof = await memoryControls().verifiedMemoryOrigin(userId, agentId, note.file, note.rawContent)
    if (!proof.sourceSessionVerified) return false
  }
  const turn = source.readTurn()
  return Boolean(turn && sha256Hex(turn.user) === source.userHash &&
    turn.user === trigger.userText && turn.user.trim() === batch.userSlices[i])
}

/** Never add a new value or use a note emitted by this extraction. The
 * enhanced path can only archive one already obsolete, proven auto note.
 * Ordinary learning and every uncertain case leave both originals alone. */
export async function reviewCorrections(ctx: Context, files: Note[], batchId: string) {
  const { trigger, batch, memory } = ctx
  const text = trigger.userText.trim()
  const inputs = [...batch.userSlices, text].filter(line =>
    oneOff(line) || /改为|改成|改用|换成|转为|不再|更正|纠正/u.test(line))
  const protectedFiles = new Set(files.filter(f => inputs.some(line => line.includes(f.name))).map(f => f.file))
  const unchanged = { protectedFiles, archived: undefined }
  if (!ctx.enhanced || !/^[0-9a-f]{32}$/.test(ctx.authorizationEpoch ?? '') || trigger.projectId) return unchanged
  const change = explicitChange(text)
  if (!change || batch.userSlices.filter(line => line.includes(change.topic)).length !== 1) return unchanged
  const pair = files.filter(f => f.name === change.topic)
  if (pair.length !== 2 || pair[0]!.type !== pair[1]!.type) return unchanged
  if (pair.some(f => !memory.rendered.some(m => m.file === f.file && m.content === f.rawContent))) return unchanged
  const previous = matchingNote(pair, change.oldValue)
  const current = matchingNote(pair, change.newValue)
  if (!previous || !current || previous === current || !(await evidenceValid(ctx, pair))) return unchanged
  const archived = await archiveCorrectedAutoNote({
    agentDir: paths.agentDir(trigger.agentId), batchId, topic: change.topic, previous, current,
    verifyEvidenceAndConsent: async () => await ctx.isStillAuthorized() && await evidenceValid(ctx, pair),
  })
  if (archived) memoryControls().invalidateMemoryHints(trigger.agentId)
  return { protectedFiles, archived }
}
