// OCV5-591 M1 — music sources under the shared provider interface (user decision 2026-10-23 14:11,
// MUSIC-PLAN): the curated royalty-free catalog (0329, every track hand-verified) and the user's own
// uploads and successful generations. Both answer search() and run `music.fetch`.
// the audio becomes the user's blob (ref on the take) and the licence snapshot rides in the take's
// meta. Neither charges anything or starts a generation.

import type { Pool } from 'pg'

import { OWNED_TRACKS, type OwnedTrack, getOwnedTrack } from '../../music/ownerTracks.js'
import type { AdapterFactory } from '../registry.js'
import {
  MediaProviderError,
  type ModelInfo,
  type MusicQuery,
  type MusicSearchResult,
  type MusicTrack,
} from '../types.js'
import type { BuiltinAdapterDeps } from './deps.js'

const PAGE_MAX = 50
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** LIKE pattern for a user's words: wildcards in the words match themselves. */
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

/** Offset cursors: catalog pages are small and ordered by (title, id), so this stays exact. */
function cursorOffset(cursor: string | undefined): number {
  if (!cursor) return 0
  const n = Number.parseInt(Buffer.from(cursor, 'base64url').toString('utf8'), 10)
  return Number.isSafeInteger(n) && n >= 0 && n <= 10_000 ? n : 0
}
const nextCursor = (offset: number, got: number, limit: number) =>
  got > limit ? Buffer.from(String(offset + limit), 'utf8').toString('base64url') : null

interface Filters {
  where: string[]
  args: unknown[]
}

/** The shared filter set (catalog columns and user-track columns use the same names). */
function filters(q: MusicQuery, f: Filters, tagged: boolean): void {
  const add = (sql: (n: number) => string, v: unknown) => {
    f.args.push(v)
    f.where.push(sql(f.args.length))
  }
  if (q.text?.trim()) {
    const words = q.text.trim().slice(0, 100)
    add(
      (n) =>
        tagged
          ? `(title ILIKE $${n} ESCAPE '\\' OR artist ILIKE $${n} ESCAPE '\\' OR EXISTS (SELECT 1 FROM unnest(moods || genres) t WHERE t ILIKE $${n} ESCAPE '\\'))`
          : `title ILIKE $${n} ESCAPE '\\'`,
      likePattern(words),
    )
  }
  if (tagged && q.moods?.length) add((n) => `moods && $${n}::text[]`, q.moods.slice(0, 12))
  if (tagged && q.genres?.length) add((n) => `genres && $${n}::text[]`, q.genres.slice(0, 12))
  if (q.bpmMin !== undefined) add((n) => `bpm >= $${n}`, q.bpmMin)
  if (q.bpmMax !== undefined) add((n) => `bpm <= $${n}`, q.bpmMax)
  if (q.minSec !== undefined) add((n) => `duration_ms >= $${n}`, Math.round(q.minSec * 1000))
  if (q.maxSec !== undefined) add((n) => `duration_ms <= $${n}`, Math.round(q.maxSec * 1000))
  if (tagged && q.vocals !== undefined) add((n) => `vocals = $${n}`, q.vocals)
}

interface CatalogRow {
  id: string
  title: string
  artist: string
  source: string
  landing_url: string
  license: MusicTrack['license']
  license_url: string
  attribution_required: boolean
  attribution_text: string
  duration_ms: number
  bpm: string | null
  moods: string[]
  genres: string[]
  vocals: boolean
  blob_sha: string
  mime: string
  evidence: { metadataConfidence?: { bpm?: string; moods?: string } }
  verified_at: Date
}

const CATALOG_COLUMNS = `id::text AS id, title, artist, source, landing_url, license, license_url,
  attribution_required, attribution_text, duration_ms, bpm::text AS bpm, moods, genres, vocals,
  blob_sha, mime, evidence, verified_at`
