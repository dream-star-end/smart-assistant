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
type Change = { topic: string; oldValue?: string; newValue: string }

const PERSONAL_CORRECTION_CHANNELS = new Set([
  'webchat', 'wechat', 'wecom', 'feishu', 'dingtalk', 'qq', 'telegram', 'discord', 'slack',
])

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

// Persistent preference change with natural phrasing. Keep rejecting questions,
// tentative ideas, quotes, exceptions and one-off overrides.
function explicitChange(text: string): Change | undefined {
  if (text.length > 300 || oneOff(text) || /(?:可能|暂|如果|或者?|也许|比如|试试|示例|仅|只限|本周|本月|今天|这次|不确定|考虑|建议|假如|吗|呢|[?？])/u.test(text)) return
  const fromTo = /^(?:从现在起|以后|今后|长期|永久)[，, ]?(?:把|将)?([\p{L}\d_-]{2,32}?)从([\p{L}\d_-]{1,48}?)(?:改为|改成|换成|改用)([\p{L}\d_-]{1,48})(?:吧)?[。.]?$/u.exec(text)
  if (fromTo) {
    if (fromTo[2] === fromTo[3]) return
    const previous = duration(fromTo[2]!)
    const next = duration(fromTo[3]!)
    if (previous && next && previous.qualifier === next.qualifier && previous.ms === next.ms) return
    return { topic: fromTo[1]!, oldValue: fromTo[2]!, newValue: fromTo[3]! }
  }
  const direct = /^(?:从现在起|以后|今后|长期|永久)[，, ]?(?:把|将)?([\p{L}\d_-]{2,32}?)(?:统一|全部|都)?(?:改为|改成|换成|改用)([\p{L}\d_-]{1,48}?)(?:[，, ]*(?:不再用|不要用?|不用)([\p{L}\d_-]{1,48}?)(?:了)?)?(?:吧)?[。.]?$/u.exec(text)
  if (!direct) return
  const oldValue = direct[3] || undefined
  const newValue = direct[2]!
  if (oldValue && oldValue === newValue) return
  if (oldValue) {
    const previous = duration(oldValue)
    const next = duration(newValue)
    if (previous && next && previous.qualifier === next.qualifier && previous.ms === next.ms) return
  }
  return { topic: direct[1]!, oldValue, newValue }
}

function normalizeTopic(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

function matchingNote(notes: Note[], value: string) {
  const exact = notes.find(note => {
    const body = note.body.replace(/[。.]$/u, '')
    return body === value || body === `${note.name}：${value}` || body === `${note.name}: ${value}`
  })
  if (exact) return exact
  const hits = notes.filter(note => note.body.includes(value))
  return hits.length === 1 ? hits[0] : undefined
}

async function evidenceValid(ctx: Context, notes: Note[], index: number): Promise<boolean> {
  const { trigger, batch } = ctx
  const { agentId, userId } = trigger
  const source = batch.selected[index]
  const slice = batch.reviewed[index]
  const hasOrigin = source
    ? source.channel === 'webchat'
      ? Boolean(source.peerId)
      : Boolean(source.peerId) || source.id.includes(`:${source.channel}:dm:`)
    : false
  if (!source || !hasOrigin || !PERSONAL_CORRECTION_CHANNELS.has(source.channel) || source.seq !== slice?.seq ||
      slice.offset !== 0 || !slice.done || !(await sourceAllowed(source, trigger))) return false
  for (const note of notes) {
    const proof = await memoryControls().verifiedMemoryOrigin(userId, agentId, note.file, note.rawContent)
    if (!proof.sourceSessionVerified) return false
  }
  const turn = source.readTurn()
  return Boolean(turn && sha256Hex(turn.user) === source.userHash &&
    turn.user.trim() === batch.userSlices[index])
}

/** Never add a new value or use a note emitted by this extraction. The
 * enhanced path can archive an already obsolete, proven auto note.
 * Ordinary learning and every uncertain case leave originals alone. */
export async function reviewCorrections(ctx: Context, files: Note[], batchId: string) {
  const { trigger, batch, memory } = ctx
  const text = trigger.userText.trim()
  const inputs = [...batch.userSlices, text].filter(line =>
    oneOff(line) || /改为|改成|改用|换成|转为|不再|更正|纠正/u.test(line))
  const normalizedInputs = inputs.map(normalizeTopic)
  const protectedFiles = new Set(
    files.filter(f => {
      const topic = normalizeTopic(f.name)
      return normalizedInputs.some(line => line.includes(topic))
    }).map(f => f.file),
  )
  const unchanged = { protectedFiles, archived: undefined }
  if (!ctx.enhanced || !/^[0-9a-f]{32}$/.test(ctx.authorizationEpoch ?? '') || trigger.projectId) return unchanged
  let matchedIndex = -1
  let change: Change | undefined
  // Scan selected batch slices from newest to oldest so backlog >8 turns never disables corrections.
  for (let i = batch.userSlices.length - 1; i >= 0; i--) {
    const candidate = explicitChange(batch.userSlices[i]!.trim())
    if (candidate) {
      matchedIndex = i
      change = candidate
      break
    }
  }
  if (!change || matchedIndex < 0) return unchanged
  const normChangeTopic = normalizeTopic(change.topic)
  if (batch.userSlices.filter(line => normalizeTopic(line).includes(normChangeTopic)).length !== 1) return unchanged
  const sameTopic = files.filter(f => normalizeTopic(f.name) === normChangeTopic)
  if (!sameTopic.length) return unchanged
  const current = matchingNote(sameTopic, change.newValue)
  const previous = change.oldValue
    ? matchingNote(sameTopic.filter(n => n !== current), change.oldValue)
    : sameTopic.length === 1 && !current
      ? sameTopic[0]
      : sameTopic.length === 2 && current
        ? sameTopic.find(n => n !== current)
        : undefined
  if (!previous || previous === current) return unchanged
  if (current && previous.type !== current.type) return unchanged
  const checked = current ? [previous, current] : [previous]
  if (checked.some(f => !memory.rendered.some(m => m.file === f.file && m.content === f.rawContent))) return unchanged
  if (!(await evidenceValid(ctx, checked, matchedIndex))) return unchanged
  const archived = await archiveCorrectedAutoNote({
    agentDir: paths.agentDir(trigger.agentId), batchId, topic: previous.name, previous, current,
    verifyEvidenceAndConsent: async () => await ctx.isStillAuthorized() && await evidenceValid(ctx, checked, matchedIndex),
  })
  if (archived) memoryControls().invalidateMemoryHints(trigger.agentId)
  return { protectedFiles, archived }
}
