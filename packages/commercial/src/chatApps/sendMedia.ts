import { createHash } from 'node:crypto'
import { UnsupportedDingFormat } from './dingFormats.js'
import { MediaTooLarge, type Incoming, type Platform } from './protocol.js'
import {
  LinkOnly,
  mediaBudget,
  mediaLimit,
  type DeliveryFile,
  type MediaServices,
} from './mediaStore.js'
import type { TurnGuard } from './receiveMedia.js'

const root = '/home/agent/.openclaude/'
const dir = `${root}generated/`
const privatePath = /\/home\/agent\/\.openclaude\/[^\n`"'<>，。！？；]*/gu
const filePath =
  /\/home\/agent\/\.openclaude\/generated\/([^/\\\p{Cc}\p{Cf}`"<>|]{1,180}?\.[a-zA-Z0-9]{1,12})(?=$|[\s`"'<>，。！？、；：,!?;:)）\]}】]|\.(?![a-z0-9]))/gu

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
  const filename = path.slice(dir.length)
  if (
    !filename ||
    filename !== filename.trim() ||
    filename.startsWith('.') ||
    filename.includes('..') ||
    /[\/\\\p{Cc}\p{Cf}`"<>|]/u.test(filename) ||
    !/\.[a-z0-9]{1,12}$/i.test(filename) ||
    Buffer.byteLength(filename) > 255
  )
    return
  return { path, filename }
}

export function extractArtifacts(text: string, cards: readonly string[]) {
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
        .replace(filePath, (path, filename, offset, original) => {
          if (offset && /[a-zA-Z0-9_./]/.test(original[offset - 1])) return path
          return add(path) ? filename : path
        })
    }
    return line.replace(privatePath, '（请在从简查看）')
  })
  for (const path of cards) add(path)
  return { text: lines.join('\n').trim(), files: [...files.values()] }
}

export interface RetryDelivery {
  peer: string
  files: DeliveryFile[]
  since: number
  until: number
  fingerprints?: Map<string, string>
  notAfter?: number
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
  return `${link.includes('?delivery=') ? '登录从简取回（15分钟内有效）：' : '登录从简查看：'}\n${link}`
}

export async function sendArtifacts(opts: SendOptions) {
  const { services, message, platform, uid, current, signal, delivery } = opts
  const { peer, files, since } = delivery
  const group = Boolean(message.group)
  const report: Report = {
    sent: 0,
    missing: 0,
    failed: 0,
    tooLarge: 0,
    unsupported: [],
    extra: 0,
    limited: 0,
    held: [],
  }
  let attempted = 0
  let remaining = mediaBudget
  const retry: DeliveryFile[] = []
  const archived: DeliveryFile[] = []
  const fingerprints = new Map<string, string>()
  const fallback: DeliveryFile[] = []
  const count = group ? 5 : 20
  for (const [index, file] of files.slice(0, count).entries()) {
    if (!(await current())) return
    const extra = index >= 5
    // Extra private files are checked for owner, freshness and provenance on
    // the same path, but need neither an upload nor a second in-memory buffer.
    const part = await services
      ?.open(uid, file, since, extra, delivery.notAfter)
      .catch((error) => (error instanceof LinkOnly ? null : undefined))
    if ((part === null || (part && extra)) && !delivery.fingerprints) {
      if (extra) report.extra++
      else report.limited++
      fallback.push(file)
      continue
    }
    if (!part || extra) {
      report.missing++
      continue
    }
    const digest = createHash('sha256').update(part.content).digest('hex')
    if (delivery.fingerprints && delivery.fingerprints.get(file.path) !== digest) {
      report.missing++
      continue
    }
    if (!(await current())) return
    if (!message.sendMedia || part.content.length > mediaLimit(part.kind)) {
      report.limited++
      fallback.push(file)
      continue
    }
    // QQ can spend one passive sequence on typing, one on the answer stream
    // and one on a terminal text fallback. Reserve only one native send.
    if ((platform === 'qq' && attempted > 0) || part.content.length > remaining) {
      report.held.push(file)
      retry.push(file)
      fallback.push(file)
    } else {
      attempted++
      remaining -= part.content.length
      try {
        await message.sendMedia(part, AbortSignal.any([signal, AbortSignal.timeout(45000)]))
        report.sent++
      } catch (error) {
        fallback.push(file)
        if (error instanceof MediaTooLarge) {
          report.tooLarge++
          continue
        }
        if (error instanceof UnsupportedDingFormat) {
          report.unsupported.push(file)
          continue
        }
        report.failed++
        retry.push(file)
      }
    }
    archived.push(file)
    fingerprints.set(file.path, digest)
  }

  if (!(await current())) return
  const status = describe(report, platform, group)
  if (files.length > count)
    status.push(group ? '其余请联系发起人在从简查看。' : '第21件起请在从简原会话查看。')
  if (fallback.length) {
    const link =
      !group && peer
        ? await services?.link?.({ uid, peer, files: fallback }).catch(() => undefined)
        : undefined
    status.push(retrieval(link, group))
    const minutes = Math.ceil((delivery.until - Date.now()) / 60000)
    if (retry.length && minutes > 0)
      status.push(
        `${report.failed ? '若未收到，' : ''}可在${minutes}分钟内回复“重发附件”${report.failed ? '' : '继续接收'}。`,
      )
  }
  const mediaState: 'ok' | 'limited' | 'failed' =
    report.failed || report.missing
      ? 'failed'
      : fallback.length || files.length > count
        ? 'limited'
        : 'ok'
  return {
    mediaState,
    notice: status.join('\n'),
    retry: retry.length ? { ...delivery, files: retry, fingerprints } : undefined,
    archive: archived.length ? { ...delivery, files: archived, fingerprints } : undefined,
  }
}