const CATALOG_BY_ID = `SELECT ${CATALOG_COLUMNS} FROM studio_music_catalog WHERE id = $1 AND active`
// Only the two library scopes and filters() supply SQL fragments. User input
// (including the literal LIKE pattern) always travels separately in args.
function searchPage(q: MusicQuery, scope: { catalog: true } | { catalog: false; userId: string }) {
  const limit = Math.max(1, Math.min(PAGE_MAX, Math.trunc(q.limit ?? 20)))
  const offset = cursorOffset(q.cursor)
  const f: Filters = scope.catalog
    ? { where: ['active'], args: [] }
    : { where: [], args: [scope.userId] }
  if (!scope.catalog && q.origin) {
    f.args.push(q.origin)
    f.where.push('origin = $2')
  }
  filters(q, f, scope.catalog)
  f.args.push(limit + 1, offset)
  const page = `LIMIT $${f.args.length - 1} OFFSET $${f.args.length}`
  const where = f.where.length ? `WHERE ${f.where.join(' AND ')}` : ''
  const sql = scope.catalog
    ? `SELECT ${CATALOG_COLUMNS} FROM studio_music_catalog ${where} ORDER BY title, id ${page}`
    : `SELECT * FROM ${OWNED_TRACKS} ${where} ORDER BY created_at DESC, id ${page}`
  return { sql, args: f.args, limit, offset }
}

function catalogTrack(r: CatalogRow): MusicTrack {
  const conf = r.evidence?.metadataConfidence ?? {}
  return {
    id: r.id,
    title: r.title,
    artist: r.artist,
    durationMs: r.duration_ms,
    bpm: r.bpm === null ? null : Number(r.bpm),
    moods: r.moods,
    genres: r.genres,
    vocals: r.vocals,
    license: r.license,
    licenseUrl: r.license_url,
    attributionRequired: r.attribution_required,
    attributionText: r.attribution_text,
    landingUrl: r.landing_url,
    origin: r.source,
    previewSha: r.blob_sha,
    // Openverse-supplement tracks carry no measured BPM and moods we guessed without listening;
    // the UI says so instead of presenting them as facts (steward 2026-10-23).
    metadata: {
      bpm: conf.bpm === 'unknown' || r.bpm === null ? 'unknown' : 'source',
      moods: conf.moods === 'guessed' ? 'guessed' : 'source',
    },
  }
}

function licenseSnapshot(r: CatalogRow) {
  return {
    source: 'curated-catalog',
    catalogId: r.id,
    origin: r.source,
    title: r.title,
    artist: r.artist,
    license: r.license,
    licenseUrl: r.license_url,
    attributionRequired: r.attribution_required,
    attributionText: r.attribution_text,
    landingUrl: r.landing_url,
    verifiedAt: r.verified_at.toISOString(),
    verifiedBy: 'catalog',
    commercialOk: true,
  }
}

const FETCH_MODEL: ModelInfo[] = [
  { id: 'select', label: '选用曲目', ops: ['music.fetch'], isDefault: true },
]

export const curatedCatalogAdapter: AdapterFactory<BuiltinAdapterDeps> = {
  adapter: 'curated-catalog',
  kind: 'music',
  label: '免版权曲库',
  models: () => FETCH_MODEL,
  defaultKey: () => undefined,
  create({ deps }) {
    const music = deps.music
    const pool = (): Pool => {
      if (!music) throw new MediaProviderError('PROVIDER_UNAVAILABLE', false, 'catalog is off')
      return music.pool
    }
    return {
      status: () => (music ? null : { state: 'disabled', reason: 'FEATURE_OFF' }),
      estimateMaxCost: () => 0n,
      chargedFor: async () => 0n,
      async search(_user, q): Promise<MusicSearchResult> {
        const { sql, args, limit, offset } = searchPage(q, { catalog: true })
        const r = await pool().query<CatalogRow>(sql, args)
        // The default query already has a vocals filter. No results do not
        // necessarily mean the user should try different filters.
        const catalogEmpty = r.rows.length
          ? false
          : (
              await pool().query<{ empty: boolean }>(
                'SELECT NOT EXISTS(SELECT 1 FROM studio_music_catalog WHERE active) AS empty',
              )
            ).rows[0]?.empty
        return {
          ...(catalogEmpty !== undefined ? { catalogEmpty } : {}),
          tracks: r.rows.slice(0, limit).map(catalogTrack),
          next: nextCursor(offset, r.rows.length, limit),
        }
      },
      async run(_ctx, req) {
        if (!req.trackId || !UUID_RE.test(req.trackId))
          throw new MediaProviderError('BAD_REQUEST', false, 'trackId is required')
        const r = await pool().query<CatalogRow>(CATALOG_BY_ID, [req.trackId])
        const row = r.rows[0]
        if (!row)
          throw new MediaProviderError('TRACK_UNAVAILABLE', false, 'track is not in the catalog')
        const bytes = await music!.readCatalog(row.blob_sha)
        if (!bytes)
          throw new MediaProviderError('TRACK_UNAVAILABLE', false, 'track audio is missing')
        return {
          outputs: [{ bytes, mime: row.mime, durationMs: row.duration_ms }],
          model: 'select',
          costCredits: 0n,
          charged: false,
          providerRef: { table: 'studio_music_catalog', id: row.id },
          meta: { license: licenseSnapshot(row), track: catalogTrack(row) },
        }
      },
    }
  },
}

