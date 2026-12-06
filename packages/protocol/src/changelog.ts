export type ChangelogCategory = 'feature' | 'improvement' | 'fix'

export type ChangelogChannel = 'public' | 'preview'

export type ChangelogMedia = {
  src: string
  alt: string
  caption?: string
}

export type ChangelogHighlight = {
  tag: ChangelogCategory
  title: string
  description: string
  tip?: string
  image?: ChangelogMedia
}

export type ChangelogRelease = {
  version: string
  date: string
  title: string
  summary?: string
  cover?: ChangelogMedia
  highlights?: ChangelogHighlight[]
  items?: string[]
  channel?: ChangelogChannel
}

export type ChangelogResponse = {
  schemaVersion: 2
  currentVersion: string
  releases: ChangelogRelease[]
}

export type ParsedChangelogVersion = {
  major: number
  minor: number
  patch: number
  internal: number
  canonical: string
  display: string
  channel: ChangelogChannel
  isLegacy: boolean
}

const FOUR_PART_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)\.(\d+)$/
const THREE_PART_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)$/

export function parseChangelogVersion(raw: string): ParsedChangelogVersion | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const four = FOUR_PART_VERSION_RE.exec(trimmed)
  if (four) {
    const major = Number(four[1])
    const minor = Number(four[2])
    const patch = Number(four[3])
    const internal = Number(four[4])
    if (
      !Number.isSafeInteger(major) ||
      !Number.isSafeInteger(minor) ||
      !Number.isSafeInteger(patch) ||
      !Number.isSafeInteger(internal)
    ) {
      return null
    }
    const canonical = `${major}.${minor}.${patch}.${internal}`
    return {
      major,
      minor,
      patch,
      internal,
      canonical,
      display: `v${canonical}`,
      channel: internal === 0 ? 'public' : 'preview',
      isLegacy: false,
    }
  }

  const three = THREE_PART_VERSION_RE.exec(trimmed)
  if (three) {
    const major = Number(three[1])
    const minor = Number(three[2])
    const patch = Number(three[3])
    if (
      !Number.isSafeInteger(major) ||
      !Number.isSafeInteger(minor) ||
      !Number.isSafeInteger(patch)
    ) {
      return null
    }
    const canonical = `${major}.${minor}.${patch}.0`
    return {
      major,
      minor,
      patch,
      internal: 0,
      canonical,
      display: `v${canonical}`,
      channel: 'public',
      isLegacy: true,
    }
  }

  return null
}

export function compareChangelogVersions(a: string, b: string): number {
  const pa = parseChangelogVersion(a)
  const pb = parseChangelogVersion(b)
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
    if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
    if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
    if (pa.internal !== pb.internal) return pa.internal < pb.internal ? -1 : 1
    return 0
  }
  if (pa && !pb) return 1
  if (!pa && pb) return -1
  if (a === b) return 0
  return a < b ? -1 : 1
}

