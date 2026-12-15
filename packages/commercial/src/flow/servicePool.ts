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
interface Member { slot: Slot; status: Status; checkedAt: number; music?: boolean }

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
  const onSite = () => page.url().startsWith('https://www.flowmusic.app/')
  if (!onSite()) return false
  const visible = async re => page.getByText(re).first().isVisible()
  const guest = () => visible(/^(?:Log in|Sign in|Sign up|Continue with Google|登录|注册|登入|使用 Google 账号继续)$/i)
  if (await guest()) return false
  const classic = await visible(/^(?:New session|新建会话|新对话|新建对话)$/i) &&
    await visible(/^(?:Songs|歌曲|我的歌曲)$/i)
  // Producer replaces New session. Public song listings and chat alone do not prove login.
  if (!classic) {
    const member = page.locator('button[aria-label="Settings menu"]').getByText(/^MEMBER$/i)
    if (!await member.isVisible() ||
        !await page.getByRole('textbox',{name:'Chat message',exact:true}).isVisible() ||
        !await page.getByRole('button',{name:'Producer settings',exact:true}).isVisible()) return false
  }
  return !await guest() && onSite()
}`

// Observing a signed-in Producer is not permission to send user prompts to a shared chat.
export const MUSIC_SESSION_CHECK = `async page => {
  if (!await (${MUSIC_LOGIN_CHECK})(page)) return false
  const direct = await page.getByRole('button',{name:'Open compose panel',exact:true}).isVisible()
  return page.url().startsWith('https://www.flowmusic.app/') && { musicLogin: true, direct }
}`

export async function verifyMusicLogin(slot: Slot): Promise<false | null | { musicLogin: true; direct: boolean }> {
  if (!validSlot(slot)) return false
  const result = await probeBrowser('flow-music-' + slot, MUSIC_SESSION_CHECK)
  if (result === false) return false
  if (!result || typeof result !== 'object' || !('musicLogin' in result) || result.musicLogin !== true ||
      !('direct' in result) || typeof result.direct !== 'boolean') return null
  return { musicLogin: true, direct: result.direct }
}

async function verifyLogin(slot: Slot): Promise<boolean> {
  return (await probeBrowser('flow-pool-' + slot, CHECK)) === true
}

async function probeBrowser(name: string, check: string): Promise<unknown> {
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/docker', [
      'exec', '--user', '1000', '-e', 'OPENCLAUDE_AGENT_ID=' + name, '-e', 'OC_AGENT_ID=' + name,
      '-e', 'OPENCLAUDE_LIVE_BROWSER_INTERNAL=0', 'oc-v5-u3', '/usr/local/bin/oc-browser',
      'run-code', check, '--raw',
    ], { timeout: 15000, maxBuffer: 4096 })
    return JSON.parse(stdout.trim())
  } catch {
    // A human takeover or browser transport error is not evidence of a logout.
    return null
  }
}

export class FlowServicePool {
  private readonly path: string
  private members = new Map<Slot, Member>()
  private cursor = 0
  private musicCursor = 0
  private checking = new Set<Slot>()
  private playing = new Set<Slot>()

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
      this.members.set(row.slot, { slot: row.slot, status: row.status, checkedAt: row.checkedAt, music: row.music === true && row.status === 'active' })
    }
  }

  // Sticky once provisioned. Pausing the last member must NEVER spill into a private browser.
  get managed() { return this.members.size > 0 }
  get online() { return SLOTS.some(n => this.members.get(n)?.status === 'active') }

  get musicOnline() {
    return [...this.members.values()].some(m => m.status === 'active' && m.music)
  }

  async withMusic<T>(run: (slot: Slot) => Promise<T>) {
    const slot = SLOTS.map((_, i) => SLOTS[(this.musicCursor+i)%SLOTS.length]!).find(id => {
      const member=this.members.get(id)
      return member?.status==='active' && member.music && !this.playing.has(id)
    })
    if (!slot) throw new FlowError(409, 'FLOW_BUSY', '没有空闲的音乐服务账号')
    this.musicCursor = slot % SLOTS.length
    this.playing.add(slot)
    const before = this.members.get(slot)!
    try {
      return await run(slot)
    } catch (error) {
      // Never retry an uncertain submit or quarantine the video channel.
      if (this.members.get(slot) === before) {
        const paused = { ...before, music: false }
        this.members.set(slot, paused)
        this.save(paused)
      }
      throw error
    } finally {
      this.playing.delete(slot)
    }
  }

  async configureMusic(slot: Slot, enable: boolean, verify: (slot: Slot) => Promise<boolean>) {
    const current = this.members.get(slot)
    if (!current || current.status !== 'active') throw new FlowError(409, 'FLOW_LOGIN_REQUIRED', '请先启用图像与视频')
    if (this.playing.has(slot)) throw new FlowError(409, 'FLOW_BUSY', '服务账号使用中')
    this.playing.add(slot)
    try {
      const music = enable && await verify(slot)
      if (this.members.get(slot) !== current) throw new FlowError(409, 'FLOW_BUSY', '账号状态已变化')
      this.save({ ...current, music })
      if (enable && !music) throw new FlowError(409, 'FLOW_MUSIC_LOGIN', '未能确认会员权益或作曲入口。若已登录，请先交还音乐专窗并确认 Producer 可新建侧聊和编辑风格，再点「启用订阅配乐」。图像和视频不受影响。')
    } finally {
      this.playing.delete(slot)
    }
  }

  list(busy: Set<number>) {
    return SLOTS.map(slot => ({ slot, status: this.members.get(slot)?.status ?? 'empty',
      checkedAt: this.members.get(slot)?.checkedAt ?? null, music: this.members.get(slot)?.music === true && this.members.get(slot)?.status === 'active',
      busy: busy.has(slot) || this.checking.has(slot), musicBusy: this.playing.has(slot) }))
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
      if (current) this.save({ ...current, status: 'paused', music: false })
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
    const row: Member = { ...member, status, music: false }
    this.members.set(slot, row) // stop dispatch even on disk failure
    this.save(row)
  }
}