function userTrack(r: OwnedTrack): MusicTrack {
  return {
    id: r.id,
    title: r.title,
    artist: '',
    durationMs: r.duration_ms,
    bpm: r.bpm === null ? null : Number(r.bpm),
    moods: [],
    genres: [],
    vocals: false,
    license: r.origin === 'user-generated' ? 'AI-GENERATED' : 'USER-STATEMENT',
    licenseUrl: null,
    attributionRequired: false,
    attributionText: '',
    landingUrl: null,
    origin: r.origin,
    ...(r.source_project_title ? { sourceProjectTitle: r.source_project_title } : {}),
    previewSha: r.blob_sha,
    metadata: { bpm: r.bpm === null ? 'unknown' : 'measured', moods: 'unknown' },
  }
}

export const userLibraryAdapter: AdapterFactory<BuiltinAdapterDeps> = {
  adapter: 'user-library',
  kind: 'music',
  label: '我的音乐',
  models: () => FETCH_MODEL,
  defaultKey: () => undefined,
  create({ deps }) {
    const music = deps.music
    const pool = (): Pool => {
      if (!music)
        throw new MediaProviderError('PROVIDER_UNAVAILABLE', false, 'music library is off')
      return music.pool
    }

    return {
      status: () => (music ? null : { state: 'disabled', reason: 'FEATURE_OFF' }),
      estimateMaxCost: () => 0n,
      chargedFor: async () => 0n,
      async search(user, q): Promise<MusicSearchResult> {
        const { sql, args, limit, offset } = searchPage(q, { catalog: false, userId: user.id })
        const r = await pool().query<OwnedTrack>(sql, args)
        return {
          tracks: r.rows.slice(0, limit).map(userTrack),
          next: nextCursor(offset, r.rows.length, limit),
        }
      },
      async run(ctx, req) {
        if (!req.trackId || !UUID_RE.test(req.trackId))
          throw new MediaProviderError('BAD_REQUEST', false, 'trackId is required')
        const row = await getOwnedTrack(pool(), ctx.userId.toString(), req.trackId)
        if (!row)
          throw new MediaProviderError('TRACK_UNAVAILABLE', false, 'track is not in your library')
        // The user's own blob: readInput refuses content the user holds no ref to.
        const bytes = await ctx.readInput(row.blob_sha)
        return {
          outputs: [
            { bytes, mime: row.mime, ...(row.duration_ms ? { durationMs: row.duration_ms } : {}) },
          ],
          model: 'select',
          costCredits: 0n,
          charged: false,
          providerRef: {
            table: row.origin === 'user-generated' ? 'studio_takes' : 'studio_user_tracks',
            id: row.id,
          },
          meta: {
            license: {
              source: row.origin,
              trackId: row.id,
              title: row.title,
              ...(row.origin === 'user-upload'
                ? { rightsStatement: row.rights_statement, verifiedBy: 'user-upload' }
                : { license: 'AI-GENERATED' }),
              attributionRequired: false,
            },
            track: userTrack(row),
          },
        }
      },
    }
  },
}
