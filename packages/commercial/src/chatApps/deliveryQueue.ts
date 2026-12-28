import type { DeliveryFile } from './mediaStore.js'

type Item = {
  file: DeliveryFile
  state: 'sent' | 'held' | 'failed' | 'web' | 'missing'
  lastAttempt: number
}

export interface RetryDelivery {
  peer: string
  /** Native batch, or an explicit selection. The manifest keeps original ordinals. */
  files: DeliveryFile[]
  since: number
  until: number
  fingerprints?: Map<string, string>
  notAfter?: number
  manifest?: Item[]
  pendingCount?: number
}
type Memory = { retry?: RetryDelivery; archive?: RetryDelivery }

function waiting(items: Item[]) {
  return items
    .filter((i) => i.state === 'held' || i.state === 'failed')
    .sort((a, b) => a.lastAttempt - b.lastAttempt)
    .map((i) => i.file)
}

const ordinals = '一二三四五六七八九十'.split('')
const numbers = [...ordinals, ...ordinals.slice(0, 9).map((n) => `十${n}`), '二十']
export function deliveryCommand(cmd: string) {
  const target =
    /^重发\s*第\s*([0-9０-９]+|[一二三四五六七八九十]{1,2})\s*(?:份|件|个)(?:附件|文件)?$/u.exec(
      cmd,
    )
  const next = /^下一(?:份|件)(?:附件|文件)?$/u.test(cmd)
  if (!target && !next && cmd !== '重发附件' && cmd !== '取回上次文件') return
  return ({ retry, archive }: Memory): RetryDelivery | string => {
    const none = '没有待重发的附件，或重发时间已过。请在从简原会话查看文件。'
    const delivery = cmd === '重发附件' ? retry : archive
    if (!delivery || delivery.until <= Date.now())
      return !delivery && archive?.pendingCount && archive.until > Date.now()
        ? '没有待重发的附件。仅限网页领取的文件可回复“取回上次文件”。'
        : none
    const items = delivery.manifest
    if (target) {
      const number = target[1]!.normalize('NFKC')
      const index = /^\d+$/.test(number) ? Number(number) - 1 : numbers.indexOf(number)
      const selected = items?.[index]
      if (selected?.state === 'missing') return '该原件已变化或无法核实，请回从简原会话查看。'
      const file = items ? selected?.file : delivery.files[index]
      if (!file) return '没有这个编号的附件，请按原顺序回复“重发第 2 份”等。'
      return { ...delivery, files: [file] }
    }
    if (next) {
      const held = items?.find((i) => i.state === 'held')
      if (held) return { ...delivery, files: [held.file] }
      if (items?.some((i) => i.state === 'failed'))
        return '没有尚未尝试的附件。之前有附件未确认送达，如未收到请回复“重发附件”。'
      if (!items?.some((i) => i.state === 'web'))
        return '没有下一份附件了。需要原件可回复“重发第 2 份”等。'
    }
    if (!items || cmd === '重发附件') return delivery
    const pending = waiting(items)
    const web = items.filter((i) => i.state === 'web').map((i) => i.file)
    // Do not send already delivered A again when B only supports a Web link.
    return {
      ...delivery,
      files: pending.length || web.length ? [...pending, ...web] : delivery.files,
    }
  }
}

export function deliveryQueue(delivery: RetryDelivery, count: number) {
  const manifest: Item[] =
    delivery.manifest?.map((i) => ({ ...i })) ??
    delivery.files.slice(0, count).map((file): Item => ({ file, state: 'missing', lastAttempt: 0 }))
  const fingerprints = new Map(delivery.fingerprints)
  let sequence = Math.max(0, ...manifest.map((i) => i.lastAttempt))
  function record(item: Item, file: DeliveryFile, state: Item['state'], digest?: string) {
    item.file = file
    // Hitting a per-turn limit on a retry isn't evidence that a prior send
    // failed. Only a fresh attempt can move it to the back of the queue.
    if (state === 'held' && item.state === 'sent') item.lastAttempt = 0
    if (state !== 'held' || !item.lastAttempt) item.state = state
    if (state === 'failed' || state === 'sent') item.lastAttempt = ++sequence
    if (digest) fingerprints.set(file.path, digest)
    if (state === 'missing') fingerprints.delete(file.path)
  }
  function result(): Memory {
    const valid = manifest.filter((i) => i.state !== 'missing')
    if (!valid.length) return {}
    const pendingCount = valid.filter((i) => i.state !== 'sent').length
    const files = valid.filter((i) => i.state !== 'web').map((i) => i.file)
    const archive = { ...delivery, manifest, files, pendingCount, fingerprints }
    const pending = waiting(valid)
    return { archive, retry: pending.length ? { ...archive, files: pending } : undefined }
  }
  return { manifest, record, result }
}

// Stable original numbers, even when retry order differs from the answer.
// Keep it short and never print filenames or private links in a group.
export function deliveryStatus(archive: RetryDelivery | undefined, group: boolean) {
  const items = archive?.manifest
  if (!items || items.length < 2 || !archive?.pendingCount) return
  const groups = [
    ['failed', '未确认'], ['held','待发'], ['web', group ? '从简查看' : '网页领取'],
  ] as const
  const summary = []
  for (const [state, label] of groups) {
    const indices = items.flatMap((item,i) => item.state === state ? [i+1] : [])
    if (indices.length) summary.push(`${label}：${indices.join('、')}`)
  }
  const sample = items.findIndex((item) => item.state === 'held' || item.state === 'failed')
  return `按原顺序，${summary.join('；')}。${sample >= 0 ? `可回复“重发第 ${sample+1} 份”。` : ''}`
}
