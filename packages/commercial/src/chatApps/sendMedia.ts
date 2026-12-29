import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { type RetryDelivery, deliveryQueue, deliveryStatus } from './deliveryQueue.js'
import { UnsupportedDingFormat } from './dingFormats.js'
import {
  type DeliveryFile,
  LinkOnly,
  type MediaServices,
  mediaBudget,
  mediaLimit,
} from './mediaStore.js'
import { type Incoming, MediaTooLarge, type Platform } from './protocol.js'
import type { TurnGuard } from './receiveMedia.js'
export { deliveryCommand, type RetryDelivery } from './deliveryQueue.js'

const root = '/home/agent/.openclaude/'
const dir = `${root}generated/`
const privatePath = /\/home\/agent\/\.openclaude\/[^\n`"'<>，。！？；]*/gu
const filePath =
  /\/home\/agent\/\.openclaude\/generated\/((?:[^/\\\s\p{Cc}\p{Cf}`"<>|，。！？、；：,!?;:)）\]}】]{1,120}\/){0,5}[^/\\\p{Cc}\p{Cf}`"<>|]{1,180}?\.[a-zA-Z0-9]{1,12})(?=$|[\s`"'<>，。！？、；：,!?;:)）\]}】]|\.(?![a-z0-9]))/gu

// Streaming snapshots can end anywhere in an absolute path. Hold that suffix
// until the *final* frame; in particular QQ cannot retract previously sent text.
export function channelPreview(text: string) {
  const pos = text.indexOf(root)
  if (pos !== -1) text = text.slice(0, pos)
  for (let n = Math.min(root.length - 1, text.length); n > 0; n--) {
    if (text.endsWith(root.slice(0, n))) {
      text = text.slice(0, -n)
      break
    }
  }
  return text.replace(/(?:!?\[[^\]\n]{0,180}\]\(|`+)$/u, '').trimEnd()
}

function artifact(path: string): DeliveryFile | undefined {
  if (!path.startsWith(dir)) return
  const rel = path.slice(dir.length)
  if (
    !rel ||
    rel !== rel.trim() ||
    rel.includes('..') ||
    /[\\\p{Cc}\p{Cf}`"<>|]/u.test(rel) ||
    !/\.[a-z0-9]{1,12}$/i.test(rel) ||
    Buffer.byteLength(rel) > 380
  )
    return
  const segments = rel.split('/')
  if (segments.length < 1 || segments.length > 6) return
  if (segments.some((s) => !s || s !== s.trim() || s.startsWith('.'))) return
  const filename = basename(rel)
  if (Buffer.byteLength(filename) > 255) return
  return { path, filename }
}

function cleanPrivatePath(path: string, redactAll: boolean): string {
  if (redactAll || !path.startsWith(root)) return '（请在从简查看）'
  const rel = path.slice(root.length)
  if (!rel || rel.includes('..') || /[\\\p{Cc}\p{Cf}]/u.test(rel)) return '（请在从简查看）'
  const segments = rel.split('/')
  if (segments.some((seg) => !seg || seg.startsWith('.') || seg.toLowerCase() === 'secrets')) {
    return '（请在从简查看）'
  }
  return rel
}

export function extractArtifacts(
  text: string,
  cards: readonly string[],
  opts?: { redactPrivatePaths?: boolean },
) {
  const redactAll = Boolean(opts?.redactPrivatePaths)
  const files = new Map<string, DeliveryFile>()
  function add(path: string) {
    const f = artifact(path)
    if (f && files.size < 21) files.set(path, f)
    return f
  }
  let fenced = false
  const lines = text.split('\n').map((line) => {
    if (/^\s*(?:`{3}|~{3})/.test(line)) fenced = !fenced
    if (!fenced && !/^\s*>/.test(line)) {
      line = line
        .replace(
          /!?\[([^\]\n]*)\]\((\/home\/agent\/\.openclaude\/generated\/[^()\n]+)\)/g,
          (_, title, path) => {
            const f = add(path)
            return f ? title || f.filename : '请在从简查看'
          },
        )
        .replace(filePath, (path, rel, offset, original) => {
          if (offset && /[a-zA-Z0-9_./]/.test(original[offset - 1])) return path
          const f = add(path)
          return f ? f.filename : rel
        })
    }
    return line.replace(privatePath, (match) => cleanPrivatePath(match, redactAll))
  })
  for (const path of cards) add(path)
  return { text: lines.join('\n').trim(), files: [...files.values()] }
}

interface SendOptions extends TurnGuard {
  platform: Platform
  message: Incoming
  delivery: RetryDelivery
  services?: MediaServices
}

// Name only a small, plain-text sample. In particular, do not turn an
// untrusted filename into a group mention or Markdown instructions.
function names(files: DeliveryFile[], group: boolean) {
  if (group || files.length === 0 || files.length > 2) return ''
  const labels = files.map((f) => f.filename)
  if (!labels.every((n) => /^[\p{L}\p{N} _().（）-]{1,24}$/u.test(n))) return ''
  return `（${labels.join('、')}）`
}

type Report = {
  sent: number
  missing: number
  changed: number
  failed: number
  tooLarge: number
  unsupported: DeliveryFile[]
  extra: number
  limited: number
  held: DeliveryFile[]
}

