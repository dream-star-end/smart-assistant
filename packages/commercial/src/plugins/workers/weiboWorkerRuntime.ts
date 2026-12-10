import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import type {
  BrokerProxyHandle,
  WorkerBrowser,
  WorkerBrowserContext,
  WorkerChromium,
  WorkerCookie,
  WorkerDomDocument,
  WorkerDomElement,
  WorkerDomLocation,
  WorkerDomStyle,
  WorkerDomWindow,
  WorkerFileChooser,
  WorkerInputFrame,
  WorkerLocator,
  WorkerMediaManifestItem,
  WorkerOriginState,
  WorkerPage,
  WorkerQueryRoot,
  WorkerStorageState,
  WorkerUploadFile,
} from './sharedIpc.js'
import {
  MAX_STATE_JSON,
  isWorkerTerminal,
  openBrokerProxy,
  readFrame,
  writeFrame,
  writeTerminalAndExit,
} from './sharedIpc.js'

declare const document: WorkerDomDocument
declare const window: WorkerDomWindow
declare const location: WorkerDomLocation
declare function getComputedStyle(element: WorkerDomElement): WorkerDomStyle

export interface WeiboStepEvent {
  step?: string | undefined
  ok?: boolean | undefined
  ms?: number | undefined
  hits?: number | undefined
  timeoutMs?: number | undefined
  textLen?: number | undefined
  textHash8?: string | undefined
  longText?: boolean | undefined
  hasImage?: boolean | undefined
  retried?: boolean | undefined
  attached?: boolean | undefined
  mediaCount?: number | undefined
  scopeInputs?: number | undefined
  pageInputs?: number | undefined
  scopeImageInputs?: number | undefined
  pageImageInputs?: number | undefined
  imageTitleHits?: number | undefined
  imageIconHits?: number | undefined
  imageTextHits?: number | undefined
  imageControlHits?: number | undefined
  selected?: number | undefined
  freshSelected?: number | undefined
  imgCount?: number | undefined
  addedSrcs?: number | undefined
  bgCount?: number | undefined
  canvasCount?: number | undefined
  frameCount?: number | undefined
  deleteHits?: number | undefined
  code?: string | undefined
  actionId?: string | undefined
  branch?: string | undefined
  reason?: string | undefined
  via?: string | undefined
  pids?: number | undefined
  status?: number | undefined
  attempted?: boolean | undefined
}

interface WeiboStepPayload extends WeiboStepEvent {
  src: string
  t: number
}

export interface WeiboPostImage {
  url: string
  alt?: string | undefined
}

export interface WeiboProjectedPost {
  id: string
  userId: string
  authorName?: string | undefined
  text: string
  createdAt?: string | undefined
  url: string
  owned: boolean
  liked: boolean
  favorited?: boolean | undefined
  detailAvailable?: boolean | undefined
  likeCount: number
  commentCount: number
  repostCount: number
  images: WeiboPostImage[]
  contentDigest: string
}

export interface WeiboMobileSearchPost {
  id: string
  userId?: string | undefined
  authorName?: string | undefined
  text: string
  createdAt?: string | undefined
  url: string
  owned?: boolean | undefined
  likeCount: number
  commentCount: number
  repostCount: number
  images: WeiboPostImage[]
  detailAvailable: boolean
  contentDigest: string
}

export interface WeiboProjectedUser {
  id: string
  name: string
  profileUrl: string
  bio?: string | undefined
  verified: boolean
  following: boolean
  followerCount: number
  followingCount: number
  postCount: number
}

export interface WeiboUserCard {
  id: string
  name: string
  profileUrl: string
  verified: boolean
  following: boolean
  followerCount?: number | undefined
}

export interface WeiboProjectedComment {
  id: string
  postId: string
  userId: string
  text: string
  authorName?: string | undefined
  createdAt: string
  parentCommentId?: string | undefined
  owned: boolean
  liked: boolean
  likeCount: number
  contentDigest: string
}

export interface WeiboCommentEntry {
  root: WorkerLocator
  comment: WeiboProjectedComment
}

export interface WeiboCommentCollection {
  entries: WeiboCommentEntry[]
  totalNodes: number
  projectedNodes: number
  collisions: number
  truncated: boolean
}

export interface WeiboProjectedNotification {
  id: string
  category: string
  actor: {
    id: string
    name: string
    profileUrl: string
  }
  text: string
  createdAt?: string | undefined
  unread?: boolean | undefined
  userId?: string | undefined
  postId?: string | undefined
  url: string
  contentDigest: string
}

export interface WeiboMessageThreadSummary {
  userId: string
  userName: string
  profileUrl: string
  lastMessage: string
  lastMessageAt?: string | undefined
  unreadCount: number
  url: string
  contentDigest: string
}

export interface WeiboProjectedMessage {
  id: string
  userId: string
  senderId: string | null
  senderName?: string | undefined
  text: string
  createdAt?: string | undefined
  mine: boolean
  contentDigest: string
}

export interface WeiboEditSnapshot {
  owned?: boolean | undefined
  expectedDigest?: string | undefined
}

export interface WeiboDeleteSnapshot extends WeiboEditSnapshot {
  targetKind?: string | undefined
  postExpectedDigest?: string | undefined
}

export interface WeiboActionParams {
  userId: string
  postId: string
  commentId: string
  keyword: string
  category: string
  text: string
  count?: number | undefined
  following?: boolean | undefined
  liked?: boolean | undefined
  favorited?: boolean | undefined
  mediaManifest?: WorkerMediaManifestItem[] | undefined
  editSnapshot?: WeiboEditSnapshot | undefined
  deleteSnapshot?: WeiboDeleteSnapshot | undefined
}

export interface WeiboActionInput {
  mode: string
  token: string
  deadlineMs: number
  cookieDomains: string[]
  stateOrigins: string[]
  allowedOrigins: string[]
  actionId: string
  params?: WeiboActionParams | undefined
  storageState: WorkerStorageState
}

export interface WeiboParsedApiJson {
  ok?: number | boolean | undefined
  code?: number | string | undefined
  pic_id?: string | undefined
  picid?: string | undefined
  pid?: string | undefined
  id?: string | number | undefined
  idstr?: string | undefined
  mblogid?: string | undefined
  mid?: string | number | undefined
  st?: string | undefined
  pic?:
    | {
        pid?: string | undefined
        pic_id?: string | undefined
      }
    | undefined
  data?:
    | {
        st?: string | undefined
        pic_id?: string | undefined
        picid?: string | undefined
        pid?: string | undefined
        id?: string | number | undefined
        idstr?: string | undefined
        mblogid?: string | undefined
        mid?: string | number | undefined
        pics?:
          | {
              pic_1?:
                | {
                    pid?: string | undefined
                    pic_id?: string | undefined
                  }
                | undefined
            }
          | undefined
      }
    | undefined
}

export interface WeiboCookieApiResult {
  published: boolean
  attempted: boolean
  via?: string | undefined
  reason?: string | undefined
  pids?: string[] | undefined
  id?: string | undefined
  status?: number | undefined
  st?: string | undefined
}

export interface WeiboChooserLike {
  setFiles(files: WorkerUploadFile[]): Promise<void>
  element?: (() => WorkerLocator) | undefined
}

export interface WeiboArmedChooser {
  chooser: WorkerFileChooser | null
  timedOut: boolean
  attached: boolean
  attachFailed: boolean
}

export interface WeiboBox {
  x: number
  y: number
  w: number
  h: number
}

type DesktopUnreadKey = 'mentions' | 'comments' | 'likes' | 'followers' | 'privateMessages'
type MobileUnreadKey = 'mentions' | 'comments' | 'likes' | 'privateMessages'

const require = createRequire(import.meta.url)
const playwrightMcpVersion: string = (
  require('/usr/local/lib/node_modules/@playwright/mcp/package.json') as { version: string }
).version
const { chromium } =
  require('/usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright') as {
    chromium: WorkerChromium
  }
const QR_REFRESH_MS = 8_000
const ACTION_ORIGINS = new Set<string>([
  'https://weibo.com',
  'https://m.weibo.cn',
  'https://s.weibo.com',
  'https://passport.weibo.com',
  'https://h5.sinaimg.cn',
  'https://js.t.sinajs.cn',
  'https://img.t.sinajs.cn',
  'https://tvax1.sinaimg.cn',
  'https://tvax2.sinaimg.cn',
  'https://tvax3.sinaimg.cn',
  'https://tvax4.sinaimg.cn',
  'https://wx1.sinaimg.cn',
  'https://wx2.sinaimg.cn',
  'https://wx3.sinaimg.cn',
  'https://wx4.sinaimg.cn',
  'https://picupload.weibo.com',
])
const WRITE_ACTIONS = new Set<string>([
  'create_post',
  'edit_post',
  'delete_post',
  'create_comment',
  'reply_comment',
  'delete_comment',
  'repost_post',
  'set_post_like',
  'set_following',
  'send_message',
  'set_post_favorite',
  'set_comment_like',
])
const RISK_TEXT = /安全验证|访问异常|操作频繁|账号存在风险|请完成验证|验证码|登录保护|行为异常/
const NORMAL_LOGIN_VERIFICATION_TEXT = /验证码登录|获取验证码/g
let terminal = false

