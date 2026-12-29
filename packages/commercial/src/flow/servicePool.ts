// Personal service accounts only. This registry stores slot state, never browser state.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { FlowError } from './protocol.js'
import {
  DEFAULT_FLOW_POOL_CONTAINER,
  assertFlowPoolContainerName,
} from './poolContainer.js'

export const POOL_VERSION = '1.2-flow-pool'
export const SLOTS = [1, 2, 3, 4] as const
export type Slot = (typeof SLOTS)[number]
type Status = 'active' | 'paused' | 'login' | 'review'
interface Member { slot: Slot; status: Status; checkedAt: number; music?: boolean; recoverOnceUntil?: number }

export const validSlot = (id: unknown): id is Slot => SLOTS.some(n => n === id)

// Inspect only controls: no navigation, credentials, project names or generated content in the result.
// Require a signed-in editor or the real new-project control, not just an open tab.
export const FLOW_WORKSPACE_CHECK = String.raw`async page => {
  const url = page.url()
  const chat = /^https:\/\/flow\.google\.com\/project\/([A-Za-z0-9_-]{8,128})\/chat\/new\/?(?:[?#].*)?$/.exec(url)
  if (!chat && !/^https:\/\/flow\.google\.com\/(?:projects\/?|project\/[A-Za-z0-9_-]{8,128}\/?)?(?:[?#].*)?$/.test(url))
    return false
  if (await page.getByRole('dialog').count()) return false
  if (chat || /^https:\/\/flow\.google\.com\/project\//.test(url)) {
    if (chat) {
      const link = page.locator('flow-agent-centric-nav-rail a[href="/project/'+chat[1]+'"]')
        .filter({ hasText: /(?:所有媒体|All media)\s*$/i })
      if (!await page.locator('flow-chat-empty-state').isVisible() ||
          await page.locator('flow-grid-tile-container').count() ||
          await link.count()!==1 || !await link.isVisible()) return false
    }
    const box = chat ? 'flow-creative-agent-prompt-box' : 'flow-prompt-box'
    const editor = page.locator(box+' [contenteditable=true][role=textbox]')
    return await editor.isVisible() && !(await editor.innerText({ timeout: 4000 })).trim() &&
      !await page.locator(box+' :is(img,video):not(flow-agent-session-picker *, flow-agent-session-thumbnail *)').count() && page.url() === url && !await page.getByRole('dialog').count()
  }
  const create = page.getByRole('button', {name:/^(?:\+\s*)?(?:新建项目|创建项目|New project|Create project)$/i})
  await create.waitFor({state:'visible', timeout:9000})
  return page.url() === url && !await page.getByRole('dialog').count() && await create.isVisible()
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

export type FlowPoolVerifyFn = (slot: Slot, wakeIfIdle?: boolean) => Promise<boolean>

export interface FlowServicePoolOptions {
  container?: string
  verify?: FlowPoolVerifyFn
}

export async function verifyMusicLogin(
  slot: Slot,
  container = DEFAULT_FLOW_POOL_CONTAINER,
): Promise<false | null | { musicLogin: true; direct: boolean }> {
  if (!validSlot(slot)) return false
  const safeContainer = assertFlowPoolContainerName(container)
  const result = await probeBrowser('flow-music-' + slot, MUSIC_SESSION_CHECK, false, safeContainer)
  if (result === false) return false
  if (!result || typeof result !== 'object' || !('musicLogin' in result) || result.musicLogin !== true ||
      !('direct' in result) || typeof result.direct !== 'boolean') return null
  return { musicLogin: true, direct: result.direct }
}

async function verifyLogin(
  slot: Slot,
  wakeIfIdle = false,
  container = DEFAULT_FLOW_POOL_CONTAINER,
): Promise<boolean> {
  return (
    validSlot(slot) &&
    (await probeBrowser('flow-pool-' + slot, FLOW_WORKSPACE_CHECK, wakeIfIdle, container)) === true
  )
}

async function probeBrowser(
  name: string,
  check: string,
  wakeIfIdle = false,
  container = DEFAULT_FLOW_POOL_CONTAINER,
): Promise<unknown> {
  try {
    const safeContainer = assertFlowPoolContainerName(container)
    const args = ['exec', '--user', '1000', '-e', 'OPENCLAUDE_AGENT_ID=' + name, '-e', 'OC_AGENT_ID=' + name,
      '-e', 'OPENCLAUDE_LIVE_BROWSER_INTERNAL=0']
    const cli = [safeContainer, '/usr/local/bin/oc-browser']
    if (wakeIfIdle) {
      // Same atomic idle-only open as studio_runner.restore: no navigation of a live editor,
      // project creation, sign-in, forced takeover, fallback profile or generation.
      await promisify(execFile)('/usr/bin/docker', [
        ...args, '-e', 'OPENCLAUDE_BROWSER_OPEN_IF_IDLE=1', ...cli, 'open', 'https://flow.google.com/', '--raw',
      ], { timeout: 45000, maxBuffer: 65536 })
    }
    const { stdout } = await promisify(execFile)('/usr/bin/docker', [
      ...args, ...cli, 'run-code', check, '--raw',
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
  // A cleanup uses a disposable tab and reserves both channels just for this slot.
  private cleaning = new Set<Slot>()
  private upscaling = new Set<Slot>()
  retentionEpoch(slot:Slot) { return this.members.get(slot)?.checkedAt }
  claimCleanup(slot:Slot, epoch:number) {
    const row=this.members.get(slot)
    if(!row || row.status!=='active' || row.checkedAt!==epoch || this.checking.has(slot) ||
       this.playing.has(slot) || this.cleaning.has(slot) || this.upscaling.has(slot))return
    try { if(readFileSync(this.path,'utf8')!==this.snapshot)return } catch { return }
    this.cleaning.add(slot)
    this.playing.add(slot)
    return ()=>{this.cleaning.delete(slot);this.playing.delete(slot)}
  }
  claimUpscale(slot: Slot, epoch: number, occupied: Set<number>): (() => void) | undefined {
    const row = this.members.get(slot)
    if (!row || row.status !== 'active' || row.checkedAt !== epoch || this.checking.has(slot) ||
        this.cleaning.has(slot) || this.upscaling.has(slot) || occupied.has(slot)) return
    try { if (readFileSync(this.path, 'utf8') !== this.snapshot) return } catch { return }
    this.upscaling.add(slot)
    let released = false
    return () => {
      if (released) return
      released = true
      this.upscaling.delete(slot)
    }
  }
  private checking = new Set<Slot>()
  private playing = new Set<Slot>()
  // Per-process CAS tokens: a restart, pause, quarantine, or replacement invalidates old cards.
  private revisions = new WeakMap<Member, string>()
  private snapshot?: string

  readonly container: string
  private readonly verify: FlowPoolVerifyFn

  constructor(root: string, verifyOrContainer?: FlowPoolVerifyFn | string | FlowServicePoolOptions) {
    if (typeof verifyOrContainer === 'function') {
      this.container = DEFAULT_FLOW_POOL_CONTAINER
      this.verify = verifyOrContainer
    } else if (typeof verifyOrContainer === 'string') {
      this.container = assertFlowPoolContainerName(verifyOrContainer)
      this.verify = (slot, wakeIfIdle = false) => verifyLogin(slot, wakeIfIdle, this.container)
    } else {
      this.container = assertFlowPoolContainerName(
        verifyOrContainer?.container ?? DEFAULT_FLOW_POOL_CONTAINER,
      )
      this.verify =
        verifyOrContainer?.verify ??
        ((slot, wakeIfIdle = false) => verifyLogin(slot, wakeIfIdle, this.container))
    }
    this.path = join(root, 'service-pool.json')
    let rows: Member[]
    try {
      this.snapshot = readFileSync(this.path, 'utf8')
      rows = JSON.parse(this.snapshot)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new Error('Invalid Flow pool state')
    }
    if (!Array.isArray(rows) || !rows.length) throw new Error('Invalid Flow pool state')
    for (const row of rows) {
      if (!validSlot(row?.slot) || this.members.has(row.slot) || !Number.isFinite(row.checkedAt) ||
          !['active', 'paused', 'login', 'review'].includes(row.status)) throw new Error('Invalid Flow pool member')
      const recoverOnceUntil =
        row.status === 'active' &&
        typeof row.recoverOnceUntil === 'number' &&
        Number.isFinite(row.recoverOnceUntil) &&
        row.recoverOnceUntil > 0
          ? row.recoverOnceUntil
          : undefined
      this.members.set(row.slot, {
        slot: row.slot,
        status: row.status,
        checkedAt: row.checkedAt,
        music: row.music === true && row.status !== 'paused' && row.status !== 'login',
        ...(recoverOnceUntil !== undefined ? { recoverOnceUntil } : {}),
      })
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
      busy: busy.has(slot) || this.checking.has(slot) || this.cleaning.has(slot) || this.upscaling.has(slot), musicBusy: this.playing.has(slot) }))
  }

  private save(member: Member) {
    // All publishers (including worker quarantine) respect a stop committed by another master.
    // Never replace a newer registry with a stale copy while slots drain across a cutover.
    let disk: string | undefined
    try { disk = readFileSync(this.path, 'utf8') }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
    if (this.snapshot !== disk) throw new FlowError(409, 'FLOW_BUSY', '服务池已变化，请刷新后再试')
    const next = new Map(this.members)
    next.set(member.slot, member)
    const tmp = this.path + '.' + randomUUID()
    const encoded = JSON.stringify([...next.values()])
    writeFileSync(tmp, encoded, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, this.path)
    this.snapshot = encoded
    this.members = next
  }

  /** The master never gives the agent a browser handle, raw profile or arbitrary PATCH. */
  ownerState(slot: Slot) {
    const member = this.members.get(slot)
    if (!member) return null
    let version = this.revisions.get(member)
    if (!version) {
      version = randomUUID()
      this.revisions.set(member, version)
    }
    return {
      version,
      status: member.status,
      music: member.music === true,
      ...(member.recoverOnceUntil !== undefined ? { recoverOnceUntil: member.recoverOnceUntil } : {}),
    }
  }

  async enableVerified(
    slot: Slot, version: string, music: boolean,
    probeMusic: (slot: Slot) => Promise<boolean>, reauthorize: () => Promise<void>,
    recoverOnceUntil?: number,
  ) {
    const state = this.ownerState(slot)
    if (!state || state.version !== version || !['review', 'active'].includes(state.status) ||
        this.checking.has(slot) || this.playing.has(slot) || this.cleaning.has(slot) || this.upscaling.has(slot)) throw new FlowError(409, 'FLOW_BUSY', '账号状态已变化')
    this.checking.add(slot)
    this.playing.add(slot)
    try {
      if (!await this.verify(slot, true)) throw new FlowError(409, 'FLOW_LOGIN_REQUIRED', '未确认 Flow 登录或工作区仍被占用')
      const enableMusic = music || state.music
      if (enableMusic && !await probeMusic(slot)) throw new FlowError(409, 'FLOW_MUSIC_LOGIN', '未确认音乐会员或作曲入口')
      await reauthorize()
      // A second master or a manual stop during a slow browser probe must win.
      if (this.ownerState(slot)?.version !== version) {
        throw new FlowError(409, 'FLOW_BUSY', '请重新核对服务账号状态')
      }
      this.save({
        slot,
        status: 'active',
        checkedAt: Date.now(),
        music: enableMusic,
        ...(recoverOnceUntil !== undefined ? { recoverOnceUntil } : {}),
      })
      return this.ownerState(slot)!
    } finally {
      this.checking.delete(slot)
      this.playing.delete(slot)
    }
  }

  async configure(slot: Slot, active: boolean) {
    if (!validSlot(slot)) throw new FlowError(400, 'INVALID_SLOT', 'Invalid slot')
    if (this.cleaning.has(slot)) throw new FlowError(409, 'FLOW_BUSY', '服务账号正在整理，请稍后重试')
    if (this.upscaling.has(slot)) throw new FlowError(409, 'FLOW_BUSY', '服务账号正在超分，请稍后重试')
    const current = this.members.get(slot)
    if (!active) {
      if (!current && this.checking.has(slot)) throw new FlowError(409, 'FLOW_BUSY', '正在登记该账号')
      if (current) this.save({ slot: current.slot, status: 'paused', checkedAt: current.checkedAt, music: false })
      return
    }
    if (this.checking.has(slot)) throw new FlowError(409, 'FLOW_BUSY', '正在验证该账号')
    if (current?.status === 'active') return
    this.checking.add(slot)
    try {
      if (!await this.verify(slot)) throw new FlowError(409, 'FLOW_LOGIN_REQUIRED', '请打开 Flow 项目并交还控制后重试')
      if (this.members.get(slot) !== current) throw new FlowError(409, 'FLOW_BUSY', '账号状态已变化')
      this.save({ slot, status: 'active', checkedAt: Date.now() })
    } finally {
      this.checking.delete(slot)
    }
  }

  pick(busy: Set<number>): Slot | undefined {
    for (let i = 0; i < SLOTS.length; i++) {
      const slot = SLOTS[(this.cursor + i) % SLOTS.length]!
      if (this.members.get(slot)?.status === 'active' && !busy.has(slot) && !this.checking.has(slot) && !this.cleaning.has(slot) && !this.upscaling.has(slot)) {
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
    // Keep music preference across non-login review so recovery restores it;
    // list()/musicOnline still report music off while status !== 'active'.
    const row: Member = {
      slot: member.slot,
      status,
      checkedAt: member.checkedAt,
      music: status === 'login' ? false : member.music === true,
    }
    this.members.set(slot, row) // stop dispatch even on disk failure
    this.save(row)
  }
}
