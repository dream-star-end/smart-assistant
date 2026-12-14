// Personal service accounts only. This registry stores slot state, never browser state.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { FlowError } from './protocol.js'

export const POOL_VERSION = '1.2-flow-pool'
export const SLOTS = [1, 2, 3, 4] as const
export type Slot = (typeof SLOTS)[number]
type Status = 'active' | 'paused' | 'login' | 'review'
interface Member { slot: Slot; status: Status; checkedAt: number }

export const validSlot = (id: unknown): id is Slot => SLOTS.some(n => n === id)

// No navigation, credentials, project names or generated content in the result.
// Require a signed-in editor or the real new-project control, not just an open tab.
const CHECK = String.raw`async page => {
  const url = page.url()
  if (!/^https:\/\/flow\.google\.com\/(?:projects\/?|project\/[A-Za-z0-9_-]{8,128}\/?)?(?:[?#].*)?$/.test(url)) return false
  if (await page.getByRole('dialog').count()) return false
  if (/\/project\//.test(url))
    return await page.locator('flow-prompt-box [contenteditable=true][role=textbox]').isVisible()
  return await page.getByRole('button', {name:/^(?:\+\s*)?(?:新建项目|创建项目|New project|Create project)$/i}).isVisible()
}`

// Human takeover locks an entire browser profile, not a tab. Never borrow a
// picture/video profile, including during a failed login or re-authorization.
export const MUSIC_LOGIN_CHECK = String.raw`async page => {
  if (!page.url().startsWith('https://www.flowmusic.app/')) return false
  const visible = async re => page.getByText(re).first().isVisible()
  if (await visible(/^(?:Log in|Sign in|Sign up|Continue with Google|登录|注册|登入|使用 Google 账号继续)$/i)) return false
  return (await visible(/^(?:New session|新建会话|新对话|新建对话)$/i)) &&
    (await visible(/^(?:Songs|歌曲|我的歌曲)$/i)) &&
    page.url().startsWith('https://www.flowmusic.app/')
}`

export async function verifyMusicLogin(slot: Slot): Promise<boolean> {
  if (!validSlot(slot)) return false
  return probeBrowser('flow-music-' + slot, MUSIC_LOGIN_CHECK)
}

async function verifyLogin(slot: Slot): Promise<boolean> {
  return probeBrowser('flow-pool-' + slot, CHECK)
}

async function probeBrowser(name: string, check: string): Promise<boolean> {
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/docker', [
      'exec', '--user', '1000', '-e', 'OPENCLAUDE_AGENT_ID=' + name, '-e', 'OC_AGENT_ID=' + name,
      '-e', 'OPENCLAUDE_LIVE_BROWSER_INTERNAL=0', 'oc-v5-u3', '/usr/local/bin/oc-browser',
      'run-code', check, '--raw',
    ], { timeout: 15000, maxBuffer: 4096 })
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

export class FlowServicePool {
  private readonly path: string
  private members = new Map<Slot, Member>()
  private cursor = 0
  private checking = new Set<Slot>()

  constructor(root: string, private readonly verify = verifyLogin) {
    this.path = join(root, 'service-pool.json')
    let rows: Member[]
    try {
      rows = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new Error('Invalid Flow pool state')
    }
    if (!Array.isArray(rows) || !rows.length) throw new Error('Invalid Flow pool state')
    for (const row of rows) {
      if (!validSlot(row?.slot) || this.members.has(row.slot) || !Number.isFinite(row.checkedAt) ||
          !['active', 'paused', 'login', 'review'].includes(row.status)) throw new Error('Invalid Flow pool member')
      this.members.set(row.slot, { slot: row.slot, status: row.status, checkedAt: row.checkedAt })
    }
  }

  // Sticky once provisioned. Pausing the last member must NEVER spill into a private browser.
  get managed() { return this.members.size > 0 }
  get online() { return SLOTS.some(n => this.members.get(n)?.status === 'active') }

  list(busy: Set<number>) {
    return SLOTS.map(slot => ({ slot, status: this.members.get(slot)?.status ?? 'empty',
      checkedAt: this.members.get(slot)?.checkedAt ?? null, busy: busy.has(slot) || this.checking.has(slot) }))
  }

  private save(member: Member) {
    const next = new Map(this.members)
    next.set(member.slot, member)
    const tmp = this.path + '.' + randomUUID()
    writeFileSync(tmp, JSON.stringify([...next.values()]), { flag: 'wx', mode: 0o600 })
    renameSync(tmp, this.path)
    this.members = next
  }

  async configure(slot: Slot, active: boolean) {
    if (!validSlot(slot)) throw new FlowError(400, 'INVALID_SLOT', 'Invalid slot')
    if (this.checking.has(slot)) throw new FlowError(409, 'FLOW_BUSY', '正在验证该账号')
    const current = this.members.get(slot)
    if (!active) {
      if (current) this.save({ ...current, status: 'paused' })
      return
    }
    if (current?.status === 'active') return
    this.checking.add(slot)
    try {
      if (!await this.verify(slot)) throw new FlowError(409, 'FLOW_LOGIN_REQUIRED', '请打开 Flow 项目并交还控制后重试')
      this.save({ slot, status: 'active', checkedAt: Date.now() })
    } finally {
      this.checking.delete(slot)
    }
  }

  pick(busy: Set<number>): Slot | undefined {
    for (let i = 0; i < SLOTS.length; i++) {
      const slot = SLOTS[(this.cursor + i) % SLOTS.length]!
      if (this.members.get(slot)?.status === 'active' && !busy.has(slot) && !this.checking.has(slot)) {
        this.cursor = slot % SLOTS.length
        return slot
      }
    }
    return undefined
  }

  quarantine(slot: Slot, code: string) {
    const member = this.members.get(slot)
    if (member?.status !== 'active') return
    const status = code === 'FLOW_STUDIO_BROWSER_LOGIN' ? 'login' : 'review'
    const row: Member = { ...member, status }
    this.members.set(slot, row) // stop dispatch even on disk failure
    this.save(row)
  }
}
