import { createHash } from 'node:crypto'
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
    if (f && files.size < 6) files.set(path, f)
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
}
interface SendOptions extends TurnGuard {
  platform: Platform
  message: Incoming
  delivery: RetryDelivery
  services?: MediaServices
}

export async function sendArtifacts(opts: SendOptions) {
  const { services, message, platform, uid, current, signal, delivery } = opts
  const { peer, files, since } = delivery
  let sent = 0
  let attempted = 0
  let remaining = mediaBudget
  let missing = 0
  const retry: DeliveryFile[] = []
  const fingerprints = new Map<string, string>()
  const fallback: DeliveryFile[] = []
  for (const file of files.slice(0, 5)) {
    if (!(await current())) return
    const part = await services
      ?.open(uid, file, since)
      .catch((error) => (error instanceof LinkOnly ? null : undefined))
    if (part === null && !delivery.fingerprints) {
      fallback.push(file)
      continue
    }
    if (!part) {
      missing++
      continue
    }
    const digest = createHash('sha256').update(part.content).digest('hex')
    if (delivery.fingerprints && delivery.fingerprints.get(file.path) !== digest) {
      missing++
      continue
    }
    fingerprints.set(file.path, digest)
    if (!(await current())) return
    if (!message.sendMedia || part.content.length > mediaLimit(part.kind)) {
      fallback.push(file)
      continue
    }
    // QQ can spend one passive sequence on typing, one on the answer stream
    // and one on a terminal text fallback. Reserve only one native send.
    if ((platform === 'qq' && attempted > 0) || part.content.length > remaining) {
      retry.push(file)
      fallback.push(file)
      continue
    }
    attempted++
    remaining -= part.content.length
    try {
      await message.sendMedia(part, AbortSignal.any([signal, AbortSignal.timeout(45000)]))
      sent++
    } catch (error) {
      if (!(error instanceof MediaTooLarge)) retry.push(file)
      fallback.push(file)
    }
  }
  const status: string[] = []
  if (sent) status.push(`已发送${sent}个附件。`)
  if (missing) status.push(`${missing}个文件未能核实为本轮产物，请在从简查看。`)
  if (files.length > 5) status.push('单次最多回传5件，其余请在从简查看。')
  if (!(await current())) return
  if (fallback.length) {
    const link =
      !message.group &&
      peer &&
      (await services?.link?.({ uid, peer, files: fallback }).catch(() => undefined))
    status.push(
      `${fallback.length}个附件未确认送达。${
        link
          ? `${link.includes('?delivery=') ? '登录从简取回（15分钟内有效）：' : '登录从简查看：'}\n${link}`
          : message.group
            ? '请联系发起人在从简查看。'
            : '请在从简原会话查看。'
      }`,
    )
    if (retry.length && Date.now() < delivery.until)
      status.push(
        `若未收到，可在${Math.ceil((delivery.until - Date.now()) / 60000)}分钟内回复“重发附件”。`,
      )
  }
  return {
    notice: status.join('\n'),
    retry: retry.length ? { ...delivery, files: retry, fingerprints } : undefined,
  }
}
