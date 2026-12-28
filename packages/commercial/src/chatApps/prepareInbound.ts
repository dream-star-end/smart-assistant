import type { Incoming } from './protocol.js'
import { speechRequest } from './speechRequest.js'
import { mediaBudget, type MediaServices } from './mediaStore.js'
import {
  identity,
  receiveBatch,
  renderInbound,
  type Material,
  type ReceivedMediaTurn,
  type TurnGuard,
} from './receiveMedia.js'

// Lifetime and isolation follow the authenticated conversation, not the bot.
// Ambiguous additions need an explicit confirmation before they can be merged.
export type InboundRetry = {
  until: number
  batch: Material
  selected?: number
  candidate?: Material
}

type Memory = { inbound?: InboundRetry }
const names = { image: '图片', file: '文件', video: '视频', voice: '语音' }
const span = 300_000
const expired = '没有待补材料或已过 5 分钟，请将问题和材料一起发送。'

function reply(notice: string): ReceivedMediaTurn {
  return { notice, receivedCount: 0, failedCount: 0, downloadFailed: false }
}

function missing(batch: Material) {
  return batch.slots.flatMap((slot, i) => (slot.ref ? [] : [i]))
}

function checklist(batch: Material) {
  return missing(batch)
    .map((i) => `第${i + 1}件（${names[batch.slots[i]!.kind]}）`)
    .join('、')
}

// Never cache provider downloads, inline data or client previews in memory.
// Production refs are content-addressed uploads scoped to this account.
function reusable(batch: Material): Material | undefined {
  if (
    !batch.independent ||
    batch.clarify ||
    batch.slots.some(
      (slot) =>
        slot.kind === 'voice' ||
        (slot.transcript && !slot.ref) ||
        (slot.ref && !/^\/api\/media\/[\w.-]+$/.test(slot.ref.url ?? '')),
    )
  )
    return
  return {
    ...batch,
    slots: batch.slots.map((slot) => {
      if (!slot.ref) return slot
      const { kind, filename, mimeType, url } = slot.ref
      return { ...slot, ref: { kind, filename, mimeType, url } }
    }),
  }
}

function pending(batch: Material) {
  const result = renderInbound(batch)
  const received = result.receivedCount
  const missingSlots = missing(batch)
  const first = missingSlots[0]! + 1
  const auto =
    missingSlots.length === 1 && batch.slots[first - 1]?.identity ? '，或直接补发同名原件' : ''
  const notice = [
    result.notice,
    `已保留问题${received ? `和已收到的 ${received} 件材料` : ''}，5 分钟内只需补发${checklist(batch)}。先回复“补传第${first}件”再发对应附件${auto}`,
    received && '也可回复“先分析”，只看已收到的内容',
    '回复“取消补传”结束',
  ]
    .filter(Boolean)
    .join('。')
  return { ...result, notice: `${notice}。`, text: undefined, media: undefined }
}

function used(batch: Material) {
  return batch.slots.reduce((total, slot) => total + slot.size, 0)
}

function fits(batch: Material, positions: number[], addition: Material) {
  return (
    positions.length === addition.slots.length &&
    positions.every((index, j) => {
      const old = batch.slots[index]!
      const slot = addition.slots[j]!
      return !old.ref && !!slot.ref && old.kind === slot.kind
    })
  )
}

function merge(memory: Memory, retry: InboundRetry, positions: number[], addition: Material) {
  const { batch } = retry
  if (!fits(batch, positions, addition)) return reply(`请按编号逐件补发${checklist(batch)}。`)
  if (used(batch) + used(addition) > mediaBudget)
    return reply('补齐后将超过合计 50MB 的限制，请压缩后补发，或回复“先分析”。')
  for (const [j, index] of positions.entries()) {
    batch.slots[index] = { ...addition.slots[j]!, textOffset: batch.slots[index]!.textOffset }
  }
  retry.selected = retry.candidate = undefined
  if (missing(batch).length) {
    retry.until = Date.now() + span
    return pending(batch)
  }
  memory.inbound = undefined
  // A missing recording may have been replaced with another file. Never let
  // prior permission alone trigger new ASR or pass a conflicting command on.
  const audio = batch.slots.filter((slot) => slot.ref?.kind === 'audio')
  const { allowed, unclear } = speechRequest(batch.text, audio)
  if (audio.some((slot) => !slot.authorized && !slot.transcript && (unclear || allowed.has(slot))))
    return reply('已收到补传的录音，未沿用上次的转写授权。请将要转写的录音和“请转写”一起发送。')
  return renderInbound(batch)
}

async function fresh(
  m: Incoming,
  guard: TurnGuard,
  services: MediaServices | undefined,
  memory: Memory,
) {
  const batch = await receiveBatch(m, guard, services)
  if (!batch || guard.signal.aborted) return
  memory.inbound = undefined
  const result = renderInbound(batch)
  if (!batch.text || !result.failedCount || batch.slots.length !== m.media?.length) return result
  const kept = reusable(batch)
  if (!kept) return result
  if (!(await guard.current())) return
  memory.inbound = { until: Date.now() + span, batch: kept }
  return pending(kept)
}

