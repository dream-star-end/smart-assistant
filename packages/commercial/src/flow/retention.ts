// Master-private, receipt-driven retention. Never discover targets from history.
// A committed claim is not recoverable automatically: interruption might be post-click.
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { cleanRemote } from './retentionBrowser.js'
import { validSlot, type Slot } from './servicePool.js'

const sha = z.string().regex(/^[a-f0-9]{64}$/)
const project = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/)
const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const song = z
  .object({
    kind: z.literal('music'),
    session: z.string().uuid(),
    key: z.string().regex(new RegExp(`^${uuid}:user-msg-${uuid}$`)),
    request: z.string().regex(/^CJ[0-9a-f]{32}$/),
    song: z.string().regex(new RegExp(`^song-${uuid}$`)),
  })
  .strict()
  .refine((v) => v.key.startsWith(`${v.session}:`))
const target = z.union([
  song,
  z
    .object({
      kind: z.literal('project'),
      project,
      seal: sha,
      count: z.number().int().min(0).max(8),
    })
    .strict(),
])
export type Target = z.infer<typeof target>
export type SongReceipt = z.infer<typeof song>
export function parseSongReceipt(data: unknown, request: string) {
  if (!data || typeof data !== 'object') return
  const parsed = song.safeParse({ ...data, request, kind: 'music' })
  return parsed.success ? parsed.data : undefined
}
const delivery = z.object({ path: z.string().startsWith('/'), sha }).strict()
const receipt = z
  .object({
    slot: z.custom<Slot>(validSlot),
    epoch: z.number().int().positive(),
    created: z.number().int().positive(),
    target,
    file: delivery.nullable(),
  })
  .strict()
  .refine((v) => (v.target.kind === 'project' && v.target.count === 0) === (v.file === null))
type Receipt = z.infer<typeof receipt>
const DAY = 86400000
const due = (r: Receipt) => r.created + (r.file ? DAY : 3 * DAY)
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const base = (r: Receipt) => [due(r), r.slot, hash(JSON.stringify(r))].join('-')
type Stats = { pending: number; cleaned: number; review: number }
type Gate = (r: Receipt) => 'skip' | 'hold' | 'ready'
type Acquire = (r: Receipt) => undefined | (() => void)

async function intact(file: Receipt['file']) {
  if (!file) return true
  const fd = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || stat.size < 1) return false
    const h = createHash('sha256')
    for await (const chunk of fd.createReadStream({ autoClose: false })) h.update(chunk)
    return h.digest('hex') === file.sha
  } finally {
    await fd.close()
  }
}

export class FlowRetention {
  private readonly dir: string
  private counts = new Map<Slot, Stats>()
  private running = false
  private next = 0
  private defer = new Map<string, number>()

  constructor(
    root: string,
    private readonly clean = cleanRemote,
  ) {
    this.dir = join(root, 'pool-retention-v1')
  }
  stats(slot: Slot) {
    return this.counts.get(slot) ?? { pending: 0, cleaned: 0, review: 0 }
  }

  async register(input: Omit<Receipt, 'created'>) {
    const r = receipt.parse({ ...input, created: Date.now() })
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const tmp = join(this.dir, `.${randomUUID()}`)
    await writeFile(tmp, JSON.stringify(r), { mode: 0o600, flag: 'wx' })
    await rename(tmp, join(this.dir, `${base(r)}.pending`))
    this.next = 0
  }

  async tick(gate: Gate, acquire: Acquire, now = Date.now()) {
    if (this.running || now < this.next) return
    this.running = true
    this.next = now + 30000
    try {
      const names = await readdir(this.dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return []
        throw err
      })
      const counts = new Map<Slot, Stats>()
      const work: string[] = []
      for (const name of names) {
        const m = /^(\d{13})-([1-4])-[a-f0-9]{64}\.(pending|claimed|done|review)$/.exec(name)
        if (!m) continue
        // Bound local audit markers too. Never age out an in-flight claim or pending intent.
        if ((m[3] === 'done' || m[3] === 'review') && now - Number(m[1]) > 30 * DAY) {
          await unlink(join(this.dir, name)).catch(() => {})
          continue
        }
        const slot = Number(m[2]) as Slot
        const stats = counts.get(slot) ?? { pending: 0, cleaned: 0, review: 0 }
        counts.set(slot, stats)
        if (m[3] === 'done') stats.cleaned++
        else if (m[3] !== 'pending') stats.review++
        else {
          stats.pending++
          if (Number(m[1]) <= now && (this.defer.get(name) ?? 0) <= now) work.push(name)
        }
      }
      this.counts = counts
      for (const name of work.sort()) {
        const src = join(this.dir, name)
        const claimed = src.replace(/pending$/, 'claimed')
        const finish = async (state: 'review' | 'done') => {
          if (state === 'done') await writeFile(claimed, '', { mode: 0o600 })
          await rename(claimed, src.replace(/pending$/, state))
          this.defer.delete(name)
        }
        const raw = await readFile(src, 'utf8').catch(() => null)
        if (raw === null) continue
        let parsed: ReturnType<typeof receipt.safeParse> | null
        try {
          parsed = receipt.safeParse(JSON.parse(raw))
        } catch {
          parsed = null
        }
        const r = parsed?.success ? parsed.data : null
        const state = r && `${base(r)}.pending` === name && due(r) <= now ? gate(r) : 'hold'
        if (state === 'skip') continue
        // Only one master, including a blue/green overlap, can claim this file.
        try {
          await rename(src, claimed)
        } catch {
          continue
        }
        if (!r || state === 'hold' || !(await intact(r.file).catch(() => false))) {
          await finish('review')
          continue
        }
        const release = gate(r) === 'ready' ? acquire(r) : undefined
        if (!release) {
          await rename(claimed, src)
          return
        }
        try {
          const result = await this.clean(r.slot, r.target).catch(() => 'review' as const)
          if (result === 'busy') {
            this.defer.set(name, now + 3600000)
            await rename(claimed, src)
          } else await finish(result)
        } finally {
          release()
        }
        return
      }
    } finally {
      this.running = false
    }
  }
}