export function classifyWriteFailure(reason: unknown): string {
  const rawMessage =
    reason && typeof reason === 'object' ? (reason as { message?: unknown }).message : undefined
  const message =
    rawMessage !== undefined && rawMessage !== null ? String(rawMessage) : String(reason || '')
  if (message === 'composer-editor') return 'WEIBO_WRITE_COMPOSER_EDITOR'
  if (message === 'composer-readback') return 'WEIBO_WRITE_COMPOSER_READBACK'
  if (message === 'composer-longtext') return 'WEIBO_WRITE_COMPOSER_LONGTEXT'
  if (message === 'composer') return 'WEIBO_WRITE_COMPOSER'
  if (message === 'media-chooser') return 'WEIBO_WRITE_MEDIA_CHOOSER'
  if (message === 'media-upload') return 'WEIBO_WRITE_MEDIA_UPLOAD'
  if (message === 'media-preview-timeout') return 'WEIBO_WRITE_MEDIA_PREVIEW_TIMEOUT'
  if (message === 'media-preview') return 'WEIBO_WRITE_MEDIA_PREVIEW'
  if (message === 'media') return 'WEIBO_WRITE_MEDIA'
  if (message === 'send-button') return 'WEIBO_WRITE_SEND_BUTTON'
  if (message === 'send-click') return 'WEIBO_WRITE_SEND_CLICK'
  if (message === 'send-uncleared') return 'WEIBO_WRITE_SEND_UNCLEARED'
  if (message === 'send') return 'WEIBO_WRITE_SEND'
  if (message === 'result') return 'WEIBO_WRITE_RESULT'
  return 'WORKER_FAILED'
}
export function emitStep(event?: WeiboStepEvent | null): void {
  try {
    const payload: WeiboStepPayload = { src: 'weibo-worker', t: Date.now() }
    if (event && typeof event === 'object') {
      if (typeof event.step === 'string') payload.step = String(event.step).slice(0, 64)
      if (event.ok === true || event.ok === false) payload.ok = event.ok
      if (typeof event.ms === 'number' && Number.isFinite(event.ms))
        payload.ms = Math.round(event.ms)
      if (typeof event.hits === 'number' && Number.isFinite(event.hits))
        payload.hits = Math.round(event.hits)
      if (typeof event.timeoutMs === 'number' && Number.isFinite(event.timeoutMs))
        payload.timeoutMs = Math.round(event.timeoutMs)
      if (typeof event.textLen === 'number' && Number.isFinite(event.textLen))
        payload.textLen = Math.round(event.textLen)
      if (typeof event.textHash8 === 'string')
        payload.textHash8 = String(event.textHash8).slice(0, 8)
      if (event.longText === true || event.longText === false) payload.longText = event.longText
      if (event.hasImage === true || event.hasImage === false) payload.hasImage = event.hasImage
      if (event.retried === true || event.retried === false) payload.retried = event.retried
      if (typeof event.mediaCount === 'number' && Number.isFinite(event.mediaCount))
        payload.mediaCount = Math.round(event.mediaCount)
      if (typeof event.scopeInputs === 'number' && Number.isFinite(event.scopeInputs))
        payload.scopeInputs = Math.round(event.scopeInputs)
      if (typeof event.pageInputs === 'number' && Number.isFinite(event.pageInputs))
        payload.pageInputs = Math.round(event.pageInputs)
      if (typeof event.scopeImageInputs === 'number' && Number.isFinite(event.scopeImageInputs))
        payload.scopeImageInputs = Math.round(event.scopeImageInputs)
      if (typeof event.pageImageInputs === 'number' && Number.isFinite(event.pageImageInputs))
        payload.pageImageInputs = Math.round(event.pageImageInputs)
      if (typeof event.imageTitleHits === 'number' && Number.isFinite(event.imageTitleHits))
        payload.imageTitleHits = Math.round(event.imageTitleHits)
      if (typeof event.imageIconHits === 'number' && Number.isFinite(event.imageIconHits))
        payload.imageIconHits = Math.round(event.imageIconHits)
      if (typeof event.imageTextHits === 'number' && Number.isFinite(event.imageTextHits))
        payload.imageTextHits = Math.round(event.imageTextHits)
      if (typeof event.imageControlHits === 'number' && Number.isFinite(event.imageControlHits))
        payload.imageControlHits = Math.round(event.imageControlHits)
      if (typeof event.selected === 'number' && Number.isFinite(event.selected))
        payload.selected = Math.round(event.selected)
      if (typeof event.freshSelected === 'number' && Number.isFinite(event.freshSelected))
        payload.freshSelected = Math.round(event.freshSelected)
      if (typeof event.imgCount === 'number' && Number.isFinite(event.imgCount))
        payload.imgCount = Math.round(event.imgCount)
      if (typeof event.addedSrcs === 'number' && Number.isFinite(event.addedSrcs))
        payload.addedSrcs = Math.round(event.addedSrcs)
      if (typeof event.bgCount === 'number' && Number.isFinite(event.bgCount))
        payload.bgCount = Math.round(event.bgCount)
      if (typeof event.canvasCount === 'number' && Number.isFinite(event.canvasCount))
        payload.canvasCount = Math.round(event.canvasCount)
      if (typeof event.frameCount === 'number' && Number.isFinite(event.frameCount))
        payload.frameCount = Math.round(event.frameCount)
      if (typeof event.deleteHits === 'number' && Number.isFinite(event.deleteHits))
        payload.deleteHits = Math.round(event.deleteHits)
      if (typeof event.code === 'string') payload.code = String(event.code).slice(0, 64)
      if (typeof event.actionId === 'string') payload.actionId = String(event.actionId).slice(0, 64)
      if (typeof event.branch === 'string') payload.branch = String(event.branch).slice(0, 32)
      if (typeof event.reason === 'string') payload.reason = String(event.reason).slice(0, 32)
      if (typeof event.via === 'string') payload.via = String(event.via).slice(0, 32)
      if (typeof event.pids === 'number' && Number.isFinite(event.pids))
        payload.pids = Math.round(event.pids)
      if (typeof event.status === 'number' && Number.isFinite(event.status))
        payload.status = Math.round(event.status)
      if (event.attempted === true || event.attempted === false) payload.attempted = event.attempted
    }
    process.stderr.write(`${JSON.stringify(payload)}\n`)
  } catch {
    /* best-effort */
  }
}
export async function fail(reason?: unknown): Promise<void> {
  if (terminal || isWorkerTerminal()) return
  terminal = true
  await writeTerminalAndExit({ event: 'failed', code: classifyWriteFailure(reason) })
}
export function filteredState(
  state: Partial<WorkerStorageState> | null | undefined,
  domains: string[],
  origins: string[],
): WorkerStorageState {
  const domainSet = new Set<string>(domains)
  const originSet = new Set<string>(origins)
  const normalizeOrigin = (raw: string | undefined): string | null => {
    try {
      const url = new URL(raw || '')
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        (url.pathname && url.pathname !== '/') ||
        url.search ||
        url.hash
      )
        return null
      return `https://${url.hostname.toLowerCase()}:${url.port || '443'}`
    } catch {
      return null
    }
  }
  const cookies: WorkerCookie[] = []
  const cookieKeys = new Set<string>()
  const rawCookies = state?.cookies
  for (const cookie of Array.isArray(rawCookies) ? rawCookies : []) {
    const domain = String(cookie?.domain || '')
    const canonicalDomain = domain.replace(/^\./, '').toLowerCase()
    const key = `${canonicalDomain}\0${String(cookie?.path || '')}\0${String(cookie?.name || '')}`
    if (!cookie || cookie.secure !== true || !domainSet.has(canonicalDomain) || cookieKeys.has(key))
      continue
    cookieKeys.add(key)
    cookies.push({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: cookie.sameSite,
    })
    if (cookies.length >= 200) break
  }
  const filteredOrigins: WorkerOriginState[] = []
  const seenOrigins = new Set<string>()
  const rawOrigins = state?.origins
  for (const origin of Array.isArray(rawOrigins) ? rawOrigins : []) {
    const canonical = normalizeOrigin(origin?.origin)
    if (!canonical || !originSet.has(canonical) || seenOrigins.has(canonical)) continue
    seenOrigins.add(canonical)
    filteredOrigins.push({ origin: canonical, localStorage: [] })
  }
  return {
    cookies,
    origins: filteredOrigins,
  }
}
export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
export function cleanText(value: unknown, max: number): string {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}
export function cleanPostText(value: unknown, max: number): string {
  return cleanText(String(value || '').replace(/ \u200B{3}$/g, ''), max)
}
export function countFrom(value: unknown): number {
  const text = cleanText(value, 40).replace(/,/g, '')
  const match = /(\d+(?:\.\d+)?)\s*([万亿]?)/.exec(text)
  if (!match) return 0
  const scale = match[2] === '亿' ? 100000000 : match[2] === '万' ? 10000 : 1
  return Math.max(0, Math.round(Number(match[1]) * scale))
}
export function numericUid(raw: string): string | null {
  try {
    const url = new URL(raw, 'https://weibo.com/')
    const match =
      /^\/u\/(\d{5,20})(?:\/|$)/.exec(url.pathname) || /^\/(\d{5,20})(?:\/|$)/.exec(url.pathname)
    if (match) return match[1] || null
    const query = url.searchParams.get('uid') || ''
    return /^\d{5,20}$/.test(query) ? query : null
  } catch {
    return null
  }
}
export function postIdentity(raw: string): { userId: string; postId: string; url: string } | null {
  try {
    const url = new URL(raw, 'https://weibo.com/')
    const match = /^\/(\d{5,20})\/([A-Za-z0-9_-]{5,32})\/?$/.exec(url.pathname)
    return match?.[1] && match[2]
      ? { userId: match[1], postId: match[2], url: `https://weibo.com/${match[1]}/${match[2]}` }
      : null
  } catch {
    return null
  }
}
export async function bodyText(page: WorkerPage): Promise<string> {
  return cleanText(
    await page
      .locator('body')
      .innerText()
      .catch(() => ''),
    100000,
  )
}
export async function assertNoChallenge(page: WorkerPage): Promise<void> {
  // The standard sign-in page offers SMS as an alternative to QR login. Its
  // labels are not a challenge; every other occurrence of 验证码 remains
  // fail-closed below.
  const text = (await bodyText(page)).replace(NORMAL_LOGIN_VERIFICATION_TEXT, '')
  if (RISK_TEXT.test(text) || /geetest|challenge/.test(page.url()))
    await writeTerminalAndExit({ event: 'failed', code: 'UPSTREAM_FAILED' })
}
export async function isLoginVisible(page: WorkerPage): Promise<boolean> {
  return (
    (await page
      .getByRole('button', { name: '登录/注册' })
      .first()
      .isVisible()
      .catch(() => false)) || /\/newlogin(?:[/?#]|$)/.test(page.url())
  )
}
export async function selfIdFromPage(page: WorkerPage): Promise<string | null> {
  const candidates = await page.locator('a[href]').evaluateAll((anchors) => {
    const rows: Array<{ id: string; top: number; right: number }> = []
    for (const anchor of anchors) {
      const bounds = anchor.getBoundingClientRect()
      const style = getComputedStyle(anchor)
      if (
        bounds.width <= 0 ||
        bounds.height <= 0 ||
        bounds.top < 0 ||
        bounds.top > 180 ||
        style.visibility !== 'visible' ||
        style.display === 'none'
      )
        continue
      let url: URL
      try {
        url = new URL(anchor.href || '', location.href)
      } catch {
        continue
      }
      const match = /^\/u\/(\d{5,20})(?:\/|$)/.exec(url.pathname)
      if (!match || !match[1] || !anchor.querySelector('img')) continue
      rows.push({ id: match[1], top: bounds.top, right: bounds.right })
    }
    rows.sort((a, b) => a.top - b.top || b.right - a.right)
    return rows.map((row) => row.id)
  })
  const unique = Array.from(new Set(candidates))
  return unique.length === 1 ? unique[0] || null : null
}
export async function gotoAuthenticated(page: WorkerPage, url: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      break
    } catch (error) {
      const retryable =
        /net::ERR_(?:EMPTY_RESPONSE|CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED|HTTP2_PROTOCOL_ERROR|NAME_NOT_RESOLVED)/.test(
          String(error),
        )
      if (attempt !== 0 || !retryable) throw error
      await page.waitForTimeout(1_000)
    }
  }
  await page.waitForTimeout(2500)
  await assertNoChallenge(page)
  if (await isLoginVisible(page))
    await writeTerminalAndExit({ event: 'failed', code: 'LOGIN_EXPIRED' })
}
export async function ensureSelfId(page: WorkerPage): Promise<string> {
  await gotoAuthenticated(page, 'https://weibo.com/')
  const id = await selfIdFromPage(page)
  if (!id) {
    await writeTerminalAndExit({ event: 'failed', code: 'LOGIN_EXPIRED' })
    throw new Error('LOGIN_EXPIRED')
  }
  return id
}
export async function visible(locator: WorkerLocator): Promise<boolean> {
  return locator.isVisible().catch(() => false)
}
export async function uniqueVisible(
  locator: WorkerLocator,
  limit = 100,
): Promise<WorkerLocator | null> {
  const matches: WorkerLocator[] = []
  const total = Math.min(await locator.count(), limit)
  for (let index = 0; index < total; index += 1) {
    const candidate = locator.nth(index)
    if (await visible(candidate)) matches.push(candidate)
  }
  return matches.length === 1 ? matches[0] || null : null
}
export async function uniqueExactControl(
  locator: WorkerLocator,
  labels: string[],
): Promise<WorkerLocator | null> {
  const matches: WorkerLocator[] = []
  const total = Math.min(await locator.count(), 200)
  for (let index = 0; index < total; index += 1) {
    const candidate = locator.nth(index)
    if (
      labels.includes(cleanText(await candidate.innerText().catch(() => ''), 100)) &&
      (await visible(candidate))
    )
      matches.push(candidate)
  }
  return matches.length === 1 ? matches[0] || null : null
}
export async function findPostCard(
  page: WorkerPage,
  userId: string,
  postId: string,
): Promise<WorkerLocator | null> {
  const target = `https://weibo.com/${userId}/${postId}`
  const exact = page.locator('a[href]')
  const count = await exact.count()
  for (let index = 0; index < count; index += 1) {
    const candidate = exact.nth(index)
    const href = await candidate.getAttribute('href')
    const identity = postIdentity(href || '')
    if (!identity || identity.url !== target) continue
    const article = candidate.locator('xpath=ancestor::article[1]')
    if (await article.count()) return article.first()
    const card = candidate.locator(
      'xpath=ancestor::*[contains(concat(" ",normalize-space(@class)," ")," card-wrap ")][1]',
    )
    if (await card.count()) return card.first()
  }
  return null
}
export async function awaitPostCard(
  page: WorkerPage,
  userId: string,
  postId: string,
): Promise<WorkerLocator | null> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const card = await findPostCard(page, userId, postId)
    if (card && (await card.count())) return card
    await page.waitForTimeout(500)
  }
  return null
}
export async function projectPost(
  card: WorkerLocator,
  selfId: string | null,
  expectedUserId?: string,
  expectedPostId?: string,
): Promise<WeiboProjectedPost> {
  const data = await card.evaluate(
    (root, expected) => {
      const visible = (element: WorkerDomElement): boolean => {
        const bounds = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return (
          bounds.width > 0 &&
          bounds.height > 0 &&
          style.display !== 'none' &&
          style.visibility !== 'hidden'
        )
      }
      let identity: { userId: string; postId: string } | null = null
      let permalink: string | null = null
      for (const anchor of root.querySelectorAll('a[href]')) {
        let url: URL
        try {
          url = new URL(anchor.href || '', location.href)
        } catch {
          continue
        }
        const match = /^\/(\d{5,20})\/([A-Za-z0-9_-]{5,32})\/?$/.exec(url.pathname)
        if (!match || !match[1] || !match[2]) continue
        const candidate = { userId: match[1], postId: match[2] }
        if (!identity) {
          identity = candidate
          permalink = `https://weibo.com/${match[1]}/${match[2]}`
        }
        if (
          expected &&
          candidate.userId === expected.userId &&
          candidate.postId === expected.postId
        ) {
          identity = candidate
          permalink = `https://weibo.com/${match[1]}/${match[2]}`
          break
        }
      }
      if (
        expected &&
        (!identity || identity.userId !== expected.userId || identity.postId !== expected.postId)
      )
        return null
      if (!identity || !permalink) return null
      const resolvedIdentity = identity
      const textCandidates = Array.from(
        root.querySelectorAll(
          '[class*="wbtext"], [class*="text_"], [node-type="feed_list_content"]',
        ),
      )
        .filter(visible)
        .map((element) => (element.textContent || '').replace(/\s+/g, ' ').trim())
        .filter((text) => text.length > 0 && text.length <= 20000)
        .sort((a, b) => b.length - a.length)
      const text = textCandidates[0] || ''
      const authorAnchor = Array.from(root.querySelectorAll('a[href], [usercard]')).find(
        (element) => {
          const value = element.getAttribute('usercard') || element.getAttribute('href') || ''
          return value.includes(resolvedIdentity.userId) && visible(element)
        },
      )
      const authorName = (
        (authorAnchor && (authorAnchor.getAttribute('title') || authorAnchor.textContent)) ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 128)
      const timeAnchor = Array.from(root.querySelectorAll('a[href]')).find((anchor) => {
        try {
          return (
            new URL(anchor.href || '', location.href).pathname ===
            `/${resolvedIdentity.userId}/${resolvedIdentity.postId}`
          )
        } catch {
          return false
        }
      })
      const createdAt = (
        (timeAnchor && (timeAnchor.getAttribute('title') || timeAnchor.textContent)) ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 128)
      const images: WeiboPostImage[] = []
      for (const image of root.querySelectorAll('img[src]')) {
        if (!visible(image) || (image.naturalWidth || 0) < 100 || (image.naturalHeight || 0) < 100)
          continue
        let url: URL
        try {
          url = new URL(image.src || '', location.href)
        } catch {
          continue
        }
        if (!/sinaimg\.cn$/.test(url.hostname)) continue
        const item: WeiboPostImage = { url: url.toString().slice(0, 2048) }
        const alt = (image.alt || '').trim()
        if (alt) item.alt = alt.slice(0, 512)
        if (!images.some((known) => known.url === item.url)) images.push(item)
        if (images.length >= 18) break
      }
      const like = root.querySelector('button.woo-like-main')
      const liked =
        !!like &&
        (like.getAttribute('aria-pressed') === 'true' || /(?:^|\s)_cur_/.test(like.className))
      const actionText = (selector: string): string => {
        const icon = root.querySelector(selector)
        const parent =
          icon &&
          (icon.closest('button, a, [role="button"], .woo-box-item-flex') || icon.parentElement)
        return parent ? parent.textContent || '' : ''
      }
      return {
        id: resolvedIdentity.postId,
        userId: resolvedIdentity.userId,
        authorName,
        text,
        createdAt,
        url: permalink,
        liked,
        likeText: like ? like.textContent || '' : '',
        commentText: actionText('i.woo-font--comment'),
        repostText: actionText('i.woo-font--retweet'),
        images,
      }
    },
    expectedUserId && expectedPostId ? { userId: expectedUserId, postId: expectedPostId } : null,
  )
  if (!data) throw new Error('post')
  const stable = {
    id: data.id,
    userId: data.userId,
    text: cleanPostText(data.text, 20000),
    images: data.images.map((image) => image.url),
  }
  return {
    id: data.id,
    userId: data.userId,
    ...(data.authorName ? { authorName: data.authorName } : {}),
    text: stable.text,
    ...(data.createdAt ? { createdAt: data.createdAt } : {}),
    url: data.url,
    owned: data.userId === selfId,
    liked: data.liked,
    likeCount: countFrom(data.likeText),
    commentCount: countFrom(data.commentText),
    repostCount: countFrom(data.repostText),
    images: data.images,
    contentDigest: digest(stable),
  }
}
export async function collectPosts(
  page: WorkerPage,
  selfId: string | null,
  count: number,
): Promise<WeiboProjectedPost[]> {
  const roots = page.locator('article, .card-wrap')
  const output: WeiboProjectedPost[] = []
  const total = Math.min(await roots.count(), 100)
  for (let index = 0; index < total && output.length < count; index += 1) {
    const card = roots.nth(index)
    const post = await projectPost(card, selfId).catch(() => null)
    if (post && !output.some((known) => known.id === post.id && known.userId === post.userId))
      output.push(post)
  }
  return output
}
export async function projectMobileSearchPost(
  card: WorkerLocator,
  selfId: string | null,
): Promise<WeiboMobileSearchPost | null> {
  const data = await card.evaluate((root) => {
    let mid: string | null = null
    let userId: string | null = null
    for (const anchor of root.querySelectorAll('a[href]')) {
      let url: URL
      try {
        url = new URL(anchor.href || '', location.href)
      } catch {
        continue
      }
      const status = /^\/status\/(\d{5,20})\/?$/.exec(url.pathname)
      if (status?.[1]) mid = status[1]
      const user = /^\/u\/(\d{5,20})(?:\/|$)/.exec(url.pathname)
      const container = /^100505(\d{5,20})$/.exec(url.searchParams.get('containerid') || '')
      const matchedUser = user || container
      if (matchedUser?.[1]) userId = matchedUser[1]
    }
    const textRoot = root.querySelector('.weibo-text')
    const text = (textRoot?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 20000)
    const authorName = (root.querySelector('header h3.m-text-cut')?.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 128)
    const createdAt = (root.querySelector('header h4.m-text-cut')?.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 128)
    const controls = Array.from(root.querySelectorAll('footer .m-diy-btn')).map((element) =>
      (element.textContent || '').replace(/\s+/g, ' ').trim(),
    )
    const images: WeiboPostImage[] = []
    for (const image of root.querySelectorAll('article img[src]')) {
      let url: URL
      try {
        url = new URL(image.src || '', location.href)
      } catch {
        continue
      }
      if (!/sinaimg\.cn$/.test(url.hostname)) continue
      const item: WeiboPostImage = { url: url.toString().slice(0, 2048) }
      const alt = (image.alt || '').trim()
      if (alt) item.alt = alt.slice(0, 512)
      if (!images.some((known) => known.url === item.url)) images.push(item)
      if (images.length >= 18) break
    }
    return { mid, userId, text, authorName, createdAt, controls, images }
  })
  if (!data.mid || !data.text) return null
  const id = data.mid
  const stable = {
    id,
    userId: data.userId || null,
    text: cleanText(data.text, 20000),
    images: data.images.map((image) => image.url),
  }
  return {
    id,
    ...(data.userId ? { userId: data.userId } : {}),
    ...(data.authorName ? { authorName: data.authorName } : {}),
    text: stable.text,
    ...(data.createdAt ? { createdAt: data.createdAt } : {}),
    url: `https://m.weibo.cn/status/${data.mid}`,
    ...(data.userId && selfId ? { owned: data.userId === selfId } : {}),
    likeCount: countFrom(data.controls[2] || ''),
    commentCount: countFrom(data.controls[1] || ''),
    repostCount: countFrom(data.controls[0] || ''),
    images: data.images,
    detailAvailable: false,
    contentDigest: digest(stable),
  }
}
export async function collectMobileSearchPosts(
  page: WorkerPage,
  selfId: string | null,
  count: number,
): Promise<WeiboMobileSearchPost[]> {
  const cards = page.locator('.card')
  const output: WeiboMobileSearchPost[] = []
  const total = Math.min(await cards.count(), 100)
  for (let index = 0; index < total && output.length < count; index += 1) {
    const post = await projectMobileSearchPost(cards.nth(index), selfId).catch(() => null)
    if (post && !output.some((known) => known.id === post.id)) output.push(post)
  }
  return output
}
export async function projectUser(
  page: WorkerPage,
  userId: string | null,
  selfId: string | null,
): Promise<WeiboProjectedUser> {
  const uid = String(userId || '')
  const data = await page.evaluate((expected) => {
    const text = (document.body.innerText || '').replace(/\s+/g, ' ').trim()
    const heading = Array.from(document.querySelectorAll('h1,h2,h3,[class*="name"]')).find(
      (element) => {
        const bounds = element.getBoundingClientRect()
        return (
          bounds.width > 0 &&
          bounds.height > 0 &&
          bounds.top >= 0 &&
          bounds.top < 600 &&
          (element.textContent || '').trim().length > 0
        )
      },
    )
    const name = ((heading && (heading.textContent || '')) || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 128)
    const stat = (label: string): string => {
      const match = new RegExp(`(\\d+(?:\\.\\d+)?[万亿]?)\\s*${label}`).exec(text)
      return match?.[1] ? match[1] : ''
    }
    const bioElement = Array.from(
      document.querySelectorAll('[class*="intro"], [class*="desc"], [title]'),
    ).find((element) => {
      const value = (element.textContent || '').replace(/\s+/g, ' ').trim()
      return value.length > 0 && value.length <= 2000 && /简介|认证|签名/.test(value)
    })
    const follow = Array.from(document.querySelectorAll('button,[role="button"]')).find((element) =>
      /^(关注|已关注|互相关注)$/.test((element.textContent || '').replace(/\s+/g, '').trim()),
    )
    return {
      name,
      bio: (bioElement?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 2000),
      verified: /认证/.test(text),
      following: !!follow && !/^关注$/.test((follow.textContent || '').replace(/\s+/g, '').trim()),
      follower: stat('粉丝'),
      followingCount: stat('关注'),
      posts: stat('微博'),
      expected,
    }
  }, uid)
  return {
    id: uid,
    name: data.name || `微博用户${uid.slice(-4)}`,
    profileUrl: `https://weibo.com/u/${uid}`,
    ...(data.bio ? { bio: data.bio } : {}),
    verified: data.verified,
    following: uid === selfId ? true : data.following,
    followerCount: countFrom(data.follower),
    followingCount: countFrom(data.followingCount),
    postCount: countFrom(data.posts),
  }
}
export async function projectComment(
  root: WorkerLocator,
  postId: string,
  selfId: string | null,
  parentCommentId: string | null,
): Promise<WeiboProjectedComment | null> {
  const raw = await root.evaluate((element) => {
    const nested = element.classList.contains('item2')
    const body = nested
      ? element.querySelector(':scope > .con2')
      : element.querySelector(':scope > .item1in .con1')
    const textRoot = body?.querySelector('.text')
    const anchors = textRoot ? Array.from(textRoot.querySelectorAll('a[href]')) : []
    const authorAnchors = anchors.flatMap((anchor) => {
      let url: URL
      try {
        url = new URL(anchor.href || '', location.href)
      } catch {
        return []
      }
      const match = /^\/u\/(\d{5,20})(?:\/|$)/.exec(url.pathname)
      return match?.[1] ? [{ anchor, userId: match[1] }] : []
    })
    const author =
      authorAnchors.find((item) => (item.anchor.textContent || '').trim().length > 0) ||
      authorAnchors[0]
    const authorName = (
      (author && (author.anchor.getAttribute('title') || author.anchor.textContent)) ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 128)
    let text = (textRoot?.textContent || '').replace(/\s+/g, ' ').trim()
    if (authorName && text.startsWith(authorName))
      text = text.slice(authorName.length).replace(/^\s*[：:]\s*/, '')
    const info = body?.querySelector('.info')
    const createdAt =
      info &&
      Array.from(info.children)
        .map((child) => ({ child, text: (child.textContent || '').replace(/\s+/g, ' ').trim() }))
        .find((item) => !item.child.classList.contains('opt') && item.text.length > 0)
    const like = body?.querySelector('button.woo-like-main')
    const liked =
      !!like &&
      (like.getAttribute('aria-pressed') === 'true' ||
        /(?:^|\s)_cur_/.test(like.closest('[class*="_likebox_"]')?.className || '') ||
        !!like.querySelector('.woo-like-liked'))
    return {
      userId: author?.userId,
      text: text.slice(0, 5000),
      authorName,
      createdAt: createdAt?.text.slice(0, 128),
      liked,
      likeText: like && (like.textContent || '').slice(0, 40),
    }
  })
  if (!raw.userId || !/^\d{5,20}$/.test(raw.userId) || !raw.createdAt) return null
  const text = cleanText(raw.text, 5000)
  const createdAt = cleanText(raw.createdAt, 128)
  const id = digest({ postId, userId: raw.userId, text, parentCommentId: parentCommentId || null })
  const stable = { id, postId, userId: raw.userId, text }
  return {
    ...stable,
    ...(raw.authorName ? { authorName: raw.authorName } : {}),
    createdAt,
    ...(parentCommentId ? { parentCommentId } : {}),
    owned: raw.userId === selfId,
    liked: raw.liked,
    likeCount: countFrom(raw.likeText || ''),
    contentDigest: digest(stable),
  }
}
export async function collectCommentEntries(
  page: WorkerPage,
  postId: string,
  selfId: string | null,
): Promise<WeiboCommentCollection> {
  const entries: WeiboCommentEntry[] = []
  let totalNodes = 0
  let projectedNodes = 0
  let truncated = false
  const roots = page.locator('.wbpro-scroller-item > .wbpro-list > .item1')
  const availableRoots = await roots.count()
  const rootCount = Math.min(availableRoots, 100)
  truncated = availableRoots > rootCount
  for (let index = 0; index < rootCount; index += 1) {
    const root = roots.nth(index)
    totalNodes += 1
    const comment = await projectComment(root, postId, selfId, null).catch(() => null)
    if (!comment) continue
    projectedNodes += 1
    entries.push({ root, comment })
    const replies = root.locator(':scope > .list2 .item2')
    const availableReplies = await replies.count()
    const replyCount = Math.min(availableReplies, 100)
    truncated = truncated || availableReplies > replyCount
    totalNodes += replyCount
    for (let replyIndex = 0; replyIndex < replyCount; replyIndex += 1) {
      const replyRoot = replies.nth(replyIndex)
      const reply = await projectComment(replyRoot, postId, selfId, comment.id).catch(() => null)
      if (!reply) continue
      projectedNodes += 1
      entries.push({ root: replyRoot, comment: reply })
    }
  }
  const counts = new Map<string, number>()
  for (const entry of entries) counts.set(entry.comment.id, (counts.get(entry.comment.id) || 0) + 1)
  const unique = entries.filter((entry) => counts.get(entry.comment.id) === 1)
  return {
    entries: unique,
    totalNodes,
    projectedNodes,
    collisions: entries.length - unique.length,
    truncated,
  }
}
export async function findComment(
  page: WorkerPage,
  postId: string,
  commentId: string,
  selfId: string | null,
): Promise<WeiboCommentEntry | null> {
  const matches = (await collectCommentEntries(page, postId, selfId)).entries.filter(
    (entry) => entry.comment.id === commentId,
  )
  return matches.length === 1 ? matches[0] || null : null
}
export async function projectUserCard(
  anchor: WorkerLocator,
  selfId: string | null,
): Promise<WeiboUserCard | null> {
  const raw = await anchor.evaluate((element) => {
    let url: URL
    try {
      url = new URL(element.href || '', location.href)
    } catch {
      return null
    }
    const match = /^\/u\/(\d{5,20})(?:\/|$)/.exec(url.pathname)
    if (!match || !match[1]) return null
    const matchedId = match[1]
    const root =
      element.closest('.list_person, .wbpro-scroller-item, li, article, [class*="card"]') ||
      element.parentElement ||
      element
    const sameUser = Array.from(root.querySelectorAll('a[href]')).filter((candidate) => {
      try {
        return new URL(candidate.href || '', location.href).pathname === `/u/${matchedId}`
      } catch {
        return false
      }
    })
    const named = sameUser.find((candidate) => (candidate.textContent || '').trim().length > 0)
    const name = (
      (named && (named.getAttribute('title') || named.textContent)) ||
      element.getAttribute('title') ||
      element.textContent ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 128)
    const text = (root.textContent || '').replace(/\s+/g, ' ').trim()
    const follow = Array.from(root.querySelectorAll('button,[role="button"]')).find((candidate) =>
      /^(关注|已关注|互相关注)$/.test((candidate.textContent || '').replace(/\s+/g, '').trim()),
    )
    const follower =
      /粉丝[：:]?\s*(\d+(?:\.\d+)?[万亿]?)/.exec(text) || /(\d+(?:\.\d+)?[万亿]?)\s*粉丝/.exec(text)
    return {
      id: matchedId,
      name,
      text,
      follower: follower?.[1],
      verified: /认证|icon_approve|verified/.test(`${text} ${root.className}`),
      following: !!follow && !/^关注$/.test((follow.textContent || '').replace(/\s+/g, '').trim()),
    }
  })
  if (!raw || !raw.name) return null
  return {
    id: raw.id,
    name: raw.name,
    profileUrl: `https://weibo.com/u/${raw.id}`,
    verified: raw.verified,
    following: raw.id === selfId ? true : raw.following,
    ...(raw.follower ? { followerCount: countFrom(raw.follower) } : {}),
  }
}
export async function collectUsers(
  page: WorkerPage,
  selfId: string | null,
  count: number,
): Promise<{ users: WeiboUserCard[]; complete: boolean }> {
  const roots = page.locator('.wbpro-scroller-item, .list_person, .card-user-b')
  const users: WeiboUserCard[] = []
  const seen = new Set<string>()
  const total = Math.min(await roots.count(), 200)
  for (let index = 0; index < total && users.length < count; index += 1) {
    const root = roots.nth(index)
    if (!(await visible(root))) continue
    const anchors = root.locator('a[href*="/u/"]')
    let anchor: WorkerLocator | null = null
    const anchorCount = Math.min(await anchors.count(), 20)
    for (let anchorIndex = 0; anchorIndex < anchorCount; anchorIndex += 1) {
      const candidate = anchors.nth(anchorIndex)
      if (await visible(candidate)) {
        anchor = candidate
        break
      }
    }
    if (!anchor) continue
    const user = await projectUserCard(anchor, selfId).catch(() => null)
    if (!user || seen.has(user.id)) continue
    seen.add(user.id)
    users.push(user)
  }
  const text = await bodyText(page)
  const explicitEnd = /暂无数据|暂无内容|没有更多内容了|没有更多了/.test(text)
  const clientOnly = /更多内容请至客户端查看/.test(text)
  return { users, complete: explicitEnd && !clientOnly && users.length <= count }
}
export async function projectNotification(
  root: WorkerLocator,
  category: string,
): Promise<WeiboProjectedNotification | null> {
  const raw = await root.evaluate((element) => {
    const visible = (candidate: WorkerDomElement): boolean => {
      const bounds = candidate.getBoundingClientRect()
      const style = getComputedStyle(candidate)
      return (
        bounds.width > 0 &&
        bounds.height > 0 &&
        style.display !== 'none' &&
        style.visibility !== 'hidden'
      )
    }
    const actors: Array<{ id: string; name: string; url: string }> = []
    let target: { userId: string; postId: string; url: string } | null = null
    for (const anchor of element.querySelectorAll('a[href]')) {
      if (!visible(anchor)) continue
      let url: URL
      try {
        url = new URL(anchor.href || '', location.href)
      } catch {
        continue
      }
      const user = /^\/u\/(\d{5,20})(?:\/|$)/.exec(url.pathname)
      if (user?.[1]) {
        const name = (anchor.getAttribute('title') || anchor.textContent || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 128)
        actors.push({ id: user[1], name, url: `https://weibo.com/u/${user[1]}` })
      }
      const post = /^\/(\d{5,20})\/([A-Za-z0-9_-]{5,32})\/?$/.exec(url.pathname)
      if (post?.[1] && post[2])
        target = {
          userId: post[1],
          postId: post[2],
          url: `https://weibo.com/${post[1]}/${post[2]}`,
        }
    }
    const actor = actors.find((candidate) => candidate.name) || actors[0] || null
    const text = (element.innerText || element.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 5000)
    const time =
      Array.from(element.querySelectorAll('time,a,span'))
        .map((candidate) =>
          (candidate.getAttribute('title') || candidate.textContent || '')
            .replace(/\s+/g, ' ')
            .trim(),
        )
        .find((value) => /(?:\d{1,2}[-月]\d{1,2}|\d{1,2}:\d{2}|分钟前|小时前|昨天)/.test(value)) ||
      ''
    const unread = !!element.querySelector(
      '.woo-badge-dot,.woo-badge-count,[class*="unread"],[class*="new_"]',
    )
    return { actor, target, text, time: time.slice(0, 128), unread }
  })
  if (!raw.actor || !raw.text) return null
  const stable = {
    category,
    actorId: raw.actor.id,
    text: cleanText(raw.text, 5000),
    url: raw.target?.url || raw.actor.url,
  }
  return {
    id: digest(stable),
    category,
    actor: {
      id: raw.actor.id,
      name: raw.actor.name || `微博用户${raw.actor.id.slice(-4)}`,
      profileUrl: raw.actor.url,
    },
    text: stable.text,
    ...(raw.time ? { createdAt: raw.time } : {}),
    unread: raw.unread,
    ...(raw.target ? { userId: raw.target.userId, postId: raw.target.postId } : {}),
    url: stable.url,
    contentDigest: digest(stable),
  }
}
export async function collectNotifications(
  page: WorkerPage,
  category: string,
  count: number,
): Promise<{ notifications: WeiboProjectedNotification[]; complete: boolean }> {
  const roots = page.locator('.wbpro-scroller-item')
  const notifications: WeiboProjectedNotification[] = []
  const seen = new Set<string>()
  const total = Math.min(await roots.count(), 200)
  for (let index = 0; index < total && notifications.length < count; index += 1) {
    const item = await projectNotification(roots.nth(index), category).catch(() => null)
    if (!item || seen.has(item.id)) continue
    seen.add(item.id)
    notifications.push(item)
  }
  const text = await bodyText(page)
  return {
    notifications,
    complete:
      /暂无数据|暂无内容|没有更多内容了|没有更多了/.test(text) && notifications.length <= count,
  }
}
export async function unreadCounts(
  page: WorkerPage,
): Promise<{ counts: Record<DesktopUnreadKey, number>; complete: boolean }> {
  await gotoAuthenticated(page, 'https://weibo.com/')
  const message = page.locator('a[title="消息"]').first()
  if (await visible(message)) {
    await message.hover().catch(() => {})
    await page.waitForTimeout(500)
  }
  const desktop = await page.evaluate(() => {
    const visible = (element: WorkerDomElement): boolean => {
      const bounds = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return (
        bounds.width > 0 &&
        bounds.height > 0 &&
        style.display !== 'none' &&
        style.visibility !== 'hidden'
      )
    }
    const aliases = new Map<string, DesktopUnreadKey>([
      ['@我的', 'mentions'],
      ['评论', 'comments'],
      ['赞', 'likes'],
      ['新粉丝', 'followers'],
      ['粉丝', 'followers'],
      ['私信', 'privateMessages'],
    ])
    const counts: Record<DesktopUnreadKey, number> = {
      mentions: 0,
      comments: 0,
      likes: 0,
      followers: 0,
      privateMessages: 0,
    }
    const seen = new Set<DesktopUnreadKey>()
    for (const anchor of document.querySelectorAll('a[href]')) {
      if (!visible(anchor)) continue
      const label = (anchor.textContent || '').replace(/\s+/g, ' ').trim()
      const key = aliases.get(label)
      if (!key) continue
      seen.add(key)
      const root = anchor.closest('li,[role="menuitem"],.woo-pop-item-main') || anchor
      const badge = root.querySelector('.woo-badge-count,[class*="badge-count"]')
      const match = /\d+/.exec(badge?.textContent || '')
      counts[key] = match ? Number(match[0]) : 0
    }
    return {
      counts,
      complete: (['mentions', 'comments', 'likes', 'followers', 'privateMessages'] as const).every(
        (key) => seen.has(key),
      ),
    }
  })
  try {
    await gotoMessagePage(page, 'https://m.weibo.cn/message')
    await page.waitForFunction(
      () => document.querySelectorAll('.lite-msg-list').length >= 4,
      null,
      { timeout: 15_000 },
    )
    const mobile = await page.locator('.lite-msg-list').evaluateAll((rows) => {
      const aliases = new Map<string, MobileUnreadKey>([
        ['@我的', 'mentions'],
        ['评论', 'comments'],
        ['赞', 'likes'],
        ['未关注人私信', 'privateMessages'],
      ])
      const counts: Record<MobileUnreadKey, number> = {
        mentions: 0,
        comments: 0,
        likes: 0,
        privateMessages: 0,
      }
      const seen = new Set<MobileUnreadKey>()
      for (const row of rows.slice(0, 4)) {
        const heading = row.querySelector('h3')
        const label = (heading?.textContent || '').replace(/\s+/g, ' ').trim()
        const key = aliases.get(label)
        if (!key) continue
        seen.add(key)
        const badge = row.querySelector('.m-bubble-red')
        counts[key] = Number.parseInt((badge?.textContent || '0').trim(), 10) || 0
      }
      for (const row of rows.slice(4)) {
        const badge = row.querySelector('.m-bubble-red')
        counts.privateMessages += Number.parseInt((badge?.textContent || '0').trim(), 10) || 0
      }
      return {
        counts,
        complete: (['mentions', 'comments', 'likes', 'privateMessages'] as const).every((key) =>
          seen.has(key),
        ),
      }
    })
    for (const key of ['mentions', 'comments', 'likes', 'privateMessages'] as const)
      desktop.counts[key] = Math.max(desktop.counts[key], mobile.counts[key])
    desktop.complete = desktop.complete && mobile.complete
  } catch {
    /* best-effort */
  }
  return desktop
}
export async function hotSearches(
  page: WorkerPage,
  count: number,
): Promise<{
  searches: Array<{
    rank: number
    keyword: string
    url: string
    hotValue?: number | undefined
    label?: string | undefined
  }>
  complete: boolean
}> {
  await gotoAuthenticated(page, 'https://weibo.com/')
  return page.locator('.hotBand a[href*="s.weibo.com/weibo"]').evaluateAll((anchors, maximum) => {
    const output: Array<{
      rank: number
      keyword: string
      url: string
      hotValue?: number | undefined
      label?: string | undefined
    }> = []
    const seen = new Set<string>()
    let truncated = false
    for (const anchor of anchors) {
      let url: URL
      try {
        url = new URL(anchor.href || '', location.href)
      } catch {
        continue
      }
      const keyword = (url.searchParams.get('q') || '').replace(/^#|#$/g, '').trim()
      if (!keyword || seen.has(keyword)) continue
      seen.add(keyword)
      if (output.length >= maximum) {
        truncated = true
        continue
      }
      const text = (anchor.textContent || '').replace(/\s+/g, ' ').trim()
      const trailing = /(\d{3,})$/.exec(text)
      const item: {
        rank: number
        keyword: string
        url: string
        hotValue?: number | undefined
        label?: string | undefined
      } = {
        rank: output.length + 1,
        keyword: keyword.slice(0, 200),
        url: url.toString().slice(0, 512),
      }
      if (trailing) item.hotValue = Number(trailing[1])
      if (/登顶/.test(text)) item.label = '登顶'
      output.push(item)
    }
    return { searches: output, complete: !truncated }
  }, count)
}
export async function gotoMessagePage(page: WorkerPage, url: string): Promise<void> {
  let failure: unknown = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await gotoAuthenticated(page, url)
      return
    } catch (error) {
      failure = error
      if (attempt < 2) await page.waitForTimeout(750)
    }
  }
  throw failure || new Error('message')
}
export function isMessagePageEmptyResponse(error: unknown): boolean {
  return /(?:^|\s)net::ERR_EMPTY_RESPONSE(?:\s|$)/.test(String(error))
}
export function avatarUserId(src: string): string | null {
  let filename = ''
  try {
    filename = new URL(src).pathname.split('/').pop() || ''
  } catch {
    return null
  }
  const prefix = filename.slice(0, 8)
  let value = Number.NaN
  if (/^00[0-9A-Za-z]{6}$/.test(prefix)) {
    const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
    value = 0
    for (const character of prefix) {
      const digit = alphabet.indexOf(character)
      if (digit < 0) return null
      value = value * 62 + digit
    }
  } else if (/^[0-9a-f]{8}$/i.test(prefix)) value = Number.parseInt(prefix, 16)
  if (!Number.isSafeInteger(value)) return null
  const userId = String(value)
  return /^\d{5,20}$/.test(userId) ? userId : null
}
export async function collectMessageThreads(
  page: WorkerPage,
  count: number,
): Promise<{
  threads: WeiboMessageThreadSummary[]
  complete: boolean
  degradedReason?: string | undefined
}> {
  try {
    await gotoMessagePage(page, 'https://m.weibo.cn/message')
  } catch (error) {
    if (isMessagePageEmptyResponse(error))
      return {
        threads: [],
        complete: false,
        degradedReason: 'upstream_message_page_empty_response',
      }
    throw error
  }
  await page
    .waitForFunction(
      () =>
        document.querySelectorAll('.lite-msg-list').length >= 4 ||
        /暂无|出错|重试/.test(document.body.innerText || ''),
      null,
      { timeout: 15_000 },
    )
    .catch(() => {})
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const before = await page.locator('.lite-msg-list').count()
    if (Math.max(0, before - 4) >= count) break
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    await page.waitForTimeout(900)
    const after = await page.locator('.lite-msg-list').count()
    if (after === before) break
  }
  await assertNoChallenge(page)
  const raw = await page.locator('.lite-msg-list').evaluateAll((rows) =>
    rows.slice(4).map((row) => {
      const name = row.querySelector('h3.m-text-cut')
      const preview = row.querySelector('.m-box-col.m-box-dir .m-text-box h4.m-text-cut')
      const date = row.querySelector('.box-right h4.m-text-cut')
      const badge = row.querySelector('.m-bubble-red')
      const image = row.querySelector('img')
      return {
        userName: (name?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 128),
        lastMessage: (preview?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 5000),
        lastMessageAt: (date?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 128),
        unreadCount: Number.parseInt((badge?.textContent || '0').trim(), 10) || 0,
        avatar: image?.src || '',
      }
    }),
  )
  const threads: WeiboMessageThreadSummary[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const userId = avatarUserId(item.avatar)
    if (!userId || !item.userName || seen.has(userId)) continue
    seen.add(userId)
    const stable = {
      userId,
      userName: item.userName,
      lastMessage: item.lastMessage,
      lastMessageAt: item.lastMessageAt,
      unreadCount: item.unreadCount,
    }
    threads.push({
      userId,
      userName: item.userName,
      profileUrl: `https://weibo.com/u/${userId}`,
      lastMessage: item.lastMessage,
      ...(item.lastMessageAt ? { lastMessageAt: item.lastMessageAt } : {}),
      unreadCount: item.unreadCount,
      url: `https://m.weibo.cn/message/chat?uid=${userId}`,
      contentDigest: digest(stable),
    })
    if (threads.length >= count) break
  }
  const text = await bodyText(page)
  return { threads, complete: /暂无私信|暂无消息|没有更多/.test(text) && threads.length <= count }
}
export async function projectMessageThread(
  page: WorkerPage,
  userId: string,
  selfId: string | null,
  count: number,
): Promise<{
  messages: WeiboProjectedMessage[]
  complete: boolean
  degradedReason?: string | undefined
}> {
  const raw = await page.evaluate(() => {
    let createdAt = ''
    const messages: Array<{ mine: boolean; text: string; createdAt: string; senderName: string }> =
      []
    for (const element of document.querySelectorAll('.lite-bubble-time,.lite-bubble-list')) {
      if (element.classList.contains('lite-bubble-time')) {
        createdAt = (element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 128)
        continue
      }
      const bubble = element.querySelector('.bubble-box')
      let text = (bubble?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 5000)
      if (!text) text = bubble?.querySelector('img') ? '[图片]' : '[非文本消息]'
      const sender = element.querySelector('h4')
      messages.push({
        mine: element.classList.contains('bubble-r'),
        text,
        createdAt,
        senderName: (sender?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 128),
      })
    }
    return { messages, hasEarlier: /更早前的私信/.test(document.body.innerText || '') }
  })
  const occurrences = new Map<string, number>()
  const projected = raw.messages.map((message) => {
    const senderId = message.mine ? selfId : userId
    const stable = {
      userId,
      senderId,
      text: cleanText(message.text, 5000),
      createdAt: message.createdAt || '',
      mine: message.mine,
    }
    const contentDigest = digest(stable)
    const occurrence = (occurrences.get(contentDigest) || 0) + 1
    occurrences.set(contentDigest, occurrence)
    return {
      id: digest({ contentDigest, occurrence }),
      userId,
      senderId,
      ...(message.senderName ? { senderName: message.senderName } : {}),
      text: stable.text,
      ...(message.createdAt ? { createdAt: message.createdAt } : {}),
      mine: message.mine,
      contentDigest,
    }
  })
  const limit = Math.min(count, 50)
  return {
    messages: projected.slice(Math.max(0, projected.length - limit)),
    complete: !raw.hasEarlier && projected.length <= limit,
  }
}
export async function collectMessageThread(
  page: WorkerPage,
  userId: string,
  selfId: string | null,
  count: number,
): Promise<{
  messages: WeiboProjectedMessage[]
  complete: boolean
  degradedReason?: string | undefined
}> {
  await gotoMessagePage(page, `https://m.weibo.cn/message/chat?uid=${userId}`)
  await page
    .waitForFunction(
      () =>
        document.querySelector('.chat-page-wrap') ||
        /暂无|出错|重试/.test(document.body.innerText || ''),
      null,
      { timeout: 15_000 },
    )
    .catch(() => {})
  const current = new URL(page.url())
  if (current.pathname !== '/message/chat' || current.searchParams.get('uid') !== userId)
    throw new Error('message')
  await assertNoChallenge(page)
  return projectMessageThread(page, userId, selfId, count)
}
export async function prepareMessageComposer(
  page: WorkerPage,
  userId: string,
  text: string,
): Promise<{ send: WorkerLocator; recipient: string }> {
  await gotoMessagePage(page, `https://m.weibo.cn/message/chat?uid=${userId}`)
  const current = new URL(page.url())
  if (current.pathname !== '/message/chat' || current.searchParams.get('uid') !== userId)
    throw new Error('message')
  await assertNoChallenge(page)
  let textarea = await uniqueVisible(page.locator('.lite-page-editor textarea:not(.shadow)'))
  if (!textarea) {
    const trigger = await uniqueVisible(page.locator('.lite-page-editor .main-text'))
    if (!trigger) throw new Error('message-composer')
    await trigger.click({ timeout: 10_000 })
    textarea = await uniqueVisible(page.locator('.lite-page-editor textarea:not(.shadow)'))
  }
  if (!textarea) throw new Error('message-composer')
  await textarea.fill(text)
  await page.waitForTimeout(150)
  const send = await uniqueVisible(page.locator('.lite-page-editor button.btn-send'))
  if (!send || (await send.evaluate((element) => element.classList.contains('disable'))))
    throw new Error('message-composer')
  const recipient = cleanText(
    await page
      .locator('.lite-topbar .nav-main')
      .first()
      .innerText()
      .catch(() => ''),
    128,
  )
  return { send, recipient }
}
export async function actionRead(page: WorkerPage, input: WeiboActionInput): Promise<unknown> {
  const params = (input.params || {}) as WeiboActionParams
  const selfId = ['search_posts', 'search_users'].includes(input.actionId)
    ? null
    : await ensureSelfId(page)
  if (input.actionId === 'get_self') {
    await gotoAuthenticated(page, `https://weibo.com/u/${selfId}`)
    return { user: await projectUser(page, selfId, selfId) }
  }
  if (input.actionId === 'get_user') {
    await gotoAuthenticated(page, `https://weibo.com/u/${params.userId}`)
    return { user: await projectUser(page, params.userId, selfId) }
  }
  if (input.actionId === 'list_home_posts') {
    await gotoAuthenticated(page, 'https://weibo.com/')
    return { posts: await collectPosts(page, selfId, params.count || 10) }
  }
  if (input.actionId === 'list_user_posts') {
    await gotoAuthenticated(page, `https://weibo.com/u/${params.userId}`)
    return { posts: await collectPosts(page, selfId, params.count || 10) }
  }
  if (input.actionId === 'get_post') {
    await gotoAuthenticated(page, `https://weibo.com/${params.userId}/${params.postId}`)
    const card = await awaitPostCard(page, params.userId, params.postId)
    if (!card || !(await card.count())) throw new Error('post')
    const post = await projectPost(card, selfId, params.userId, params.postId)
    if (post.id !== params.postId || post.userId !== params.userId) throw new Error('post')
    return { post }
  }
  if (input.actionId === 'list_comments') {
    await gotoAuthenticated(page, `https://weibo.com/${params.userId}/${params.postId}`)
    const card = await awaitPostCard(page, params.userId, params.postId)
    if (!card || !(await card.count())) throw new Error('post')
    const post = await projectPost(card, selfId, params.userId, params.postId)
    if (post.id !== params.postId || post.userId !== params.userId) throw new Error('post')
    const collection = await collectCommentEntries(page, params.postId, selfId)
    const limit = Math.min(params.count || 20, 50)
    const comments = collection.entries.slice(0, limit).map((entry) => entry.comment)
    const complete =
      !collection.truncated &&
      collection.collisions === 0 &&
      collection.projectedNodes === collection.totalNodes &&
      collection.entries.length <= limit &&
      post.commentCount <= collection.entries.length
    return { comments, complete }
  }
  if (input.actionId === 'search_posts') {
    const count = params.count || 10
    try {
      await gotoAuthenticated(
        page,
        `https://s.weibo.com/weibo?q=${encodeURIComponent(params.keyword)}`,
      )
      const posts = await collectPosts(page, '', count)
      if (posts.length > 0)
        return {
          posts: posts.map(({ owned: _owned, ...post }) => ({ ...post, detailAvailable: true })),
        }
    } catch {
      /* best-effort */
    }
    await gotoAuthenticated(
      page,
      `https://m.weibo.cn/search?containerid=${encodeURIComponent(`100103type=1&q=${params.keyword}`)}`,
    )
    return { posts: await collectMobileSearchPosts(page, null, count) }
  }
  if (input.actionId === 'get_unread_counts') return unreadCounts(page)
  if (input.actionId === 'list_message_threads')
    return collectMessageThreads(page, Math.min(params.count || 20, 50))
  if (input.actionId === 'get_message_thread') {
    try {
      return await collectMessageThread(
        page,
        params.userId,
        selfId,
        Math.min(params.count || 20, 50),
      )
    } catch (error) {
      if (isMessagePageEmptyResponse(error))
        return {
          messages: [],
          complete: false,
          degradedReason: 'upstream_message_page_empty_response',
        }
      throw error
    }
  }
  if (input.actionId === 'list_notifications') {
    const limit = Math.min(params.count || 20, 50)
    if (params.category === 'followers') {
      await gotoAuthenticated(page, `https://weibo.com/u/page/follow/${selfId}?relate=fans`)
      const listed = await collectUsers(page, selfId, limit)
      return {
        notifications: listed.users.map((user) => {
          const stable = {
            category: 'followers',
            actorId: user.id,
            text: `${user.name} 关注了你`,
            url: user.profileUrl,
          }
          return {
            id: digest(stable),
            category: 'followers',
            actor: user,
            text: stable.text,
            url: user.profileUrl,
            contentDigest: digest(stable),
          }
        }),
        complete: listed.complete,
      }
    }
    const paths: Record<string, string> = {
      mentions: '/at/weibo',
      comments: '/comment/inbox',
      likes: '/like/inbox',
    }
    await gotoAuthenticated(page, `https://weibo.com${paths[params.category] || ''}`)
    return collectNotifications(page, params.category, limit)
  }
  if (input.actionId === 'list_followers' || input.actionId === 'list_following') {
    const userId = params.userId || selfId
    const suffix = input.actionId === 'list_followers' ? '?relate=fans' : ''
    await gotoAuthenticated(page, `https://weibo.com/u/page/follow/${userId}${suffix}`)
    return collectUsers(page, selfId, Math.min(params.count || 20, 50))
  }
  if (input.actionId === 'search_users') {
    await gotoAuthenticated(
      page,
      `https://s.weibo.com/user?q=${encodeURIComponent(params.keyword)}`,
    )
    return collectUsers(page, '', Math.min(params.count || 10, 20))
  }
  if (input.actionId === 'list_favorites' || input.actionId === 'list_liked_posts') {
    const segment = input.actionId === 'list_favorites' ? 'fav' : 'like'
    const limit = Math.min(params.count || 10, 20)
    await gotoAuthenticated(page, `https://weibo.com/u/page/${segment}/${selfId}`)
    const posts = await collectPosts(page, selfId, limit)
    const marked = posts.map((post) =>
      input.actionId === 'list_favorites' ? { ...post, favorited: true } : { ...post, liked: true },
    )
    const text = await bodyText(page)
    return {
      posts: marked,
      complete:
        /暂无数据|暂无内容|没有更多内容了|没有更多了/.test(text) &&
        !/更多内容请至客户端查看/.test(text) &&
        marked.length <= limit,
    }
  }
  if (input.actionId === 'list_hot_searches')
    return hotSearches(page, Math.min(params.count || 10, 50))
  throw new Error('action')
}
export async function awaitDispatch(): Promise<void> {
  writeFrame({ event: 'prepared' })
  const command = await readFrame()
  if (Object.keys(command).sort().join('\0') !== 'event' || command.event !== 'dispatch')
    throw new Error('dispatch')
}
export function sameSnapshot(
  current: WeiboProjectedPost,
  snapshot?: WeiboEditSnapshot | null,
): boolean {
  return (
    !!snapshot &&
    snapshot.owned === true &&
    current.owned === true &&
    current.contentDigest === snapshot.expectedDigest
  )
}
export function sameCommentDeleteSnapshot(
  comment: WeiboProjectedComment,
  post: WeiboProjectedPost,
  snapshot?: WeiboDeleteSnapshot | null,
): boolean {
  if (!snapshot || comment.contentDigest !== snapshot.expectedDigest) return false
  if (snapshot.targetKind === 'own_comment') return comment.owned === true
  return (
    snapshot.targetKind === 'received_on_own_post' &&
    comment.owned === false &&
    post.owned === true &&
    post.contentDigest === snapshot.postExpectedDigest
  )
}
export async function exactMenuItem(
  page: WorkerQueryRoot | null | undefined,
  text: string,
): Promise<WorkerLocator | null> {
  if (!page || typeof page.locator !== 'function') return null
  const candidates = page.locator('[role="button"],button,[role="menuitem"]')
  const matches: WorkerLocator[] = []
  const total = Math.min(await candidates.count(), 200)
  for (let index = 0; index < total; index += 1) {
    const candidate = candidates.nth(index)
    if (!(await visible(candidate))) continue
    const ownText = cleanText(await candidate.innerText().catch(() => ''), 100)
    const exactDescendant = await candidate
      .getByText(text, { exact: true })
      .count()
      .catch(() => 0)
    const popItem = await candidate
      .evaluate((element) => element.classList.contains('woo-pop-item-main'))
      .catch(() => false)
    if (ownText === text || (popItem && exactDescendant > 0)) matches.push(candidate)
  }
  return matches.length === 1 ? matches[0] || null : null
}
export async function clickMoreForCard(card: WorkerLocator): Promise<void> {
  const more = card.locator('.woo-pop-wrap').first()
  if (!(await visible(more))) throw new Error('menu')
  await more.click({ timeout: 10_000 })
}
export async function inspectFavoriteState(
  page: WorkerPage,
  card: WorkerLocator,
): Promise<{ favorited: boolean; item: WorkerLocator }> {
  await clickMoreForCard(card)
  const add = await exactMenuItem(page, '收藏')
  const remove = await exactMenuItem(page, '取消收藏')
  const item = remove || add
  if (!!add === !!remove || !item) throw new Error('favorite')
  return { favorited: !!remove, item }
}
export async function confirmDialog(page: WorkerPage, labels: string[]): Promise<void> {
  for (const label of labels) {
    const button = await exactMenuItem(page, label)
    if (button) {
      await button.click({ timeout: 10_000 })
      return
    }
  }
  throw new Error('confirm')
}
export async function publishComposerViaCookieApi(
  page: WorkerPage | null | undefined,
  text: string,
  files: WorkerUploadFile[],
  selfId: string,
): Promise<WeiboCookieApiResult> {
  if (!page || typeof page.evaluate !== 'function' || !Array.isArray(files) || !files.length)
    return { published: false, attempted: false }
  const encoded = files.map((file) => ({
    name: String(file?.name || 'image.png').slice(0, 128),
    mimeType: String(file?.mimeType || 'image/jpeg'),
    base64: file.buffer.toString('base64'),
  }))
  let xsrf = ''
  let context: WorkerBrowserContext | null = null
  try {
    context = typeof page.context === 'function' ? page.context() : null
    const cookies = context && typeof context.cookies === 'function' ? await context.cookies() : []
    for (const cookie of Array.isArray(cookies) ? cookies : []) {
      if (cookie && cookie.name === 'XSRF-TOKEN' && cookie.value) {
        xsrf = String(cookie.value)
        break
      }
    }
  } catch {
    context = null
  }
  const payload = { text: String(text || ''), files: encoded, selfId: String(selfId || ''), xsrf }
  if (!context || typeof context.newPage !== 'function')
    return {
      published: false,
      attempted: false,
      via: 'picupload-origin',
      reason: 'nocontext',
      pids: [],
    }
  let uploaded: { pids: string[]; via: string; reason: string; status: number } = {
    pids: [],
    via: 'picupload-origin',
    reason: 'throw',
    status: 0,
  }
  try {
    uploaded = await page.evaluate(async (input) => {
      const bytesOf = (item: { base64: string }): Uint8Array<ArrayBuffer> => {
        const binary = atob(item.base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        return bytes
      }
      const parseJson = (raw: string): WeiboParsedApiJson | null => {
        const text = String(raw || '')
        const start = text.indexOf('{')
        if (start < 0) return null
        try {
          return JSON.parse(text.slice(start)) as WeiboParsedApiJson
        } catch {
          return null
        }
      }
      const pidOf = (parsed: WeiboParsedApiJson | null): string => {
        if (!parsed || typeof parsed !== 'object') return ''
        const pic = parsed.pic && typeof parsed.pic === 'object' ? parsed.pic : null
        const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : null
        const pic1 = data?.pics?.pic_1 ? data.pics.pic_1 : null
        const pid = String(
          parsed.pic_id ||
            parsed.picid ||
            parsed.pid ||
            (pic && (pic.pid || pic.pic_id)) ||
            (pic1 && (pic1.pid || pic1.pic_id)) ||
            (data && (data.pic_id || data.picid || data.pid)) ||
            '',
        )
        return /^[A-Za-z0-9._-]{8,128}$/.test(pid) ? pid : ''
      }
      const pids: string[] = []
      let status = 0
      const query = `data=1&p=1&url=${encodeURIComponent(`weibo.com/u/${input.selfId}`)}&markpos=1&logo=1&nick=0&marks=0&app=miniblog&s=json&file_source=1`
      const paths = [
        `https://picupload.weibo.com/interface/pic_upload.php?${query}`,
        `https://picupload.weibo.com/interface/upload.php?${query}`,
      ]
      for (let fileIdx = 0; fileIdx < 18; fileIdx += 1) {
        const file = input.files[fileIdx]
        if (!file) break
        const blob = new Blob([bytesOf(file)], { type: file.mimeType })
        let pid = ''
        try {
          const form = new FormData()
          form.append('pic1', blob, file.name)
          // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- bounded to max 18 Weibo media attachments
          const posted = await fetch(
            'https://picupload.weibo.com/interface/pic_upload.php?app=miniblog&s=json&data=1',
            { method: 'POST', credentials: 'include', body: form },
          )
          status = posted.status
          pid = pidOf(parseJson(await posted.text()))
        } catch {
          /* best-effort */
        }
        for (let pathIdx = 0; pathIdx < 2; pathIdx += 1) {
          const path = paths[pathIdx]
          if (!path || pid) break
          try {
            // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- bounded to max 18 Weibo media attachments x 2 fallback paths
            const posted = await fetch(path, { method: 'POST', credentials: 'include', body: blob })
            status = posted.status
            pid = pidOf(parseJson(await posted.text()))
          } catch {
            /* best-effort */
          }
        }
        if (!pid) return { pids: pids.slice(), via: 'picupload-origin', reason: 'upload', status }
        pids.push(pid)
      }
      return { pids, via: 'picupload-origin', reason: '', status }
    }, payload)
    if (!(uploaded && Array.isArray(uploaded.pids)))
      uploaded = { pids: [], via: 'picupload-origin', reason: 'throw', status: 0 }
  } catch {
    uploaded = { pids: [], via: 'picupload-origin', reason: 'throw', status: 0 }
  }
  const desktop: WeiboCookieApiResult = await (async (): Promise<WeiboCookieApiResult> => {
    if (!(uploaded && Array.isArray(uploaded.pids) && uploaded.pids.length === files.length)) {
      return {
        published: false,
        attempted: false,
        via: uploaded?.via || 'picupload-origin',
        reason: uploaded?.reason || 'upload',
        pids: uploaded?.pids || [],
        status: uploaded?.status || 0,
      }
    }
    try {
      return await page.evaluate(
        async (input): Promise<WeiboCookieApiResult> => {
          const cookieMap: Record<string, string> = {}
          for (const part of String(document.cookie || '').split(';')) {
            const index = part.indexOf('=')
            if (index <= 0) continue
            cookieMap[part.slice(0, index).trim()] = decodeURIComponent(
              part.slice(index + 1).trim(),
            )
          }
          const xsrf = input.xsrf || cookieMap['XSRF-TOKEN'] || ''
          const parseJson = (raw: string): WeiboParsedApiJson | null => {
            const text = String(raw || '')
            const start = text.indexOf('{')
            if (start < 0) return null
            try {
              return JSON.parse(text.slice(start)) as WeiboParsedApiJson
            } catch {
              return null
            }
          }
          const publishedId = (parsed: WeiboParsedApiJson | null): string => {
            if (!parsed || typeof parsed !== 'object') return ''
            const ok =
              parsed.ok === 1 ||
              parsed.ok === true ||
              parsed.code === 100000 ||
              parsed.code === '100000'
            if (!ok) return ''
            const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed
            return String(data.idstr || data.mblogid || data.id || data.mid || 'ok')
          }
          const pids = input.pids
          const body = new URLSearchParams()
          body.set('content', input.text)
          body.set('visible', '0')
          body.set('pic_id', pids.join(','))
          const headers: Record<string, string> = {
            Accept: 'application/json, text/plain, */*',
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-Requested-With': 'XMLHttpRequest',
          }
          // One header only: duplicate case-variants get merged into "token, token"
          // by fetch, and weibo answers 403 "invalid csrf token".
          if (xsrf) headers['x-xsrf-token'] = xsrf
          let updated: Response
          try {
            updated = await fetch('https://weibo.com/ajax/statuses/update', {
              method: 'POST',
              credentials: 'include',
              headers,
              body: body.toString(),
            })
          } catch {
            return { published: false, attempted: true, via: 'ajax', pids, reason: 'throw' }
          }
          let raw = ''
          try {
            raw = await updated.text()
          } catch {
            return {
              published: false,
              attempted: true,
              via: 'ajax',
              pids,
              status: updated.status,
              reason: 'throw',
            }
          }
          const status = updated.status
          const parsed = parseJson(raw)
          const id = publishedId(parsed)
          if (id) return { published: true, attempted: true, via: 'ajax', pids, id, status }
          const rejected = parsed && (parsed.ok === 0 || parsed.ok === false)
          if (status >= 200 && status < 300 && !rejected && !parsed)
            return {
              published: false,
              attempted: true,
              via: 'ajax',
              pids,
              status,
              reason: 'opaque',
            }
          return {
            published: false,
            attempted: false,
            via: 'ajax',
            pids,
            status,
            reason: rejected ? 'rejected' : 'http',
          }
        },
        { text: payload.text, pids: uploaded.pids, xsrf: payload.xsrf },
      )
    } catch {
      return {
        published: false,
        attempted: false,
        via: 'ajax',
        pids: uploaded.pids,
        reason: 'throw',
      }
    }
  })()
  if (
    desktop &&
    desktop.published === true &&
    Array.isArray(desktop.pids) &&
    desktop.pids.length === files.length
  )
    return desktop
  if (desktop && desktop.attempted === true) return desktop
  // ajax/update may already have been sent with attempted=false. A throw from
  // newPage() used to reject the helper, which the caller treated as a miss
  // and opened the DOM composer — a possible double post.
  let mobile: WorkerPage | undefined
  try {
    mobile = await context.newPage()
  } catch {
    return desktop
  }
  try {
    await mobile.goto('https://m.weibo.cn/', { waitUntil: 'domcontentloaded', timeout: 30_000 })
    let fromMobile: WeiboCookieApiResult | null = null
    try {
      fromMobile = await mobile.evaluate(async (input): Promise<WeiboCookieApiResult> => {
        const bytesOf = (item: { base64: string }): Uint8Array<ArrayBuffer> => {
          const binary = atob(item.base64)
          const bytes = new Uint8Array(binary.length)
          for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
          return bytes
        }
        const parseJson = (raw: string): WeiboParsedApiJson | null => {
          const text = String(raw || '')
          const start = text.indexOf('{')
          if (start < 0) return null
          try {
            return JSON.parse(text.slice(start)) as WeiboParsedApiJson
          } catch {
            return null
          }
        }
        const pidOf = (parsed: WeiboParsedApiJson | null): string => {
          if (!parsed || typeof parsed !== 'object') return ''
          return String(parsed.pic_id || parsed.picid || parsed.pid || '')
        }
        let st = ''
        try {
          const config = parseJson(
            await (await fetch('https://m.weibo.cn/api/config', { credentials: 'include' })).text(),
          )
          st = String(config?.data?.st || '')
        } catch {
          return { published: false, attempted: false, via: 'm', pids: [], reason: 'config' }
        }
        if (!st) return { published: false, attempted: false, via: 'm', pids: [] }
        const pids: string[] = []
        try {
          for (const file of input.files.slice(0, 18)) {
            const form = new FormData()
            form.append('type', 'json')
            form.append('st', st)
            form.append('pic', new Blob([bytesOf(file)], { type: file.mimeType }), file.name)
            // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- bounded to max 18 Weibo media attachments
            const uploaded = await fetch('https://m.weibo.cn/api/statuses/uploadPic', {
              method: 'POST',
              credentials: 'include',
              headers: { 'x-xsrf-token': st, 'x-requested-with': 'XMLHttpRequest' },
              body: form,
            })
            const pid = pidOf(parseJson(await uploaded.text()))
            if (!/^[A-Za-z0-9._-]{8,128}$/.test(pid))
              return { published: false, attempted: false, via: 'm-upload', pids: pids.slice(), st }
            pids.push(pid)
          }
        } catch {
          return { published: false, attempted: false, via: 'm-upload', pids: pids.slice(), st }
        }
        return { published: false, attempted: false, via: 'm-upload', pids, st }
      }, payload)
    } catch {
      fromMobile = null
    }
    const mobilePids = fromMobile && Array.isArray(fromMobile.pids) ? fromMobile.pids.slice() : []
    const mobileSt = fromMobile && typeof fromMobile.st === 'string' ? fromMobile.st : ''
    // Full pid set: update is eligible. Persist pids outside evaluate so a
    // later transport/Playwright throw cannot fall back to the desktop miss.
    if (mobilePids.length === files.length) {
      try {
        const updated = await mobile.evaluate(
          async (input): Promise<WeiboCookieApiResult> => {
            const parseJson = (raw: string): WeiboParsedApiJson | null => {
              const text = String(raw || '')
              const start = text.indexOf('{')
              if (start < 0) return null
              try {
                return JSON.parse(text.slice(start)) as WeiboParsedApiJson
              } catch {
                return null
              }
            }
            const publishedId = (parsed: WeiboParsedApiJson | null): string => {
              if (!parsed || typeof parsed !== 'object') return ''
              if (!(parsed.ok === 1 || parsed.ok === true)) return ''
              const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed
              return String(data.id || data.idstr || data.mid || 'ok')
            }
            const pids = Array.isArray(input.pids) ? input.pids : []
            const body = new URLSearchParams()
            body.set('content', input.text)
            body.set('st', input.st)
            body.set('picId', pids.join(','))
            let posted: Response
            try {
              posted = await fetch('https://m.weibo.cn/api/statuses/update', {
                method: 'POST',
                credentials: 'include',
                headers: {
                  Accept: 'application/json, text/plain, */*',
                  'Content-Type': 'application/x-www-form-urlencoded',
                  'x-xsrf-token': input.st,
                  'x-requested-with': 'XMLHttpRequest',
                },
                body: body.toString(),
              })
            } catch {
              return { published: false, attempted: true, via: 'm', pids, reason: 'throw' }
            }
            let raw = ''
            try {
              raw = await posted.text()
            } catch {
              return {
                published: false,
                attempted: true,
                via: 'm',
                pids,
                status: posted.status,
                reason: 'throw',
              }
            }
            const status = posted.status
            const parsed = parseJson(raw)
            const id = publishedId(parsed)
            if (id) return { published: true, attempted: true, via: 'm', pids, id, status }
            const rejected = parsed && (parsed.ok === 0 || parsed.ok === false)
            if (status >= 200 && status < 300 && !rejected && !parsed)
              return { published: false, attempted: true, via: 'm', pids, status, reason: 'opaque' }
            return {
              published: false,
              attempted: false,
              via: 'm',
              pids,
              status,
              reason: rejected ? 'rejected' : 'http',
            }
          },
          { text: payload.text, pids: mobilePids, st: mobileSt },
        )
        if (updated && typeof updated === 'object') {
          if (!Array.isArray(updated.pids) || updated.pids.length !== files.length)
            updated.pids = mobilePids
          return updated
        }
      } catch {
        return { published: false, attempted: true, via: 'm', pids: mobilePids, reason: 'throw' }
      }
      return { published: false, attempted: true, via: 'm', pids: mobilePids, reason: 'throw' }
    }
    if (
      fromMobile &&
      typeof fromMobile === 'object' &&
      (fromMobile.published === true || fromMobile.attempted === true || fromMobile.status)
    )
      return fromMobile
    return desktop
  } catch {
    return desktop
  } finally {
    if (mobile) await mobile.close().catch(() => {})
  }
}
export async function newestOwnPost(
  page: WorkerPage,
  selfId: string,
  text: string,
  beforeIds: ReadonlySet<string>,
): Promise<WeiboProjectedPost | null> {
  await gotoAuthenticated(page, `https://weibo.com/u/${selfId}`)
  const posts = await collectPosts(page, selfId, 10)
  const matches = posts.filter(
    (post) => post.owned && !beforeIds.has(post.id) && post.text === cleanText(text, 20000),
  )
  return matches.length === 1 ? matches[0] || null : null
}
export async function awaitNewestOwnPost(
  page: WorkerPage,
  selfId: string,
  text: string,
  beforeIds: ReadonlySet<string>,
): Promise<WeiboProjectedPost | null> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const post = await newestOwnPost(page, selfId, text, beforeIds)
    if (post) return post
    if (attempt < 7) await page.waitForTimeout(750)
  }
  return null
}
export async function composerScope(
  editor: WorkerLocator | null | undefined,
): Promise<WorkerLocator | null> {
  if (!editor || typeof editor.locator !== 'function') return null
  const queries = [
    'xpath=ancestor::*[.//*[(self::button or @role="button" or @role="menuitem")][normalize-space()="发送"]][1]',
    'xpath=ancestor::*[.//*[(self::button or @role="button" or @role="menuitem")][normalize-space()="图片"]][1]',
    'xpath=ancestor::*[.//*[@title="图片" or @aria-label="图片" or contains(@class,"woo-font--image") or contains(@class,"woo-font--pic") or contains(@class,"woo-font--picture")]][1]',
  ]
  for (const query of queries) {
    const scope = editor.locator(query)
    if ((await scope.count()) === 1) return scope
  }
  const fileScope = editor.locator('xpath=ancestor::*[.//input[@type="file"]][1]')
  if ((await fileScope.count()) === 1) {
    const tag = String(
      await fileScope.evaluate((el) => el?.tagName || '').catch(() => ''),
    ).toUpperCase()
    if (tag && tag !== 'HTML' && tag !== 'BODY' && tag !== 'MAIN') return fileScope
  }
  const parent = editor.locator('xpath=ancestor::*[4]')
  if ((await parent.count()) === 1) return parent
  return editor
}
export function wrapFileInput(input: WorkerLocator): WeiboChooserLike {
  return {
    setFiles: async (files: WorkerUploadFile[]) => input.setInputFiles(files),
    element: () => input,
  }
}
export async function countImageFileInputs(
  scope: WorkerQueryRoot | null | undefined,
): Promise<{ total: number; image: number; attached: number }> {
  const result = { total: 0, image: 0, attached: 0 }
  if (!scope || typeof scope.locator !== 'function') return result
  const nodes = scope.locator('input[type="file"]')
  if (!nodes || typeof nodes.count !== 'function' || typeof nodes.nth !== 'function') return result
  const total = Math.min(await nodes.count().catch(() => 0), 40)
  result.total = total
  for (let index = 0; index < total; index += 1) {
    const node = nodes.nth(index)
    const attached = await node
      .evaluate((element) => !!element && Boolean(element.isConnected))
      .catch(() => false)
    if (!attached) continue
    result.attached += 1
    const accept = String((await node.getAttribute('accept').catch(() => '')) || '')
    if (accept && !/image|\*/i.test(accept)) continue
    result.image += 1
  }
  return result
}
export async function uniqueImageFileInput(
  scope: WorkerQueryRoot | null | undefined,
): Promise<WorkerLocator | null> {
  if (!scope || typeof scope.locator !== 'function') return null
  const nodes = scope.locator('input[type="file"]')
  if (!nodes || typeof nodes.count !== 'function' || typeof nodes.nth !== 'function') return null
  const matches: WorkerLocator[] = []
  const total = Math.min(await nodes.count().catch(() => 0), 40)
  for (let index = 0; index < total; index += 1) {
    const node = nodes.nth(index)
    const attached = await node
      .evaluate((element) => !!element && Boolean(element.isConnected))
      .catch(() => false)
    if (!attached) continue
    const accept = String((await node.getAttribute('accept').catch(() => '')) || '')
    if (accept && !/image|\*/i.test(accept)) continue
    matches.push(node)
  }
  return matches.length === 1 ? matches[0] || null : null
}
export async function countVisibleLocator(
  root: WorkerQueryRoot | null | undefined,
  selector: string,
  limit = 20,
): Promise<number> {
  let hits = 0
  if (!root || typeof root.locator !== 'function' || !selector) return hits
  const nodes = root.locator(selector)
  if (!nodes || typeof nodes.count !== 'function' || typeof nodes.nth !== 'function') return hits
  const total = Math.min(await nodes.count().catch(() => 0), limit)
  for (let index = 0; index < total; index += 1) {
    if (await visible(nodes.nth(index))) hits += 1
  }
  return hits
}
export async function clickableImageTool(node: WorkerLocator): Promise<WorkerLocator> {
  const wrap = node.locator(
    'xpath=ancestor-or-self::*[self::button or @role="button" or @role="menuitem" or contains(concat(" ",normalize-space(@class)," ")," wbpro-iconbed ")][1]',
  )
  if ((await wrap.count()) === 1 && (await visible(wrap))) return wrap
  return node
}
export async function uniqueVisibleClickable(
  root: WorkerQueryRoot | null | undefined,
  selector: string,
): Promise<WorkerLocator | null> {
  if (!root || typeof root.locator !== 'function') return null
  const nodes = root.locator(selector)
  if (!nodes || typeof nodes.count !== 'function' || typeof nodes.nth !== 'function') return null
  const matches: WorkerLocator[] = []
  const total = Math.min(await nodes.count().catch(() => 0), 20)
  for (let index = 0; index < total; index += 1) {
    const node = nodes.nth(index)
    if (!(await visible(node))) continue
    matches.push(await clickableImageTool(node))
  }
  return matches.length === 1 ? matches[0] || null : null
}
export async function countPreviewNodes(
  scope: WorkerQueryRoot | null | undefined,
): Promise<number> {
  if (!scope || typeof scope.locator !== 'function') return 0
  const nodes = scope.locator(
    'img[src^="blob:"], img[src^="data:"], video, [class*="woo-picture"], [class*="wbpro-pic"], [class*="image-box"], [class*="pic-item"], [style*="blob:"]',
  )
  if (!nodes || typeof nodes.count !== 'function' || typeof nodes.nth !== 'function') return 0
  const total = Math.min(await nodes.count().catch(() => 0), 20)
  let hits = 0
  for (let index = 0; index < total; index += 1) {
    if (await visible(nodes.nth(index))) hits += 1
  }
  return hits
}
export function isComposerPreviewSrc(src: string): boolean {
  if (!src) return false
  if (/^(blob:|data:)/i.test(src)) return true
  if (/sinaimg\.cn/i.test(src) && !/avatar|\.50\/|\.180\//i.test(src)) return true
  return false
}
export async function countPreviewSignals(
  scope: WorkerQueryRoot | null | undefined,
  page: WorkerQueryRoot | null | undefined,
): Promise<{
  imgCount: number
  previewNodes: number
  canvasCount: number
  bgCount: number
  frameCount: number
  deleteHits: number
}> {
  const imgCount = await countVisibleImgs(scope)
  const previewNodes = await countPreviewNodes(scope)
  let canvasCount = 0
  let bgCount = 0
  let frameCount = 0
  try {
    const canvases = scope && typeof scope.locator === 'function' ? scope.locator('canvas') : null
    canvasCount = Math.min(
      canvases && typeof canvases.count === 'function' ? await canvases.count().catch(() => 0) : 0,
      12,
    )
  } catch {
    /* best-effort */
  }
  try {
    const styled =
      scope && typeof scope.locator === 'function' ? scope.locator('[style*="background"]') : null
    bgCount = Math.min(
      styled && typeof styled.count === 'function' ? await styled.count().catch(() => 0) : 0,
      12,
    )
  } catch {
    /* best-effort */
  }
  try {
    const frames = page && typeof page.locator === 'function' ? page.locator('iframe') : null
    frameCount = Math.min(
      frames && typeof frames.count === 'function' ? await frames.count().catch(() => 0) : 0,
      12,
    )
  } catch {
    /* best-effort */
  }
  const deleted = await exactMenuItem(scope, '删除')
  return { imgCount, previewNodes, canvasCount, bgCount, frameCount, deleteHits: deleted ? 1 : 0 }
}
export async function collectVisibleImageSrcs(
  scope: WorkerQueryRoot | null | undefined,
): Promise<string[]> {
  const srcs: string[] = []
  if (!scope || typeof scope.locator !== 'function') return srcs
  const nodes = scope.locator('img')
  if (!nodes || typeof nodes.count !== 'function' || typeof nodes.nth !== 'function') return srcs
  const total = Math.min(await nodes.count().catch(() => 0), 12)
  for (let index = 0; index < total; index += 1) {
    const node = nodes.nth(index)
    if (!(await node.isVisible().catch(() => false))) continue
    const src = String((await node.getAttribute('src').catch(() => '')) || '')
    if (src) srcs.push(src)
  }
  return srcs
}
export async function countVisibleImgs(scope: WorkerQueryRoot | null | undefined): Promise<number> {
  if (!scope || typeof scope.locator !== 'function') return 0
  const nodes = scope.locator('img')
  if (!nodes || typeof nodes.count !== 'function' || typeof nodes.nth !== 'function') return 0
  const total = Math.min(await nodes.count().catch(() => 0), 12)
  let visibleCount = 0
  for (let index = 0; index < total; index += 1) {
    if (
      await nodes
        .nth(index)
        .isVisible()
        .catch(() => false)
    )
      visibleCount += 1
  }
  return visibleCount
}
export async function awaitComposerCleared(
  page: WorkerPage,
  editor: WorkerLocator,
  timeout: number,
): Promise<boolean> {
  const deadline = Date.now() + timeout
  const attempts = Math.max(1, Math.ceil(timeout / 250))
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!(await readPostComposer(editor))) return true
    const remaining = deadline - Date.now()
    if (attempt < attempts - 1 && remaining > 0) {
      await page.waitForTimeout(Math.min(250, remaining))
    }
  }
  return false
}
export async function awaitComposerMediaReady(
  page: WorkerPage,
  editor: WorkerLocator | null | undefined,
  expectedNew: number,
  timeout: number,
  beforeSrcs?: string[],
  beforeCount?: number,
  beforeDelete?: boolean,
  beforeNodes?: number,
): Promise<void> {
  const scope: WorkerQueryRoot = (await composerScope(editor)) || page
  if (!scope || typeof scope.locator !== 'function') throw new Error('media-preview-timeout')
  const before = new Set<string>(Array.isArray(beforeSrcs) ? beforeSrcs : [])
  const baseCount =
    typeof beforeCount === 'number' && Number.isFinite(beforeCount) ? beforeCount : before.size
  const baseNodes =
    typeof beforeNodes === 'number' && Number.isFinite(beforeNodes) ? beforeNodes : 0
  const deadline = Date.now() + timeout
  const attempts = Math.max(1, Math.ceil(timeout / 250))
  let emittedChange = false
  const startSignals = await countPreviewSignals(scope, page)
  emitStep({
    step: 'media.preview.start',
    timeoutMs: timeout,
    imgCount: startSignals.imgCount,
    bgCount: startSignals.bgCount,
    canvasCount: startSignals.canvasCount,
    frameCount: startSignals.frameCount,
    deleteHits: startSignals.deleteHits,
  })
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (Date.now() >= deadline) break
    const added: string[] = []
    const seen = new Set<string>()
    for (const src of await collectVisibleImageSrcs(scope)) {
      if (before.has(src) || seen.has(src)) continue
      seen.add(src)
      added.push(src)
    }
    const imgs = await countVisibleImgs(scope)
    const deleted = await exactMenuItem(scope, '删除')
    const signals = await countPreviewSignals(scope, page)
    const addedPreview = added.filter((src) => isComposerPreviewSrc(src)).length
    const ready =
      addedPreview >= expectedNew ||
      added.length >= expectedNew ||
      imgs >= baseCount + expectedNew ||
      (!!deleted && !beforeDelete) ||
      signals.previewNodes >= baseNodes + expectedNew
    if (
      !emittedChange &&
      (added.length > 0 ||
        imgs !== startSignals.imgCount ||
        signals.previewNodes !== startSignals.previewNodes ||
        (!!deleted && !beforeDelete))
    ) {
      emittedChange = true
      emitStep({
        step: 'media.preview.change',
        addedSrcs: added.length,
        imgCount: signals.imgCount,
        bgCount: signals.bgCount,
        canvasCount: signals.canvasCount,
        frameCount: signals.frameCount,
        deleteHits: signals.deleteHits,
      })
    }
    if (ready) {
      emitStep({
        step: 'media.preview.ready',
        reason:
          addedPreview >= expectedNew || added.length >= expectedNew
            ? 'added-src'
            : imgs >= baseCount + expectedNew
              ? 'img-count'
              : !!deleted && !beforeDelete
                ? 'delete'
                : 'preview-node',
        addedSrcs: added.length,
        imgCount: imgs,
        deleteHits: deleted ? 1 : 0,
      })
      return
    }
    const remaining = deadline - Date.now()
    if (attempt < attempts - 1 && remaining > 0) {
      await page.waitForTimeout(Math.min(250, remaining))
    }
  }
  const timed = await countPreviewSignals(scope, page)
  emitStep({
    step: 'media.preview.timeout',
    reason: 'timeout',
    addedSrcs: 0,
    imgCount: timed.imgCount,
    bgCount: timed.bgCount,
    canvasCount: timed.canvasCount,
    frameCount: timed.frameCount,
    deleteHits: timed.deleteHits,
  })
  throw new Error('media-preview-timeout')
}
export function nodeDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}
export async function armFileChooser(
  page: WorkerPage | null | undefined,
  clickable: WorkerLocator | null | undefined,
  files?: WorkerUploadFile[],
): Promise<WeiboArmedChooser> {
  if (
    !page ||
    typeof page.waitForEvent !== 'function' ||
    !clickable ||
    typeof clickable.click !== 'function'
  ) {
    return { chooser: null, timedOut: false, attached: false, attachFailed: false }
  }
  let attached = false
  let attachFailed = false
  const chooserPromise = page
    .waitForEvent('filechooser', { timeout: 5_000 })
    .then(async (chooser) => {
      if (
        chooser &&
        Array.isArray(files) &&
        files.length > 0 &&
        typeof chooser.setFiles === 'function'
      ) {
        try {
          await chooser.setFiles(files)
          attached = true
        } catch {
          attachFailed = true
        }
      }
      return chooser || null
    })
    .catch(() => null)
  const clickPromise = clickable
    .click({ timeout: 5_000, force: true, noWaitAfter: true })
    .catch(() => null)
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<'__timeout__'>((resolve) => {
    timer = setTimeout(() => resolve('__timeout__'), 8_000)
  })
  try {
    const raced = await Promise.race([chooserPromise, timeoutPromise])
    if (raced === '__timeout__')
      return { chooser: null, timedOut: true, attached: false, attachFailed: false }
    if (raced) return { chooser: raced, timedOut: false, attached, attachFailed }
    await Promise.race([clickPromise, timeoutPromise])
    return { chooser: null, timedOut: false, attached: false, attachFailed: false }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
export async function awaitFileChooser(
  page: WorkerPage,
  clickable: WorkerLocator,
): Promise<WorkerFileChooser> {
  const armed = await armFileChooser(page, clickable)
  if (armed.timedOut) throw new Error('media-chooser')
  if (!armed.chooser) throw new Error('media-chooser')
  return armed.chooser
}
export async function uniqueExactText(
  root: WorkerQueryRoot | null | undefined,
  text: string,
): Promise<WorkerLocator | null> {
  if (!root || typeof root.locator !== 'function' || !text) return null
  const nodes = root.locator(`xpath=.//*[normalize-space()="${text}"]`)
  if (!nodes || typeof nodes.count !== 'function' || typeof nodes.nth !== 'function') return null
  const matches: WorkerLocator[] = []
  const total = Math.min(await nodes.count().catch(() => 0), 20)
  for (let index = 0; index < total; index += 1) {
    const node = nodes.nth(index)
    if (await visible(node)) matches.push(node)
  }
  return matches.length === 1 ? matches[0] || null : null
}
export async function nodeBox(node: WorkerLocator | null | undefined): Promise<WeiboBox | null> {
  if (!node || typeof node.evaluate !== 'function') return null
  return node
    .evaluate((el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return null
      const r = el.getBoundingClientRect()
      return { x: r.left, y: r.top, w: r.width, h: r.height }
    })
    .catch(() => null)
}
export function containsBox(
  outer: WeiboBox | null | undefined,
  inner: WeiboBox | null | undefined,
): boolean {
  if (!outer || !inner) return false
  return (
    outer.x <= inner.x + 0.5 &&
    outer.y <= inner.y + 0.5 &&
    outer.x + outer.w + 0.5 >= inner.x + inner.w &&
    outer.y + outer.h + 0.5 >= inner.y + inner.h &&
    outer.w * outer.h > inner.w * inner.h + 0.5
  )
}
export async function boxCenter(
  node: WorkerLocator | null | undefined,
): Promise<{ x: number; y: number } | null> {
  const box = await nodeBox(node)
  if (!box) return null
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 }
}
export async function controlIdentity(node: WorkerLocator | null | undefined): Promise<string> {
  if (!node || typeof node.evaluate !== 'function') return ''
  return String(
    await node
      .evaluate((el) => {
        if (!el) return ''
        const r = el.getBoundingClientRect()
        return [
          el.tagName,
          el.id || '',
          String(el.className || '').slice(0, 80),
          Math.round(r.left),
          Math.round(r.top),
          Math.round(r.width),
          Math.round(r.height),
        ].join('|')
      })
      .catch(() => ''),
  )
}
export async function clickableExactTextControls(
  root: WorkerQueryRoot | null | undefined,
  text: string,
): Promise<WorkerLocator[]> {
  if (!root || typeof root.locator !== 'function' || !text) return []
  const nodes = root.locator(`xpath=.//*[normalize-space()="${text}"]`)
  if (!nodes || typeof nodes.count !== 'function' || typeof nodes.nth !== 'function') return []
  const controls: WorkerLocator[] = []
  const seen = new Set<string>()
  const total = Math.min(await nodes.count().catch(() => 0), 20)
  for (let index = 0; index < total; index += 1) {
    const node = nodes.nth(index)
    if (!(await visible(node))) continue
    const control = await clickableImageTool(node)
    const id = await controlIdentity(control)
    if (!id || seen.has(id)) continue
    seen.add(id)
    controls.push(control)
  }
  const boxed: Array<{ control: WorkerLocator; box: WeiboBox | null }> = []
  for (const control of controls) boxed.push({ control, box: await nodeBox(control) })
  const collapsed: WorkerLocator[] = []
  for (const item of boxed) {
    if (!item.box) {
      collapsed.push(item.control)
      continue
    }
    const inside = boxed.some((other) => other !== item && containsBox(other.box, item.box))
    if (!inside) collapsed.push(item.control)
  }
  return collapsed
}
export async function uniqueOrNearestImageText(
  root: WorkerQueryRoot | null | undefined,
  input: WorkerLocator | null | undefined,
  text: string,
): Promise<WorkerLocator | null> {
  const controls = await clickableExactTextControls(root, text)
  if (controls.length === 1) return controls[0] || null
  if (controls.length === 0) return null
  if (!input || typeof input.evaluate !== 'function') return null
  const inputBox = await boxCenter(input)
  if (!inputBox) return null
  let best: WorkerLocator | null = null
  let bestDist = Number.POSITIVE_INFINITY
  for (const control of controls) {
    const box = await boxCenter(control)
    if (!box) continue
    const dist = Math.hypot(box.x - inputBox.x, box.y - inputBox.y)
    if (dist < bestDist) {
      bestDist = dist
      best = control
    }
  }
  return best
}
export async function exactTextNearInput(
  input: WorkerLocator | null | undefined,
  text: string,
): Promise<WorkerLocator | null> {
  if (!input || typeof input.locator !== 'function' || !text) return null
  for (let depth = 1; depth <= 8; depth += 1) {
    const ancestor = input.locator(`xpath=ancestor::*[${depth}]`)
    if ((await ancestor.count()) !== 1) continue
    const found = await uniqueExactText(ancestor, text)
    if (found) return found
  }
  return null
}
export async function smallVisibleAncestor(
  input: WorkerLocator | null | undefined,
): Promise<WorkerLocator | null> {
  if (!input || typeof input.locator !== 'function') return null
  for (let depth = 1; depth <= 5; depth += 1) {
    const node = input.locator(`xpath=ancestor::*[${depth}]`)
    if ((await node.count()) !== 1) continue
    if (!(await visible(node))) continue
    const box = await node
      .evaluate((el) => {
        const r = el.getBoundingClientRect()
        return { w: r.width, h: r.height }
      })
      .catch(() => null)
    if (box && box.w >= 8 && box.w <= 96 && box.h >= 8 && box.h <= 96) return node
  }
  return null
}
export async function clickableImageToolFromInput(
  input: WorkerLocator | null | undefined,
): Promise<WorkerLocator | null> {
  if (!input || typeof input.locator !== 'function') return null
  const queries = [
    'xpath=ancestor::label[1]',
    'xpath=ancestor::*[contains(concat(" ",normalize-space(@class)," ")," wbpro-iconbed ")][1]',
    'xpath=ancestor::*[@role="button" or self::button or @title="图片" or @aria-label="图片"][1]',
  ]
  for (const query of queries) {
    const node = input.locator(query)
    if ((await node.count()) === 1 && (await visible(node))) return node
  }
  return smallVisibleAncestor(input)
}
export async function imageToolControl(
  scope: WorkerQueryRoot,
  page: WorkerPage,
  scopedInput: WorkerLocator | null,
): Promise<WorkerLocator | null> {
  const labeled =
    (await exactMenuItem(scope, '图片')) ||
    (await uniqueOrNearestImageText(scope, scopedInput, '图片')) ||
    (await uniqueOrNearestImageText(scope, scopedInput, '相册')) ||
    (await exactTextNearInput(scopedInput, '图片')) ||
    (await exactTextNearInput(scopedInput, '相册')) ||
    (await uniqueExactText(scope, '图片')) ||
    (await uniqueExactText(scope, '相册'))
  if (labeled) return labeled
  for (const root of [scope, page]) {
    const titled = await uniqueVisibleClickable(root, '[title="图片"], [aria-label="图片"]')
    if (titled) return titled
    const icon = await uniqueVisibleClickable(
      root,
      'i.woo-font--image, i.woo-font--pic, i.woo-font--picture',
    )
    if (icon) return icon
  }
  const fromInput = await clickableImageToolFromInput(scopedInput)
  if (fromInput) return fromInput
  return (await exactMenuItem(page, '图片')) || (await uniqueExactText(page, '图片'))
}
export async function preparePostImageChooser(
  page: WorkerPage,
  editor: WorkerLocator,
  files: WorkerUploadFile[],
): Promise<{ chooser: WeiboChooserLike | null; attached: boolean }> {
  const scope: WorkerQueryRoot = (await composerScope(editor)) || page
  const scopedInput = await uniqueImageFileInput(scope)
  const image = await imageToolControl(scope, page, scopedInput)
  const beforeScope = await countImageFileInputs(scope)
  const beforePage = await countImageFileInputs(page)
  const imageTitleHits = await countVisibleLocator(scope, '[title="图片"], [aria-label="图片"]')
  const imageIconHits = await countVisibleLocator(
    scope,
    'i.woo-font--image, i.woo-font--pic, i.woo-font--picture',
  )
  const imageTextHits = await countVisibleLocator(scope, 'xpath=.//*[normalize-space()="图片"]')
  const imageControlHits = (await clickableExactTextControls(scope, '图片')).length
  const emitChooser = (branch: string): void => {
    emitStep({
      step: 'media.chooser',
      branch,
      hasImage: !!image,
      scopeInputs: beforeScope.total,
      scopeImageInputs: beforeScope.image,
      pageInputs: beforePage.total,
      pageImageInputs: beforePage.image,
      imageTitleHits,
      imageIconHits,
      imageTextHits,
      imageControlHits,
      hits: beforeScope.image,
      mediaCount: beforePage.image,
    })
  }
  const finishArmed = (
    branch: string,
    armed: WeiboArmedChooser,
  ): { chooser: WeiboChooserLike | null; attached: boolean } => {
    emitChooser(branch)
    if (armed.attachFailed) throw new Error('media-upload')
    return { chooser: armed.chooser, attached: !!armed.attached }
  }
  if (image) {
    const armed = await armFileChooser(page, image, files)
    if (armed.timedOut) {
      emitChooser('timeout')
      throw new Error('media-chooser')
    }
    if (armed.chooser) return finishArmed('native', armed)
    const local =
      (await exactMenuItem(scope, '本地上传')) ||
      (await exactMenuItem(page, '本地上传')) ||
      (await exactMenuItem(scope, '相册')) ||
      (await exactMenuItem(page, '相册'))
    if (local) {
      const localArmed = await armFileChooser(page, local, files)
      if (localArmed.timedOut) {
        emitChooser('timeout')
        throw new Error('media-chooser')
      }
      if (localArmed.chooser) return finishArmed('local', localArmed)
    }
    const appeared = await uniqueImageFileInput(scope)
    if (appeared) {
      emitChooser('appeared')
      return { chooser: wrapFileInput(appeared), attached: false }
    }
  }
  if (scopedInput) {
    emitChooser('existing')
    return { chooser: wrapFileInput(scopedInput), attached: false }
  }
  emitChooser('miss')
  throw new Error('media-chooser')
}
export async function provePostImageControl(
  page: WorkerPage,
  editor: WorkerLocator,
): Promise<boolean> {
  const scope: WorkerQueryRoot = (await composerScope(editor)) || page
  const scopedInput = await uniqueImageFileInput(scope)
  if (scopedInput) return true
  const image = await imageToolControl(scope, page, scopedInput)
  return !!image
}
export async function openLongTextComposer(page: WorkerPage): Promise<boolean> {
  const opener = await exactMenuItem(page, '长文')
  if (!opener) return false
  await opener.click({ timeout: 10_000 })
  return true
}
export async function postComposerEditor(
  page: WorkerPage,
  longText: boolean,
): Promise<WorkerLocator | null> {
  if (longText) {
    const editable = await uniqueVisible(page.locator('[contenteditable="true"]'))
    if (editable) return editable
  }
  const nodes = page.locator('textarea')
  if (nodes && typeof nodes.count === 'function' && typeof nodes.nth === 'function') {
    const matches: WorkerLocator[] = []
    const total = Math.min(await nodes.count(), 40)
    for (let index = 0; index < total; index += 1) {
      const node = nodes.nth(index)
      if (!(await visible(node))) continue
      const sendTool = node.locator(
        'xpath=ancestor::*[.//*[(self::button or @role="button" or @role="menuitem")][normalize-space()="发送"]][1]',
      )
      const imageTool = node.locator(
        'xpath=ancestor::*[.//*[(self::button or @role="button" or @role="menuitem")][normalize-space()="图片"] or .//*[@title="图片" or @aria-label="图片"]][1]',
      )
      if ((await sendTool.count()) === 1 || (await imageTool.count()) === 1) matches.push(node)
    }
    if (matches.length === 1) return matches[0] || null
  }
  return uniqueVisible(page.locator('textarea'))
}
export async function readPostComposer(editor: WorkerLocator): Promise<string> {
  const value = await editor.inputValue().catch(() => '')
  if (value) return cleanText(value, 20000)
  const inner =
    typeof editor.innerText === 'function' ? await editor.innerText().catch(() => '') : ''
  return cleanText(inner, 20000)
}
export async function provePostSendReady(
  send: WorkerLocator | null,
  timeout: number,
): Promise<void> {
  if (!send) throw new Error('send-button')
  await send.click({ trial: true, timeout })
}
export async function awaitPostSendReady(
  page: WorkerPage,
  timeout: number,
  editor?: WorkerLocator | null,
): Promise<WorkerLocator> {
  const deadline = Date.now() + timeout
  const attempts = Math.max(1, Math.ceil(timeout / 250))
  const scope: WorkerQueryRoot = (await composerScope(editor)) || page
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let remaining = deadline - Date.now()
    if (remaining <= 0) break
    const send = await exactMenuItem(scope, '发送')
    remaining = deadline - Date.now()
    if (send && remaining > 0) {
      try {
        await provePostSendReady(send, Math.min(250, remaining))
        return send
      } catch {
        /* best-effort */
      }
    }
    remaining = deadline - Date.now()
    if (attempt < attempts - 1 && remaining > 0) {
      await page.waitForTimeout(Math.min(250, remaining))
    }
  }
  throw new Error('send-button')
}
export async function activatePostSend(send: WorkerLocator): Promise<unknown> {
  await provePostSendReady(send, 10_000)
  try {
    await send.click({ timeout: 10_000, noWaitAfter: true })
    return null
  } catch (error) {
    return error
  }
}
export async function commentActionControl(
  root: WorkerLocator,
  kind: 'like' | 'reply' | 'delete',
): Promise<WorkerLocator | null> {
  await root.hover({ timeout: 10_000 })
  const nested = await root.evaluate((element) => element.classList.contains('item2'))
  const body = nested ? root.locator(':scope > .con2') : root.locator(':scope > .item1in .con1')
  if ((await body.count()) !== 1) return null
  if (kind === 'like') {
    const button = await uniqueVisible(body.locator('button.woo-like-main'))
    return button
  }
  const selector = kind === 'reply' ? 'i.woo-font--comment[title="评论"]' : 'i[title="删除"]'
  const icon = await uniqueVisible(body.locator(selector))
  if (!icon) return null
  const control = icon.locator(
    'xpath=ancestor::*[contains(concat(" ",normalize-space(@class)," ")," wbpro-iconbed ")][1]',
  )
  return (await control.count()) === 1 && (await visible(control)) ? control : null
}
export async function findNewOwnedComment(
  page: WorkerPage,
  postId: string,
  selfId: string,
  beforeIds: ReadonlySet<string>,
  text: string,
  parentCommentId: string | null,
): Promise<WeiboProjectedComment | null> {
  const expected = cleanText(text, 5000)
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const collection = await collectCommentEntries(page, postId, selfId)
    if (
      !collection.truncated &&
      collection.collisions === 0 &&
      collection.projectedNodes === collection.totalNodes
    ) {
      const matches = collection.entries
        .map((entry) => entry.comment)
        .filter((comment) => {
          if (!comment.owned || beforeIds.has(comment.id)) return false
          if (
            parentCommentId
              ? comment.parentCommentId !== parentCommentId
              : !!comment.parentCommentId
          )
            return false
          return comment.text === expected || (parentCommentId && comment.text.endsWith(expected))
        })
      if (matches.length === 1) return matches[0] || null
      if (matches.length > 1) return null
    }
    await page.waitForTimeout(750)
  }
  return null
}
export async function writeAction(page: WorkerPage, input: WeiboActionInput): Promise<unknown> {
  const params = (input.params || {}) as WeiboActionParams
  const selfId = await ensureSelfId(page)
  if (input.actionId === 'create_post') {
    await gotoAuthenticated(page, `https://weibo.com/u/${selfId}`)
    const beforeIds = new Set<string>((await collectPosts(page, selfId, 10)).map((post) => post.id))
    await gotoAuthenticated(page, 'https://weibo.com/')
    const expectedText = cleanText(params.text || '', 20000)
    const longText = expectedText.length > 2000
    if (longText) await openLongTextComposer(page)
    const editor = await postComposerEditor(page, longText)
    if (!editor) throw new Error(longText ? 'composer-longtext' : 'composer-editor')
    if (expectedText) await editor.fill(expectedText)
    if ((await readPostComposer(editor)) !== expectedText) throw new Error('composer-readback')
    const manifest = Array.isArray(params.mediaManifest) ? params.mediaManifest : []
    await assertNoChallenge(page)
    let imageChooser: WeiboChooserLike | null = null
    let previewBefore: string[] = []
    let previewBeforeCount = 0
    let previewBeforeDelete = false
    let previewBeforeNodes = 0
    if (manifest.length === 0) {
      await awaitPostSendReady(page, 30_000, editor)
    } else if (!(await provePostImageControl(page, editor))) {
      throw new Error('media-chooser')
    } else {
      const previewScope: WorkerQueryRoot = (await composerScope(editor)) || page
      previewBefore = await collectVisibleImageSrcs(previewScope)
      previewBeforeCount = await countVisibleImgs(previewScope)
      previewBeforeDelete = !!(await exactMenuItem(previewScope, '删除'))
      previewBeforeNodes = await countPreviewNodes(previewScope)
    }
    await awaitDispatch()
    await assertNoChallenge(page)
    const freshEditor = await postComposerEditor(page, longText)
    if (!freshEditor || (await readPostComposer(freshEditor)) !== expectedText)
      throw new Error('composer-readback')
    if (manifest.length) {
      const files: WorkerUploadFile[] = []
      try {
        for (const item of manifest)
          files.push({
            name: item.filename,
            mimeType: item.mimeType,
            buffer: await readFile(`/inputs/${item.inputId}`),
          })
        if (!longText) {
          try {
            const api = await publishComposerViaCookieApi(page, expectedText, files, selfId)
            const published = !!(api && api.published === true)
            const attempted = !!(api && api.attempted === true)
            emitStep({
              step: 'media.api',
              ok: published,
              attempted: attempted,
              via: api && typeof api.via === 'string' ? String(api.via).slice(0, 32) : '',
              reason: api && typeof api.reason === 'string' ? String(api.reason).slice(0, 32) : '',
              pids: api && Array.isArray(api.pids) ? api.pids.length : 0,
              status: api && typeof api.status === 'number' ? api.status : 0,
              mediaCount: manifest.length,
            })
            if (published) {
              const post = await awaitNewestOwnPost(page, selfId, expectedText, beforeIds)
              if (post) return { post }
              throw new Error('result')
            }
            if (attempted) throw new Error('result')
            // Full pid set means ajax/mobile update was eligible (and may have
            // started). Do not open the DOM composer. Incomplete pids means
            // picupload missed and update was never called — fall through.
            if (api && Array.isArray(api.pids) && api.pids.length === files.length)
              throw new Error('media-upload')
          } catch (error) {
            const errObj = (error && typeof error === 'object' ? error : null) as {
              message?: unknown
              pids?: unknown
              attempted?: unknown
            } | null
            if (String(errObj?.message) === 'result' || String(errObj?.message) === 'media-upload')
              throw error
            const thrownPids = errObj && Array.isArray(errObj.pids) ? errObj.pids : []
            const thrownAttempted = !!(errObj && errObj.attempted === true)
            emitStep({
              step: 'media.api',
              ok: false,
              attempted: thrownAttempted,
              via: 'error',
              pids: thrownPids.length,
              status: 0,
              mediaCount: manifest.length,
            })
            if (thrownAttempted) throw new Error('result')
            if (thrownPids.length === files.length) throw new Error('media-upload')
          }
        }
        const prepared = await preparePostImageChooser(page, freshEditor, files)
        if (!prepared || !prepared.chooser) throw new Error('media-chooser')
        imageChooser = prepared.chooser
        let selected = 0
        if (!prepared.attached) {
          try {
            await imageChooser.setFiles(files)
          } catch {
            emitStep({
              step: 'media.upload',
              selected: 0,
              retried: false,
              freshSelected: -1,
              mediaCount: manifest.length,
            })
            throw new Error('media-upload')
          }
        }
        try {
          if (typeof imageChooser.element === 'function') {
            selected = await imageChooser
              .element()
              .evaluate((node) => (node.files ? node.files.length : 0))
          }
        } catch {
          /* best-effort */
        }
        let retried = false
        let freshSelected = -1
        if (!prepared.attached) {
          const scope: WorkerQueryRoot = (await composerScope(freshEditor)) || page
          const liveInput = await uniqueImageFileInput(scope)
          if (selected !== manifest.length && liveInput) {
            await liveInput.setInputFiles(files)
            try {
              selected = await liveInput.evaluate((node) => (node.files ? node.files.length : 0))
            } catch {
              /* best-effort */
            }
          }
          if (selected !== manifest.length) {
            retried = true
            const freshInput = await uniqueImageFileInput(scope)
            if (freshInput) {
              await freshInput.setInputFiles(files)
              try {
                freshSelected = await freshInput.evaluate((node) =>
                  node.files ? node.files.length : 0,
                )
              } catch {
                freshSelected = -1
              }
              if (freshSelected >= 0) selected = freshSelected
            }
          }
        }
        emitStep({
          step: 'media.upload',
          selected,
          retried,
          freshSelected,
          attached: !!prepared.attached,
          mediaCount: manifest.length,
        })
        if (selected !== manifest.length && !prepared.attached) throw new Error('media-upload')
        let previewReady = false
        try {
          await awaitComposerMediaReady(
            page,
            freshEditor,
            manifest.length,
            prepared.attached ? 8_000 : 45_000,
            previewBefore,
            previewBeforeCount,
            previewBeforeDelete,
            previewBeforeNodes,
          )
          previewReady = true
        } catch (error) {
          if (String(error instanceof Error ? error.message : '') !== 'media-preview-timeout')
            throw error
        }
        if (!previewReady && prepared.attached) {
          retried = true
          const retryScope: WorkerQueryRoot = (await composerScope(freshEditor)) || page
          const liveInput = await uniqueImageFileInput(retryScope)
          if (liveInput) {
            await liveInput.setInputFiles(files)
            try {
              selected = await liveInput.evaluate((node) => (node.files ? node.files.length : 0))
            } catch {
              /* best-effort */
            }
          }
          emitStep({
            step: 'media.upload',
            selected,
            retried: true,
            freshSelected,
            attached: true,
            mediaCount: manifest.length,
          })
          await awaitComposerMediaReady(
            page,
            freshEditor,
            manifest.length,
            45_000,
            previewBefore,
            previewBeforeCount,
            previewBeforeDelete,
            previewBeforeNodes,
          )
        } else if (!previewReady) {
          throw new Error('media-preview-timeout')
        }
      } finally {
        for (const file of files) file.buffer.fill(0)
      }
    }
    await assertNoChallenge(page)
    const send = await awaitPostSendReady(page, manifest.length ? 90_000 : 30_000, freshEditor)
    const clickFailure = await activatePostSend(send)
    await page.waitForTimeout(2500)
    const cleared = await awaitComposerCleared(page, freshEditor, 10_000)
    const post = await awaitNewestOwnPost(page, selfId, expectedText, beforeIds)
    if (!post) {
      if (clickFailure) throw new Error('send-click')
      if (manifest.length && !cleared) throw new Error('send-uncleared')
      throw new Error('result')
    }
    return { post }
  }
  if (input.actionId === 'set_following') {
    await gotoAuthenticated(page, `https://weibo.com/u/${params.userId}`)
    const stateButton = await uniqueExactControl(page.locator('button.woo-button-m'), [
      '关注',
      '已关注',
      '互相关注',
    ])
    if (!stateButton) throw new Error('follow')
    const current = !/^关注$/.test(cleanText(await stateButton.innerText(), 20))
    await awaitDispatch()
    await assertNoChallenge(page)
    if (numericUid(page.url()) !== params.userId) throw new Error('follow')
    const freshButton = await uniqueExactControl(page.locator('button.woo-button-m'), [
      '关注',
      '已关注',
      '互相关注',
    ])
    if (!freshButton) throw new Error('follow')
    const freshText = cleanText(await freshButton.innerText(), 20)
    const fresh = !/^关注$/.test(freshText)
    if (fresh === params.following) return { ok: true, changed: false }
    await freshButton.click({ timeout: 10_000 })
    if (!params.following) {
      await page.waitForTimeout(400)
      const cancel = await exactMenuItem(page, '取消关注')
      if (cancel) await cancel.click({ timeout: 10_000 })
      const confirm = await exactMenuItem(page, '确定')
      if (confirm) await confirm.click({ timeout: 10_000 })
    }
    await page.waitForTimeout(1200)
    await assertNoChallenge(page)
    const observedButton = await uniqueExactControl(page.locator('button.woo-button-m'), [
      '关注',
      '已关注',
      '互相关注',
    ])
    if (!observedButton) throw new Error('follow')
    const observedText = cleanText(await observedButton.innerText().catch(() => ''), 20)
    const observed = !/^关注$/.test(observedText)
    if (observed !== params.following) throw new Error('follow')
    return { ok: true, changed: current !== observed }
  }
  if (input.actionId === 'send_message') {
    const before = await collectMessageThread(page, params.userId, selfId, 50)
    const beforeIds = new Set<string>(before.messages.map((message) => message.id))
    const prepared = await prepareMessageComposer(page, params.userId, params.text)
    await awaitDispatch()
    const fresh = await prepareMessageComposer(page, params.userId, params.text)
    if (prepared.recipient && fresh.recipient && prepared.recipient !== fresh.recipient)
      await writeTerminalAndExit({ event: 'not_dispatched', code: 'PRECONDITION_CHANGED' })
    await fresh.send.click({ timeout: 10_000 })
    await assertNoChallenge(page)
    const expected = cleanText(params.text, 1000)
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const observed = await projectMessageThread(page, params.userId, selfId, 50)
      const matches = observed.messages.filter(
        (message) => message.mine && message.text === expected && !beforeIds.has(message.id),
      )
      if (matches.length === 1) return { message: matches[0] }
      if (matches.length > 1) throw new Error('message-result')
      await page.waitForTimeout(500)
    }
    throw new Error('message-result')
  }
  await gotoAuthenticated(page, `https://weibo.com/${params.userId}/${params.postId}`)
  const card = await awaitPostCard(page, params.userId, params.postId)
  if (!card || !(await card.count())) throw new Error('post')
  const currentPost = await projectPost(card, selfId, params.userId, params.postId)
  if (currentPost.id !== params.postId || currentPost.userId !== params.userId)
    throw new Error('post')
  if (input.actionId === 'set_post_like') {
    await awaitDispatch()
    await assertNoChallenge(page)
    const freshCard = await awaitPostCard(page, params.userId, params.postId)
    if (!freshCard) throw new Error('post')
    const beforePost = await projectPost(freshCard, selfId, params.userId, params.postId)
    if (beforePost.id !== params.postId || beforePost.userId !== params.userId)
      throw new Error('post')
    const button = freshCard.locator('button.woo-like-main').first()
    if (!(await visible(button))) throw new Error('like')
    const before = beforePost.liked
    if (before === params.liked) return { ok: true, changed: false }
    await button.click({ timeout: 10_000 })
    await page.waitForTimeout(1000)
    const after = (await projectPost(freshCard, selfId, params.userId, params.postId)).liked
    if (after !== params.liked) throw new Error('like')
    return { ok: true, changed: true }
  }
  if (input.actionId === 'set_post_favorite') {
    const before = await inspectFavoriteState(page, card)
    await page.keyboard.press('Escape').catch(() => {})
    await awaitDispatch()
    await assertNoChallenge(page)
    await gotoAuthenticated(page, currentPost.url)
    const freshCard = await awaitPostCard(page, params.userId, params.postId)
    if (!freshCard) throw new Error('post')
    const freshPost = await projectPost(freshCard, selfId, params.userId, params.postId)
    if (freshPost.id !== params.postId || freshPost.userId !== params.userId)
      throw new Error('post')
    const fresh = await inspectFavoriteState(page, freshCard)
    if (fresh.favorited === params.favorited) {
      await page.keyboard.press('Escape').catch(() => {})
      return { ok: true, changed: false }
    }
    await fresh.item.click({ timeout: 10_000 })
    await page.waitForTimeout(1_000)
    await gotoAuthenticated(page, currentPost.url)
    const observedCard = await awaitPostCard(page, params.userId, params.postId)
    if (!observedCard) throw new Error('post')
    const observed = await inspectFavoriteState(page, observedCard)
    await page.keyboard.press('Escape').catch(() => {})
    if (observed.favorited !== params.favorited) throw new Error('favorite')
    return { ok: true, changed: before.favorited !== observed.favorited }
  }
  if (input.actionId === 'set_comment_like') {
    const found = await findComment(page, params.postId, params.commentId, selfId)
    if (!found) throw new Error('comment')
    await awaitDispatch()
    await assertNoChallenge(page)
    const freshCard = await awaitPostCard(page, params.userId, params.postId)
    if (!freshCard) throw new Error('post')
    const freshPost = await projectPost(freshCard, selfId, params.userId, params.postId)
    if (freshPost.id !== params.postId || freshPost.userId !== params.userId)
      throw new Error('post')
    const fresh = await findComment(page, params.postId, params.commentId, selfId)
    if (!fresh) throw new Error('comment')
    if (fresh.comment.liked === params.liked) return { ok: true, changed: false }
    const control = await commentActionControl(fresh.root, 'like')
    if (!control) throw new Error('comment-like')
    await control.click({ timeout: 10_000 })
    await page.waitForTimeout(1_000)
    const observed = await findComment(page, params.postId, params.commentId, selfId)
    if (!observed || observed.comment.liked !== params.liked) throw new Error('comment-like')
    return { ok: true, changed: true }
  }
  if (input.actionId === 'edit_post' || input.actionId === 'delete_post') {
    const snapshot = input.actionId === 'edit_post' ? params.editSnapshot : params.deleteSnapshot
    if (!sameSnapshot(currentPost, snapshot))
      await writeTerminalAndExit({ event: 'not_dispatched', code: 'PRECONDITION_CHANGED' })
    await clickMoreForCard(card)
    const label = input.actionId === 'edit_post' ? '编辑微博' : '删除'
    const item = await exactMenuItem(page, label)
    if (!item) throw new Error('menu')
    await awaitDispatch()
    await assertNoChallenge(page)
    const freshCard = await awaitPostCard(page, params.userId, params.postId)
    if (!freshCard) throw new Error('post')
    const fresh = await projectPost(freshCard, selfId, params.userId, params.postId)
    if (!sameSnapshot(fresh, snapshot))
      await writeTerminalAndExit({ event: 'not_dispatched', code: 'PRECONDITION_CHANGED' })
    const freshItem = await exactMenuItem(page, label)
    if (!freshItem) throw new Error('menu')
    await freshItem.click({ timeout: 10_000 })
    if (input.actionId === 'delete_post') {
      await page.waitForTimeout(400)
      await confirmDialog(page, ['确定', '删除'])
      await page.waitForTimeout(1500)
      const remains = await findPostCard(page, params.userId, params.postId)
      if (remains && (await remains.count())) throw new Error('delete')
      return { ok: true, changed: true }
    }
    await page.waitForTimeout(500)
    const editor = await uniqueVisible(
      page.locator('[role="dialog"] textarea, .woo-modal-main textarea'),
    )
    if (!editor) throw new Error('editor')
    await editor.fill(params.text)
    await confirmDialog(page, ['确定', '保存', '发布'])
    await page.waitForTimeout(1800)
    await gotoAuthenticated(page, currentPost.url)
    const updatedCard = await awaitPostCard(page, params.userId, params.postId)
    if (!updatedCard) throw new Error('post')
    const post = await projectPost(updatedCard, selfId, params.userId, params.postId)
    if (
      post.id !== params.postId ||
      post.userId !== params.userId ||
      post.text !== cleanText(params.text, 20000)
    )
      throw new Error('edit')
    return { post }
  }
  if (input.actionId === 'create_comment') {
    const before = await collectCommentEntries(page, params.postId, selfId)
    if (before.truncated || before.collisions > 0 || before.projectedNodes !== before.totalNodes)
      throw new Error('comment')
    const beforeIds = new Set<string>(before.entries.map((entry) => entry.comment.id))
    const textarea = await uniqueVisible(page.locator('textarea'))
    if (!textarea) throw new Error('comment')
    await textarea.fill(params.text)
    await awaitDispatch()
    await assertNoChallenge(page)
    const freshCard = await awaitPostCard(page, params.userId, params.postId)
    const freshTextarea = await uniqueVisible(page.locator('textarea'))
    if (
      !freshCard ||
      !freshTextarea ||
      cleanText(await freshTextarea.inputValue().catch(() => ''), 1000) !==
        cleanText(params.text, 1000)
    )
      throw new Error('comment')
    const submit = await exactMenuItem(page, '评论')
    if (!submit) throw new Error('comment')
    await submit.click({ timeout: 10_000 })
    const comment = await findNewOwnedComment(
      page,
      params.postId,
      selfId,
      beforeIds,
      params.text,
      null,
    )
    if (comment) return { comment }
    throw new Error('comment')
  }
  if (input.actionId === 'reply_comment' || input.actionId === 'delete_comment') {
    const found = await findComment(page, params.postId, params.commentId, selfId)
    if (!found) throw new Error('comment')
    if (
      input.actionId === 'delete_comment' &&
      !sameCommentDeleteSnapshot(found.comment, currentPost, params.deleteSnapshot)
    )
      await writeTerminalAndExit({ event: 'not_dispatched', code: 'PRECONDITION_CHANGED' })
    const kind = input.actionId === 'reply_comment' ? 'reply' : 'delete'
    const control = await commentActionControl(found.root, kind)
    if (!control) throw new Error('comment-control')
    const before =
      input.actionId === 'reply_comment'
        ? await collectCommentEntries(page, params.postId, selfId)
        : null
    if (
      before &&
      (before.truncated || before.collisions > 0 || before.projectedNodes !== before.totalNodes)
    )
      throw new Error('comment')
    const beforeIds = new Set<string>(before ? before.entries.map((entry) => entry.comment.id) : [])
    const replyParentId = found.comment.parentCommentId || found.comment.id
    await awaitDispatch()
    await assertNoChallenge(page)
    const freshCard = await awaitPostCard(page, params.userId, params.postId)
    const fresh = await findComment(page, params.postId, params.commentId, selfId)
    if (!freshCard) throw new Error('post')
    const freshPost = await projectPost(freshCard, selfId, params.userId, params.postId)
    if (
      !fresh ||
      (input.actionId === 'delete_comment' &&
        !sameCommentDeleteSnapshot(fresh.comment, freshPost, params.deleteSnapshot))
    ) {
      await writeTerminalAndExit({ event: 'not_dispatched', code: 'PRECONDITION_CHANGED' })
      throw new Error('PRECONDITION_CHANGED')
    }
    const freshControl = await commentActionControl(fresh.root, kind)
    if (!freshControl) throw new Error('comment-control')
    await freshControl.click({ timeout: 10_000 })
    if (input.actionId === 'delete_comment') {
      await page.waitForTimeout(400)
      const confirm = await exactMenuItem(page, '确定')
      if (confirm) await confirm.click({ timeout: 10_000 })
      await page.waitForTimeout(1000)
      if (await findComment(page, params.postId, params.commentId, selfId))
        throw new Error('delete-comment')
      return { ok: true, changed: true }
    }
    const textarea = await uniqueVisible(fresh.root.locator('textarea'))
    if (!textarea) throw new Error('reply')
    await textarea.fill(params.text)
    const submit =
      (await exactMenuItem(fresh.root, '评论')) || (await exactMenuItem(fresh.root, '回复'))
    if (!submit) throw new Error('reply')
    await submit.click({ timeout: 10_000 })
    const comment = await findNewOwnedComment(
      page,
      params.postId,
      selfId,
      beforeIds,
      params.text,
      replyParentId,
    )
    if (comment) return { comment }
    throw new Error('reply')
  }
  if (input.actionId === 'repost_post') {
    const icon = card.locator('i.woo-font--retweet').first()
    if (!(await visible(icon))) throw new Error('repost')
    const control = icon.locator(
      'xpath=ancestor::*[contains(concat(" ",normalize-space(@class)," ")," woo-box-item-flex ")][1]',
    )
    if (!(await control.count())) throw new Error('repost')
    await awaitDispatch()
    await assertNoChallenge(page)
    const freshCard = await awaitPostCard(page, params.userId, params.postId)
    if (!freshCard) throw new Error('post')
    const freshPost = await projectPost(freshCard, selfId, params.userId, params.postId)
    if (freshPost.id !== params.postId || freshPost.userId !== params.userId)
      throw new Error('post')
    const freshIcon = freshCard.locator('i.woo-font--retweet').first()
    if (!(await visible(freshIcon))) throw new Error('repost')
    const freshControl = freshIcon.locator(
      'xpath=ancestor::*[contains(concat(" ",normalize-space(@class)," ")," woo-box-item-flex ")][1]',
    )
    if (!(await freshControl.count())) throw new Error('repost')
    await freshControl.click({ timeout: 10_000 })
    await page.waitForTimeout(500)
    const textarea = await uniqueVisible(
      page.locator('[role="dialog"] textarea, .woo-modal-main textarea'),
    )
    if (params.text) {
      if (!textarea) throw new Error('repost')
      await textarea.fill(params.text)
    }
    await confirmDialog(page, ['转发'])
    await page.waitForTimeout(1200)
    await assertNoChallenge(page)
    return { ok: true, changed: true }
  }
  throw new Error('action')
}
export async function finishAction(
  context: WorkerBrowserContext,
  input: WeiboActionInput,
  result: unknown,
): Promise<void> {
  const state = filteredState(await context.storageState(), input.cookieDomains, input.stateOrigins)
  if (Buffer.byteLength(JSON.stringify(state), 'utf8') > MAX_STATE_JSON) throw new Error('state')
  await writeTerminalAndExit({ event: 'completed', result, storageState: state })
}
export function browserArgs(): string[] {
  return [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-breakpad',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-extensions',
    '--disable-features=AutofillServerCommunication,MediaRouter,OptimizationHints,Translate',
    '--disable-http2',
    '--disable-quic',
    '--disable-sync',
    '--metrics-recording-only',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-pings',
    '--password-store=basic',
    '--use-mock-keychain',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  ]
}
export async function secureContext(
  browser: WorkerBrowser,
  storageState: WorkerStorageState,
  allowed: ReadonlySet<string>,
): Promise<WorkerBrowserContext> {
  const context = await browser.newContext({
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 1280, height: 900 },
    serviceWorkers: 'block',
    storageState,
  })
  await context.route('**/*', async (route) => {
    const request = route.request()
    let origin: string
    try {
      origin = new URL(request.url()).origin
    } catch {
      await route.abort()
      return
    }
    if (
      !allowed.has(origin) ||
      !['GET', 'POST', 'DELETE', 'OPTIONS'].includes(request.method()) ||
      ['websocket', 'eventsource'].includes(request.resourceType())
    ) {
      await route.abort()
      return
    }
    await route.continue()
  })
  return context
}
export async function runAction(input: WeiboActionInput, relay: BrokerProxyHandle): Promise<void> {
  const started = Date.now()
  emitStep({ step: 'action.start', actionId: input.actionId })
  const browser = await chromium.launch({
    headless: true,
    proxy: { server: relay.proxy },
    args: browserArgs(),
  })
  try {
    const context = await secureContext(browser, input.storageState, ACTION_ORIGINS)
    const page = await context.newPage()
    try {
      const result = WRITE_ACTIONS.has(input.actionId)
        ? await writeAction(page, input)
        : await actionRead(page, input)
      emitStep({
        step: 'action.done',
        actionId: input.actionId,
        ok: true,
        ms: Date.now() - started,
      })
      await finishAction(context, input, result)
    } catch (error) {
      emitStep({
        step: 'action.failed',
        actionId: input.actionId,
        ok: false,
        ms: Date.now() - started,
        code: classifyWriteFailure(error),
      })
      throw error
    }
  } finally {
    await browser.close()
  }
}
export async function captureQr(page: WorkerPage): Promise<Buffer> {
  const image = page.locator('img[src*="v2.qr.weibo.cn/inf/gen"]').first()
  await image.waitFor({ state: 'visible', timeout: 20_000 })
  let valid = false
  for (let attempt = 0; attempt < 80 && !valid; attempt += 1) {
    valid = await image
      .evaluate((element) =>
        Boolean(
          element.complete &&
            (element.naturalWidth || 0) >= 80 &&
            (element.naturalHeight || 0) >= 80,
        ),
      )
      .catch(() => false)
    if (!valid) await page.waitForTimeout(250)
  }
  if (!valid) throw new Error('qr')
  const png = await image.screenshot({ type: 'png', animations: 'disabled' })
  if (
    png.length < 100 ||
    png.length > 512 * 1024 ||
    !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    throw new Error('qr')
  return png
}
export async function authCookieDigest(context: WorkerBrowserContext): Promise<string> {
  const rows = (await context.cookies())
    .filter(
      (cookie) =>
        ['SUB', 'SUBP', 'WBPSESS', 'SSOLoginState'].includes(cookie.name) &&
        /(?:^|\.)(?:weibo\.com|sina\.com\.cn)$/.test(cookie.domain.replace(/^\./, '')),
    )
    .map((cookie) => `${cookie.domain}\0${cookie.name}\0${cookie.value}`)
    .sort()
  return digest(rows)
}
export async function proveSelf(context: WorkerBrowserContext): Promise<string | null> {
  const page = await context.newPage()
  try {
    await gotoAuthenticated(page, 'https://weibo.com/')
    const first = await selfIdFromPage(page)
    if (!first) return null
    await gotoAuthenticated(page, `https://weibo.com/u/${first}`)
    const current = numericUid(page.url())
    const posts = await collectPosts(page, first, 3)
    if (current !== first || posts.some((post) => post.owned !== true)) return null
    return first
  } catch {
    return null
  } finally {
    await page.close().catch(() => {})
  }
}
export async function runLogin(input: WeiboActionInput, relay: BrokerProxyHandle): Promise<void> {
  const allowed = new Set<string>(input.allowedOrigins.map((origin) => new URL(origin).origin))
  const browser = await chromium.launch({
    headless: true,
    proxy: { server: relay.proxy },
    args: browserArgs(),
  })
  try {
    const context = await secureContext(browser, { cookies: [], origins: [] }, allowed)
    const home = await context.newPage()
    await home.goto('https://weibo.com/', { waitUntil: 'domcontentloaded', timeout: 60_000 })
    for (let index = 0; index < 50 && !home.url().includes('/newlogin'); index += 1)
      await home.waitForTimeout(500)
    await assertNoChallenge(home)
    const login = home.getByRole('button', { name: '登录/注册' }).first()
    await login.waitFor({ state: 'visible', timeout: 30_000 })
    const popupPromise = context.waitForEvent('page', { timeout: 30_000 })
    await login.click({ timeout: 10_000 })
    const popup = await popupPromise
    await popup.waitForLoadState('domcontentloaded')
    let png = await captureQr(popup)
    let qrHash = digest(png.toString('base64'))
    writeFrame({ event: 'qr', png: png.toString('base64') })
    const initialCookies = await authCookieDigest(context)
    let nextQr = Date.now() + QR_REFRESH_MS
    let nextProbe = 0
    while (Date.now() < input.deadlineMs) {
      if (!popup.isClosed()) {
        await assertNoChallenge(popup)
        if (
          Date.now() >= nextQr &&
          (await visible(popup.locator('img[src*="v2.qr.weibo.cn/inf/gen"]').first()))
        ) {
          nextQr = Date.now() + QR_REFRESH_MS
          const fresh = await captureQr(popup).catch(() => null)
          if (fresh) {
            const freshHash = digest(fresh.toString('base64'))
            if (freshHash !== qrHash) {
              qrHash = freshHash
              png = fresh
              writeFrame({ event: 'qr', png: png.toString('base64') })
            }
          }
        }
      }
      const signal =
        (await authCookieDigest(context)) !== initialCookies ||
        popup.isClosed() ||
        (!popup.isClosed() && !/passport\.weibo\.com\/sso\/signin/.test(popup.url()))
      if (signal && Date.now() >= nextProbe) {
        nextProbe = Date.now() + 5_000
        const selfId = await proveSelf(context)
        if (selfId) {
          const state = filteredState(
            await context.storageState(),
            input.cookieDomains,
            input.stateOrigins,
          )
          await writeTerminalAndExit({ event: 'authenticated', storageState: state })
        }
      }
      await home.waitForTimeout(800)
    }
    await writeTerminalAndExit({ event: 'failed', code: 'LOGIN_EXPIRED' })
  } finally {
    await browser.close()
  }
}
try {
  const rawInput: WorkerInputFrame = await readFrame()
  const required =
    rawInput.mode === 'action'
      ? [
          'actionId',
          'cookieDomains',
          'deadlineMs',
          'mode',
          'params',
          'stateOrigins',
          'storageState',
          'token',
        ]
      : ['allowedOrigins', 'cookieDomains', 'deadlineMs', 'mode', 'stateOrigins', 'token']
  if (Object.keys(rawInput).sort().join('\0') !== required.sort().join('\0'))
    throw new Error('input')
  if (
    !['action', 'login'].includes(String(rawInput.mode || '')) ||
    typeof rawInput.token !== 'string' ||
    !Array.isArray(rawInput.cookieDomains) ||
    !Array.isArray(rawInput.stateOrigins)
  )
    throw new Error('input')
  const input = rawInput as unknown as WeiboActionInput
  const remaining = Number(input.deadlineMs) - Date.now()
  if (!Number.isFinite(remaining) || remaining < 1_000 || remaining > 15 * 60_000)
    throw new Error('deadline')
  writeFrame({ event: 'ready', runtime: 'weibo-worker-v1', playwrightMcpVersion })
  const hosts = new Set<string>(
    input.mode === 'action'
      ? Array.from(ACTION_ORIGINS).map((origin) => new URL(origin).hostname)
      : input.allowedOrigins.map((origin) => new URL(origin).hostname),
  )
  const relay = await openBrokerProxy(input.token, hosts)
  const timer = setTimeout(() => process.exit(124), remaining + 2_000)
  try {
    if (input.mode === 'action') await runAction(input, relay)
    else await runLogin(input, relay)
  } finally {
    clearTimeout(timer)
    await relay.close()
  }
  if (!terminal && !isWorkerTerminal()) await fail()
} catch (error) {
  await fail(error)
}