export function bumpChangelogVersion(
  current: string,
  kind: 'major' | 'minor' | 'patch' | 'internal',
): string {
  const parsed = parseChangelogVersion(current)
  if (!parsed) {
    throw new Error(`Invalid changelog version: ${current}`)
  }
  switch (kind) {
    case 'internal':
      return `${parsed.major}.${parsed.minor}.${parsed.patch}.${parsed.internal + 1}`
    case 'patch':
      return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}.0`
    case 'minor':
      return `${parsed.major}.${parsed.minor + 1}.0.0`
    case 'major':
      return `${parsed.major + 1}.0.0.0`
  }
}

export function formatDisplayVersion(version: string): string {
  const parsed = parseChangelogVersion(version)
  return parsed ? parsed.display : version
}

export function resolveReleaseChannel(
  release: Pick<ChangelogRelease, 'version' | 'channel'>,
): ChangelogChannel {
  if (release.channel === 'public' || release.channel === 'preview') {
    return release.channel
  }
  const parsed = parseChangelogVersion(release.version)
  if (parsed) return parsed.channel
  return 'preview'
}

const ALLOWED_MEDIA_PREFIXES = ['/changelog/', '/tutorials/'] as const
const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c/i

function hasUnsafeMediaChars(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f || code === 0x5c || code === 0x3a) {
      return true
    }
  }
  return false
}

export function isSafeChangelogMediaSrc(src: string): boolean {
  if (typeof src !== 'string' || src.length === 0) return false
  if (hasUnsafeMediaChars(src)) return false
  if (src.startsWith('//')) return false
  if (ENCODED_TRAVERSAL_RE.test(src)) return false
  if (src.includes('..')) return false

  const matchedPrefix = ALLOWED_MEDIA_PREFIXES.find((prefix) => src.startsWith(prefix))
  if (!matchedPrefix) return false

  const pathOnly = src.split(/[?#]/, 1)[0] ?? ''
  if (pathOnly.length <= matchedPrefix.length || pathOnly.endsWith('/')) return false

  const segments = pathOnly.slice(1).split('/')
  if (segments.length < 2) return false
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false
  }
  return true
}

const INTERNAL_LEAK_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'internal ticket id', pattern: /\b(?:OCV5|INC)-\d+\b/gi },
  {
    label: 'internal codename or infra term',
    pattern:
      /\b(?:selfhost|aurora|openclaude|ccb|egress|worktree|docker|postgresql|postgres|sqlite|systemd|caddy|nginx|tsc|biome|vitest|playwright)\b/gi,
  },
  {
    label: 'internal domain or address',
    pattern: /claudeai\.chat|localhost:|127\.0\.0\.1/gi,
  },
  {
    label: 'internal path',
    pattern: /\/opt\/|\/var\/|\/api\/admin\/|\/api\/internal\//gi,
  },
  {
    label: 'internal Chinese ops term',
    pattern:
      /个人版内部|商业版生产|自用实例|宿主机|容器重建|双槽|切流|门禁|保命门|棘轮|搭车发布|回退熔断/g,
  },
]

function scanFieldForLeaks(field: string, text: string | undefined, out: string[]): void {
  if (typeof text !== 'string' || text.length === 0) return
  for (const rule of INTERNAL_LEAK_RULES) {
    rule.pattern.lastIndex = 0
    const seen = new Set<string>()
    let match: RegExpExecArray | null
    while ((match = rule.pattern.exec(text)) !== null) {
      const token = match[0]
      const key = token.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(`${field}: forbidden ${rule.label} "${token}"`)
    }
  }
}

export function findInternalLeakViolations(release: ChangelogRelease): string[] {
  const violations: string[] = []
  scanFieldForLeaks('title', release.title, violations)
  scanFieldForLeaks('summary', release.summary, violations)
  if (release.cover) {
    scanFieldForLeaks('cover.alt', release.cover.alt, violations)
    scanFieldForLeaks('cover.caption', release.cover.caption, violations)
  }
  if (Array.isArray(release.items)) {
    for (let i = 0; i < release.items.length; i++) {
      scanFieldForLeaks(`items[${i}]`, release.items[i], violations)
    }
  }
  if (Array.isArray(release.highlights)) {
    for (let i = 0; i < release.highlights.length; i++) {
      const h = release.highlights[i]
      if (!h) continue
      scanFieldForLeaks(`highlights[${i}].title`, h.title, violations)
      scanFieldForLeaks(`highlights[${i}].description`, h.description, violations)
      scanFieldForLeaks(`highlights[${i}].tip`, h.tip, violations)
      if (h.image) {
        scanFieldForLeaks(`highlights[${i}].image.alt`, h.image.alt, violations)
        scanFieldForLeaks(`highlights[${i}].image.caption`, h.image.caption, violations)
      }
    }
  }
  return violations
}

function sanitizeMedia(media: ChangelogMedia | undefined): ChangelogMedia | undefined {
  if (!media || typeof media !== 'object') return undefined
  if (typeof media.src !== 'string' || typeof media.alt !== 'string') return undefined
  if (!isSafeChangelogMediaSrc(media.src)) return undefined
  const out: ChangelogMedia = { src: media.src, alt: media.alt }
  if (typeof media.caption === 'string' && media.caption.length > 0) {
    out.caption = media.caption
  }
  return out
}

function isChangelogCategory(val: unknown): val is ChangelogCategory {
  return val === 'feature' || val === 'improvement' || val === 'fix'
}

function sanitizeRelease(release: ChangelogRelease, channel: ChangelogChannel): ChangelogRelease {
  const out: ChangelogRelease = {
    version: release.version,
    date: typeof release.date === 'string' ? release.date : '',
    title: release.title,
    channel,
  }
  if (typeof release.summary === 'string' && release.summary.length > 0) {
    out.summary = release.summary
  }
  const cover = sanitizeMedia(release.cover)
  if (cover) {
    out.cover = cover
  }
  if (Array.isArray(release.highlights)) {
    const highlights: ChangelogHighlight[] = []
    for (const h of release.highlights) {
      if (
        !h ||
        typeof h !== 'object' ||
        !isChangelogCategory(h.tag) ||
        typeof h.title !== 'string' ||
        typeof h.description !== 'string'
      ) {
        continue
      }
      const next: ChangelogHighlight = {
        tag: h.tag,
        title: h.title,
        description: h.description,
      }
      if (typeof h.tip === 'string' && h.tip.length > 0) {
        next.tip = h.tip
      }
      const image = sanitizeMedia(h.image)
      if (image) {
        next.image = image
      }
      highlights.push(next)
    }
    if (highlights.length > 0) {
      out.highlights = highlights
    }
  }
  if (Array.isArray(release.items)) {
    const items = release.items.filter((item): item is string => typeof item === 'string')
    if (items.length > 0) {
      out.items = items
    }
  }
  return out
}

export function filterChangelogForEdition(
  raw: { currentVersion?: string; releases?: ChangelogRelease[] } | null | undefined,
  opts: { includePreview: boolean },
): ChangelogResponse {
  const sourceReleases = Array.isArray(raw?.releases) ? raw.releases : []
  const filtered: ChangelogRelease[] = []

  for (const entry of sourceReleases) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.version !== 'string' ||
      typeof entry.title !== 'string'
    ) {
      continue
    }
    const channel = resolveReleaseChannel(entry)
    if (!opts.includePreview && channel !== 'public') {
      continue
    }
    filtered.push(sanitizeRelease(entry, channel))
  }

  filtered.sort((a, b) => compareChangelogVersions(b.version, a.version))

  const currentVersion = filtered.length > 0 ? filtered[0]!.version : ''
  return {
    schemaVersion: 2,
    currentVersion,
    releases: filtered,
  }
}