export async function prepareInbound(
  m: Incoming,
  guard: TurnGuard,
  services: MediaServices | undefined,
  memory: Memory,
): Promise<ReceivedMediaTurn | undefined> {
  const text = m.text.trim()
  const items = m.media ?? []
  const isolated =
    !m.quote &&
    !m.loadQuote &&
    !items.some((item) => item.quoted || item.voiceText || item.kind === 'voice')
  const numbered = isolated && /^补传\s*第?\s*(\d+)\s*(?:件|张|份|个|段)?$/.exec(text)
  const ordered = isolated && text === '按顺序补传'
  const retry = memory.inbound
  if (retry && retry.until <= Date.now()) memory.inbound = undefined
  if (!memory.inbound || !retry) {
    if (numbered || ordered || (isolated && !items.length && text === '取消补传'))
      return reply(expired)
    return fresh(m, guard, services, memory)
  }
  const batch = retry.batch
  if (isolated && !items.length) {
    if (text === '取消补传') {
      memory.inbound = undefined
      return reply('已取消补传，下一条消息将作为新问题处理。')
    }
    if (text === '先分析') {
      if (!used(batch)) return reply(`还没有可分析的材料，请先补发${checklist(batch)}。`)
      memory.inbound = undefined
      return renderInbound({
        ...batch,
        text: `${batch.text}\n只分析已收到的材料；需要缺失件才能判断的部分请说明，不要猜测。`,
      })
    }
    if (ordered) {
      const chosen = retry.candidate
      if (!chosen || chosen.slots.length < 2)
        return reply(`请先按顺序一起补发${checklist(batch)}。`)
      return merge(memory, retry, missing(batch), chosen)
    }
    if (text === '单独查看' && retry.candidate) {
      memory.inbound = undefined
      return renderInbound(retry.candidate)
    }
  }
  // A new caption, quote, voice or new over-budget album starts a new turn;
  // none of them can inherit a previous question or transcription instruction.
  if (!isolated || (text && !numbered && !ordered) || items.length > 5)
    return fresh(m, guard, services, memory)
  const needed = missing(batch)
  const explicit = numbered ? Number(numbered[1]) - 1 : retry.selected
  if (explicit !== undefined && !needed.includes(explicit))
    return reply(`该编号不在待补清单中，还缺${checklist(batch)}。`)
  if (!items.length) {
    if (explicit === undefined) return reply(`请补发${checklist(batch)}。`)
    const part = batch.slots[explicit]!
    const candidate = retry.candidate
    if (candidate?.slots.length === 1 && candidate.slots[0]!.kind === part.kind)
      return merge(memory, retry, [explicit], candidate)
    retry.selected = explicit
    retry.candidate = undefined
    return reply(`请发送第${explicit + 1}件（${names[part.kind]}），只发这一件即可。`)
  }
  const item = items[0]!
  const same = needed.filter((i) => batch.slots[i]!.kind === item.kind)
  const named = identity(item)
  const unique =
    same.length === 1 &&
    named &&
    batch.slots[same[0]!]!.identity === named &&
    batch.slots.filter((slot) => slot.identity === named).length === 1
  const index = explicit ?? (unique ? same[0] : undefined)
  const matches =
    index !== undefined && items.length === 1 && item.kind === batch.slots[index]!.kind
  const addition = await receiveBatch(
    { ...m, text: '' },
    guard,
    services,
    matches || ordered ? mediaBudget - used(batch) : mediaBudget,
  )
  if (!addition || guard.signal.aborted || !(await guard.current())) return
  const result = renderInbound(addition)
  retry.candidate = retry.selected = undefined
  const safe = reusable(addition)
  if (!safe || result.failedCount) {
    return {
      ...result,
      text: undefined,
      media: undefined,
      notice: `${result.notice || '未能接收补件'}。原问题还缺${checklist(batch)}。`,
    }
  }
  if (ordered) return merge(memory, retry, needed, safe)
  if (matches && index !== undefined) return merge(memory, retry, [index], safe)
  retry.candidate = safe
  const suggestion =
    items.length === 1 && same.length
      ? `这是上次的补件吗？请回复${same.map((i) => `“补传第${i + 1}件”`).join('或')}确认，不用重发`
      : items.length > 1 && fits(batch, needed, safe)
        ? '要将刚收到的附件依次补到这些位置吗？请回复“按顺序补传”确认，不用重发'
        : '这批附件与待补项不匹配，未套用原问题。请按编号逐件补传'
  return {
    ...result,
    text: undefined,
    media: undefined,
    notice: `原问题还缺${checklist(batch)}。${suggestion}；如是新内容，请回复“单独查看”。`,
  }
}