function describe(r: Report, platform: Platform, group: boolean) {
  const status: string[] = []
  if (r.sent) status.push(`已发送${r.sent}个附件。`)
  if (r.missing) status.push(`${r.missing}个文件未能核实为本轮产物，请在从简查看。`)
  if (r.changed) status.push(`${r.changed}个附件的原件已变化或未能核实，请在从简原会话查看。`)
  if (r.failed) status.push(`${r.failed}个附件未确认送达。`)
  if (r.tooLarge) status.push(`${r.tooLarge}个附件超过平台大小限制。`)
  if (r.unsupported.length)
    status.push(
      `钉钉不支持直接发送${r.unsupported.length}个附件${names(r.unsupported, group)}的格式。`,
    )
  if (r.limited) status.push(`受格式、大小或会话限制，${r.limited}个附件无法直发。`)
  if (r.held.length) {
    const reason = platform === 'qq' ? 'QQ 每轮最多直发1件' : '本轮已达直发额度'
    status.push(`${reason}，另有${r.held.length}件${names(r.held, group)}未直发。`)
  }
  if (r.extra) status.push(`单次最多回传5件，另有${r.extra}件未直发。`)
  return status
}

function retrieval(link: string | undefined, group: boolean) {
  if (group) return '请联系发起人在从简查看。'
  if (!link) return '请在从简原会话查看。'
  return `${link.includes('?delivery=') ? '登录从简取回（24小时内有效）：' : '登录从简查看：'}\n${link}`
}

export async function sendArtifacts(opts: SendOptions) {
  const { services, message, platform, uid, current, signal, delivery } = opts
  const { peer, files, since } = delivery
  const group = Boolean(message.group)
  const report: Report = {
    sent: 0,
    missing: 0,
    changed: 0,
    failed: 0,
    tooLarge: 0,
    unsupported: [],
    extra: 0,
    limited: 0,
    held: [],
  }
  let attempted = 0
  let remaining = mediaBudget
  const fallback: DeliveryFile[] = []
  const count = group ? 5 : 20
  const queue = deliveryQueue(delivery, count)
  for (const candidate of files.slice(0, count)) {
    if (!(await current())) return
    const index = queue.manifest.findIndex((i) => i.file.path === candidate.path)
    const item = queue.manifest[index]
    if (!item) continue
    const original = item.file
    const extra = index >= 5
    const web = item.state === 'web'
    const expected = delivery.fingerprints?.get(original.path)
    let version: string | undefined
    // File metadata is observed on the same authorized read as native bytes.
    // Web-only originals and overflow require neither a pull nor a body buffer.
    const part = await services
      ?.open(
        uid,
        original,
        since,
        extra || (web && !!original.version),
        delivery.notAfter,
        (value) => {
          version = value
        },
      )
      .catch((error) => (error instanceof LinkOnly ? null : undefined))
    const digest = part ? createHash('sha256').update(part.content).digest('hex') : undefined
    const changed =
      (original.version && original.version !== version) ||
      (expected && expected !== digest && !(web && original.version && part === null)) ||
      (delivery.fingerprints && !expected && !web)
    if (part === undefined || changed) {
      if (delivery.manifest || delivery.fingerprints) report.changed++
      else report.missing++
      queue.record(item, original, 'missing')
      continue
    }
    if (!(await current())) return
    const file = version ? { ...original, version } : original
    if (
      !part ||
      extra ||
      web ||
      !message.sendMedia ||
      part.content.length > mediaLimit(part.kind)
    ) {
      if (extra) report.extra++
      else report.limited++
      queue.record(item, file, 'web', digest)
      fallback.push(file)
      continue
    }
    // QQ can spend one passive sequence on typing, one on the answer stream
    // and one on a terminal text fallback. Reserve only one native send.
    if ((platform === 'qq' && attempted > 0) || part.content.length > remaining) {
      if (item.state !== 'failed') report.held.push(file)
      queue.record(item, file, 'held', digest)
      fallback.push(file)
    } else {
      attempted++
      remaining -= part.content.length
      try {
        await message.sendMedia(part, AbortSignal.any([signal, AbortSignal.timeout(45000)]))
        report.sent++
        queue.record(item, file, 'sent', digest)
      } catch (error) {
        fallback.push(file)
        if (error instanceof MediaTooLarge || error instanceof UnsupportedDingFormat) {
          if (error instanceof MediaTooLarge) report.tooLarge++
          else report.unsupported.push(file)
          queue.record(item, file, 'web', digest)
          continue
        }
        report.failed++
        queue.record(item, file, 'failed', digest)
      }
    }
  }

  if (!(await current())) return
  const status = describe(report, platform, group)
  const { archive, retry } = queue.result()
  if (files.length > count)
    status.push(group ? '其余请联系发起人在从简查看。' : '第21件起请在从简原会话查看。')
  if (fallback.length) {
    const link =
      !group && peer
        ? await services?.link?.({ uid, peer, files: fallback }).catch(() => undefined)
        : undefined
    status.push(retrieval(link, group))
  }
  const minutes = Math.ceil((delivery.until - Date.now()) / 60000)
  if (retry && minutes > 0) {
    const held = retry.manifest?.filter((i) => i.state === 'held').length ?? 0
    status.push(
      held
        ? `可在${minutes}分钟内回复“下一份”继续接收，或回复“重发附件”优先领取未发件。`
        : `若未收到，可在${minutes}分钟内回复“重发附件”。`,
    )
  }
  const summary = deliveryStatus(archive, group)
  if (summary && minutes > 0) status.push(summary)
  const mediaState: 'ok' | 'limited' | 'failed' =
    report.failed ||
    report.missing ||
    report.changed ||
    archive?.manifest?.some((i) => i.state === 'failed')
      ? 'failed'
      : fallback.length || files.length > count || archive?.pendingCount
        ? 'limited'
        : 'ok'
  return { mediaState, notice: status.join('\n'), retry, archive }
}
