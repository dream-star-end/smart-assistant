import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import type {
  EdgeAnalyticsEventStat,
  EdgeAnalyticsTopPath,
  EdgeAnalyticsTopReferer,
  EnhancedSiteAnalyticsPoint,
  EnhancedSiteAnalyticsResponse,
} from './edgeSharedTypes.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L2_budget', onHit: LimitOnHit = 'truncate_with_ref') => { _lim.register({ id, domain: 'commercial.sites_edge_analytics', tier, unit, rationale, onHit, owner: 'commercial-sites', value }); return _lim.resolve(id) }

const MAX_RETAINED_DAYS = reg('commercial.sites_edge_analytics.max_retained_days', 90, 'days', 'Maximum days retained in per-site edge analytics store')
const MAX_VISITOR_HASHES_PER_DAY = reg('commercial.sites_edge_analytics.max_visitor_hashes_per_day', 5_000, 'visitors', 'Daily unique visitor hash cap per site to bound memory')
const MAX_PATHS_PER_DAY = reg('commercial.sites_edge_analytics.max_paths_per_day', 200, 'paths', 'Daily distinct URL paths tracked per site')
const MAX_REFERERS_PER_DAY = reg('commercial.sites_edge_analytics.max_referers_per_day', 100, 'referers', 'Daily distinct external referers tracked per site')
const MAX_EVENTS_PER_DAY = reg('commercial.sites_edge_analytics.max_events_per_day', 200, 'events', 'Daily distinct custom event names tracked per site')
const FLUSH_INTERVAL_MS = 5_000

const BOT_UA_RE =
  /(?:bot\b|crawler|spider|slurp|bingpreview|mediapartners-google|googlebot|baiduspider|yandexbot|duckduckbot|sogou|bytespider|gptbot|claudebot|anthropic-ai|petalbot|semrushbot|ahrefsbot|mj12bot|dotbot|facebookexternalhit|twitterbot|linkedinbot|telegrambot|discordbot|headlesschrome|phantomjs|puppeteer|playwright|lighthouse|uptimerobot|pingdom|datadog|curl\/|wget\/|python-requests|python-urllib|go-http-client|java\/|axios\/|node-fetch|undici|scrapy|httpclient)/i

const EVENT_NAME_RE = /^[A-Za-z0-9_.:/-]{1,64}$/

export function isBotUserAgent(userAgent: string): boolean {
  if (typeof userAgent !== 'string' || !userAgent.trim()) return false
  return BOT_UA_RE.test(userAgent)
}

function normalizeAnalyticsPath(rawPath: string | undefined): string | null {
  if (!rawPath || typeof rawPath !== 'string') return null
  const noQuery = rawPath.split('?')[0]?.trim() ?? ''
  if (!noQuery.startsWith('/')) return null
  const collapsed = noQuery.length > 1 ? noQuery.replace(/\/+$/, '') : '/'
  return collapsed.slice(0, 120)
}

function normalizeExternalReferer(rawReferer: string | undefined, siteHost?: string): string | null {
  if (!rawReferer || typeof rawReferer !== 'string') return null
  try {
    const parsed = new URL(rawReferer.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const refHost = parsed.hostname.toLowerCase()
    const ownHost = (siteHost ?? '').trim().toLowerCase().replace(/:\d+$/, '')
    if (!refHost || (ownHost && refHost === ownHost)) return null
    return refHost.slice(0, 120)
  } catch {
    return null
  }
}

interface StoredAnalyticsDay {
  requests: number
  pageViews: number
  botRequests?: number
  apiErrors?: number
  visitors: string[]
  paths?: Record<string, number>
  referers?: Record<string, number>
  events?: Record<string, number>
}

interface StoredAnalyticsFile {
  days: Record<string, StoredAnalyticsDay>
}

interface MemoryAnalyticsDay {
  requests: number
  pageViews: number
  botRequests: number
  apiErrors: number
  visitors: Set<string>
  paths: Map<string, number>
  referers: Map<string, number>
  events: Map<string, number>
}

interface MemoryAnalyticsState {
  days: Map<string, MemoryAnalyticsDay>
  dirty: boolean
}

function writeFileAtomic(targetPath: string, data: string): void {
  const tmp = `${targetPath}.tmp-${randomBytes(6).toString('hex')}`
  writeFileSync(tmp, data, 'utf8')
  renameSync(tmp, targetPath)
}

export function formatUtc8Date(tsMs: number): string {
  // Shift +8h cleanly to align daily traffic buckets with Asia/Taipei & Asia/Shanghai.
  return new Date(tsMs + 8 * 3600_000).toISOString().slice(0, 10)
}

function loadBoundedCountMap(raw: unknown, maxEntries: number): Map<string, number> {
  const map = new Map<string, number>()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (map.size >= maxEntries) break
    const n = Number(v)
    if (k && Number.isFinite(n) && n > 0) map.set(k.slice(0, 140), Math.trunc(n))
  }
  return map
}

function incrementBoundedCount(map: Map<string, number>, key: string, maxEntries: number): void {
  const prev = map.get(key)
  if (prev !== undefined) {
    map.set(key, prev + 1)
  } else if (map.size < maxEntries) {
    map.set(key, 1)
  }
}

export class EdgeAnalyticsStore {
  private readonly cache = new Map<string, MemoryAnalyticsState>()
  private readonly salt: string
  private readonly flushTimer: NodeJS.Timeout

  constructor(
    private readonly sitesDir: string,
    secret: string,
  ) {
    this.salt = createHmac('sha256', secret).update('oc-site-analytics-v1').digest('hex')
    this.flushTimer = setInterval(() => {
      this.flushDirty()
    }, FLUSH_INTERVAL_MS)
    this.flushTimer.unref()
  }

  private filePathOf(slug: string): string {
    return join(this.sitesDir, slug, 'analytics.json')
  }

  private getOrLoadState(slug: string): MemoryAnalyticsState {
    const existing = this.cache.get(slug)
    if (existing) return existing

    const state: MemoryAnalyticsState = { days: new Map(), dirty: false }
    const file = this.filePathOf(slug)
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredAnalyticsFile
        if (parsed?.days && typeof parsed.days === 'object') {
          for (const [date, entry] of Object.entries(parsed.days)) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !entry || typeof entry !== 'object') continue
            state.days.set(date, {
              requests: Math.max(0, Number(entry.requests || 0)),
              pageViews: Math.max(0, Number(entry.pageViews || 0)),
              botRequests: Math.max(0, Number(entry.botRequests || 0)),
              apiErrors: Math.max(0, Number(entry.apiErrors || 0)),
              visitors: new Set(
                Array.isArray(entry.visitors)
                  ? entry.visitors.filter((v): v is string => typeof v === 'string').slice(0, MAX_VISITOR_HASHES_PER_DAY)
                  : [],
              ),
              paths: loadBoundedCountMap(entry.paths, MAX_PATHS_PER_DAY),
              referers: loadBoundedCountMap(entry.referers, MAX_REFERERS_PER_DAY),
              events: loadBoundedCountMap(entry.events, MAX_EVENTS_PER_DAY),
            })
          }
        }
      } catch {
        /* ignore corrupt analytics cache */
      }
    }
    this.cache.set(slug, state)
    return state
  }

  private getOrCreateBucket(state: MemoryAnalyticsState, nowMs: number): MemoryAnalyticsDay {
    const date = formatUtc8Date(nowMs)
    let bucket = state.days.get(date)
    if (!bucket) {
      bucket = {
        requests: 0,
        pageViews: 0,
        botRequests: 0,
        apiErrors: 0,
        visitors: new Set(),
        paths: new Map(),
        referers: new Map(),
        events: new Map(),
      }
      state.days.set(date, bucket)
      this.pruneOldDays(state, nowMs)
    }
    return bucket
  }

  private pruneOldDays(state: MemoryAnalyticsState, nowMs: number): void {
    const cutoff = formatUtc8Date(nowMs - (MAX_RETAINED_DAYS - 1) * 86_400_000)
    for (const key of state.days.keys()) {
      if (key < cutoff) {
        state.days.delete(key)
        state.dirty = true
      }
    }
  }

  recordHit(args: {
    slug: string
    clientIp: string
    userAgent: string
    isPageView: boolean
    path?: string
    referer?: string
    host?: string
    statusCode?: number
    isApi?: boolean
    nowMs?: number
  }): void {
    const nowMs = args.nowMs ?? Date.now()
    const state = this.getOrLoadState(args.slug)
    const bucket = this.getOrCreateBucket(state, nowMs)
    const isBot = isBotUserAgent(args.userAgent)

    bucket.requests += 1
    if (args.isApi && typeof args.statusCode === 'number' && args.statusCode >= 500) {
      bucket.apiErrors += 1
    }

    if (isBot) {
      bucket.botRequests += 1
    } else {
      if (args.isPageView) {
        bucket.pageViews += 1
      }
      if (bucket.visitors.size < MAX_VISITOR_HASHES_PER_DAY) {
        const hash = createHmac('sha256', this.salt)
          .update(`${args.clientIp}:${args.userAgent.slice(0, 120)}`)
          .digest('hex')
          .slice(0, 16)
        bucket.visitors.add(hash)
      }
      if (args.isPageView || args.isApi) {
        const normPath = normalizeAnalyticsPath(args.path)
        if (normPath) incrementBoundedCount(bucket.paths, normPath, MAX_PATHS_PER_DAY)
      }
      const normRef = normalizeExternalReferer(args.referer, args.host)
      if (normRef) incrementBoundedCount(bucket.referers, normRef, MAX_REFERERS_PER_DAY)
    }
    state.dirty = true
  }

  recordEvent(args: {
    slug: string
    name: string
    slot?: string
    target?: string
    nowMs?: number
  }): boolean {
    const name = typeof args.name === 'string' ? args.name.trim() : ''
    if (!EVENT_NAME_RE.test(name)) return false
    const slot =
      typeof args.slot === 'string' && args.slot.trim()
        ? args.slot.trim().replace(/\0/g, '').slice(0, 64)
        : ''
    const nowMs = args.nowMs ?? Date.now()
    const state = this.getOrLoadState(args.slug)
    const bucket = this.getOrCreateBucket(state, nowMs)
    const key = slot ? `${name}\0${slot}` : name
    incrementBoundedCount(bucket.events, key, MAX_EVENTS_PER_DAY)
    state.dirty = true
    return true
  }

  getSummary(slug: string, requestedDays = 30, nowMs = Date.now()): EnhancedSiteAnalyticsResponse {
    const days = Math.max(1, Math.min(MAX_RETAINED_DAYS, Math.trunc(requestedDays || 30)))
    const state = this.getOrLoadState(slug)
    const series: EnhancedSiteAnalyticsPoint[] = []
    const uniqueSet = new Set<string>()
    const aggPaths = new Map<string, number>()
    const aggReferers = new Map<string, number>()
    const aggEvents = new Map<string, number>()
    let totalRequests = 0
    let totalPageViews = 0
    let totalBotRequests = 0
    let totalApiErrors = 0
    let totalEvents = 0

    for (let i = days - 1; i >= 0; i -= 1) {
      const date = formatUtc8Date(nowMs - i * 86_400_000)
      const bucket = state.days.get(date)
      const uniqueVisitors = bucket ? bucket.visitors.size : 0
      const requests = bucket ? bucket.requests : 0
      const pageViews = bucket ? bucket.pageViews : 0
      const botRequests = bucket ? bucket.botRequests : 0
      const apiErrors = bucket ? bucket.apiErrors : 0
      if (bucket) {
        for (const h of bucket.visitors) uniqueSet.add(h)
        for (const [p, c] of bucket.paths) aggPaths.set(p, (aggPaths.get(p) ?? 0) + c)
        for (const [r, c] of bucket.referers) aggReferers.set(r, (aggReferers.get(r) ?? 0) + c)
        for (const [e, c] of bucket.events) {
          aggEvents.set(e, (aggEvents.get(e) ?? 0) + c)
          totalEvents += c
        }
      }
      totalRequests += requests
      totalPageViews += pageViews
      totalBotRequests += botRequests
      totalApiErrors += apiErrors
      series.push({ date, uniqueVisitors, requests, pageViews, botRequests, apiErrors })
    }

    const topPaths: EdgeAnalyticsTopPath[] = [...aggPaths.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([path, count]) => ({ path, count }))

    const topReferers: EdgeAnalyticsTopReferer[] = [...aggReferers.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([referer, count]) => ({ referer, count }))

    const events: EdgeAnalyticsEventStat[] = [...aggEvents.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 20)
      .map(([rawKey, count]) => {
        const sepIdx = rawKey.indexOf('\0')
        if (sepIdx > 0) {
          return { name: rawKey.slice(0, sepIdx), slot: rawKey.slice(sepIdx + 1), count }
        }
        return { name: rawKey, count }
      })

    return {
      days,
      totals: {
        uniqueVisitors: uniqueSet.size,
        requests: totalRequests,
        pageViews: totalPageViews,
        botRequests: totalBotRequests,
        apiErrors: totalApiErrors,
        eventCount: totalEvents,
      },
      series,
      topPaths,
      topReferers,
      events,
    }
  }

  renameSlug(oldSlug: string, newSlug: string): void {
    this.flushDirty()
    const oldState = this.cache.get(oldSlug)
    if (oldState) {
      this.cache.set(newSlug, oldState)
      this.cache.delete(oldSlug)
    }
  }

  deleteSlug(slug: string): void {
    this.cache.delete(slug)
  }

  flushDirty(): void {
    for (const [slug, state] of this.cache) {
      if (!state.dirty) continue
      const dir = join(this.sitesDir, slug)
      if (!existsSync(dir)) {
        state.dirty = false
        continue
      }
      try {
        mkdirSync(dir, { recursive: true })
        const out: StoredAnalyticsFile = { days: {} }
        for (const [date, entry] of state.days) {
          out.days[date] = {
            requests: entry.requests,
            pageViews: entry.pageViews,
            botRequests: entry.botRequests,
            apiErrors: entry.apiErrors,
            visitors: [...entry.visitors],
            paths: Object.fromEntries(entry.paths),
            referers: Object.fromEntries(entry.referers),
            events: Object.fromEntries(entry.events),
          }
        }
        writeFileAtomic(this.filePathOf(slug), JSON.stringify(out))
        state.dirty = false
      } catch {
        /* ignore transient write failure; will retry on next flush */
      }
    }
  }

  close(): void {
    clearInterval(this.flushTimer)
    this.flushDirty()
  }
}
