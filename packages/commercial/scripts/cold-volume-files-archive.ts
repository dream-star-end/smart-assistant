#!/usr/bin/env tsx
/**
 * Cold user Docker volume files archiver CLI.
 *
 * Scans aged regular files under `/var/lib/docker/volumes/oc-<channel>-data-u<uid>/_data/`
 * (default subdirs: `uploads`, `generated`, `workspace/sessions`), uploads them to the
 * configured `COMMERCIAL_FILE_COLD_R2_*` (or `COMMERCIAL_FILE_COLD_CAS_DIR`) CAS store,
 * verifies remote read-back byte-for-byte, upserts `cold_volume_files`, and — ONLY when
 * `--unlink` is explicitly passed — unlinks the hot file (after which Master's 404 hook
 * transparently rehydrates it back on demand).
 *
 * Safety defaults:
 *   - Defaults to `--dry-run` unless `--copy-only` or `--unlink` is passed.
 *   - Never follows symlinks; skips `.git`, `node_modules`, and `.cold-rehydrate-*.tmp`.
 *   - Skips files recently rehydrated within `--rehydrate-cooldown-days` (default 30d).
 */

import { lstat, readdir } from 'node:fs/promises'
import * as path from 'node:path'
import {
  DEFAULT_COLD_FILE_MAX_BYTES,
  DEFAULT_VOLUME_BASE_DIR,
  archiveSingleVolumeFile,
  createColdVolumeFileBlobStoreFromEnv,
  normalizeColdVolumeRelPath,
} from '../src/agent-sandbox/coldVolumeFiles.js'
import { closePool, getPool } from '../src/db/index.js'
import { getRuntimeChannel } from '../src/runtimeChannel.js'

const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', '__pycache__', '.venv', '.cache'])

interface CliOptions {
  readonly mode: 'dry-run' | 'copy-only' | 'unlink'
  readonly uids: readonly number[] | null
  readonly olderThanDays: number
  readonly rehydrateCooldownDays: number
  readonly minBytes: number
  readonly maxBytes: number
  readonly subdirs: readonly string[]
  readonly limit: number
  readonly volumeBaseDir: string
  readonly help: boolean
}

function parsePositiveInt(raw: string | undefined, flag: string, allowZero = false): number {
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || (allowZero ? n < 0 : n <= 0)) {
    throw new Error(`Invalid value for ${flag}: ${raw ?? ''}`)
  }
  return n
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let mode: CliOptions['mode'] = 'dry-run'
  let uids: number[] | null = null
  let olderThanDays = 60
  let rehydrateCooldownDays = 30
  let minBytes = 64 * 1024
  let maxBytes = DEFAULT_COLD_FILE_MAX_BYTES
  let subdirs = ['uploads', 'generated', 'workspace/sessions']
  let limit = 0
  let volumeBaseDir = DEFAULT_VOLUME_BASE_DIR
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--dry-run') {
      mode = 'dry-run'
    } else if (arg === '--copy-only') {
      mode = 'copy-only'
    } else if (arg === '--unlink') {
      mode = 'unlink'
    } else if (arg === '--uid') {
      const raw = argv[++i] ?? ''
      uids = raw
        .split(',')
        .map((s) => parsePositiveInt(s.trim(), '--uid'))
    } else if (arg === '--older-than-days') {
      olderThanDays = parsePositiveInt(argv[++i], '--older-than-days')
    } else if (arg === '--rehydrate-cooldown-days') {
      rehydrateCooldownDays = parsePositiveInt(argv[++i], '--rehydrate-cooldown-days', true)
    } else if (arg === '--min-bytes') {
      minBytes = parsePositiveInt(argv[++i], '--min-bytes', true)
    } else if (arg === '--max-bytes') {
      maxBytes = parsePositiveInt(argv[++i], '--max-bytes')
    } else if (arg === '--subdirs') {
      const raw = argv[++i] ?? ''
      subdirs = raw
        .split(',')
        .map((s) => s.trim().replace(/^\/+|\/+$/g, ''))
        .filter(Boolean)
      if (subdirs.length === 0) throw new Error('--subdirs must specify at least one subdir')
    } else if (arg === '--limit') {
      limit = parsePositiveInt(argv[++i], '--limit', true)
    } else if (arg === '--volume-base-dir') {
      volumeBaseDir = argv[++i]?.trim() || DEFAULT_VOLUME_BASE_DIR
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return {
    mode,
    uids,
    olderThanDays,
    rehydrateCooldownDays,
    minBytes,
    maxBytes,
    subdirs,
    limit,
    volumeBaseDir,
    help,
  }
}

interface CandidateFile {
  readonly uid: number
  readonly volumeDataDir: string
  readonly relPath: string
  readonly sizeBytes: number
  readonly mtimeMs: number
}

async function discoverVolumes(
  volumeBaseDir: string,
  channel: string,
  filterUids: readonly number[] | null,
): Promise<Array<{ uid: number; volumeDataDir: string }>> {
  const re = new RegExp(`^oc-${channel}-data-u([1-9][0-9]{0,18})$`)
  const entries = await readdir(volumeBaseDir, { withFileTypes: true })
  const uidSet = filterUids ? new Set(filterUids) : null
  const out: Array<{ uid: number; volumeDataDir: string }> = []
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const m = re.exec(ent.name)
    if (!m) continue
    const uid = Number(m[1])
    if (!Number.isSafeInteger(uid) || uid <= 0) continue
    if (uidSet && !uidSet.has(uid)) continue
    out.push({ uid, volumeDataDir: path.join(volumeBaseDir, ent.name, '_data') })
  }
  out.sort((a, b) => a.uid - b.uid)
  return out
}

async function collectAgedFilesInSubdir(args: {
  readonly uid: number
  readonly volumeDataDir: string
  readonly subdir: string
  readonly cutoffMs: number
  readonly minBytes: number
  readonly maxBytes: number
  readonly maxResults: number
  readonly out: CandidateFile[]
}): Promise<void> {
  const startAbs = path.join(args.volumeDataDir, args.subdir)
  const startStat = await lstat(startAbs).catch(() => null)
  if (!startStat || startStat.isSymbolicLink() || !startStat.isDirectory()) return

  const stack: Array<{ absDir: string; relDir: string; depth: number }> = [
    { absDir: startAbs, relDir: args.subdir, depth: 0 },
  ]
  const MAX_DEPTH = 20

  while (stack.length > 0) {
    if (args.maxResults > 0 && args.out.length >= args.maxResults) return
    const cur = stack.pop()!
    if (cur.depth > MAX_DEPTH) continue
    // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Offline operator CLI directory traversal bounded by MAX_DEPTH and optional limit.
    const entries = await readdir(cur.absDir, { withFileTypes: true }).catch(() => [])
    for (const ent of entries) {
      if (args.maxResults > 0 && args.out.length >= args.maxResults) return
      if (ent.name.startsWith('.cold-rehydrate-') || ent.name === '.cold-archive-manifest.jsonl') {
        continue
      }
      const nextAbs = path.join(cur.absDir, ent.name)
      const nextRel = `${cur.relDir}/${ent.name}`
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        if (SKIP_DIR_NAMES.has(ent.name)) continue
        stack.push({ absDir: nextAbs, relDir: nextRel, depth: cur.depth + 1 })
        continue
      }
      if (!ent.isFile()) continue
      if (!normalizeColdVolumeRelPath(nextRel)) continue
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Offline operator CLI stat check for aged file candidates.
      const st = await lstat(nextAbs).catch(() => null)
      if (!st || st.isSymbolicLink() || !st.isFile()) continue
      if (st.mtimeMs > args.cutoffMs) continue
      if (st.size < args.minBytes || st.size > args.maxBytes) continue
      args.out.push({
        uid: args.uid,
        volumeDataDir: args.volumeDataDir,
        relPath: nextRel,
        sizeBytes: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
      })
    }
  }
}

async function loadRecentlyRehydratedSet(cooldownDays: number): Promise<Set<string>> {
  const out = new Set<string>()
  if (cooldownDays <= 0) return out
  const pool = getPool()
  const res = await pool.query<{ user_id: string; rel_path: string }>(
    `SELECT user_id::text AS user_id, rel_path
       FROM cold_volume_files
      WHERE rehydrated_at IS NOT NULL
        AND rehydrated_at > now() - ($1::int * interval '1 day')`,
    [cooldownDays],
  )
  for (const row of res.rows) {
    out.add(`${row.user_id}:${row.rel_path}`)
  }
  return out
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(
      [
        'Usage: npx tsx packages/commercial/scripts/cold-volume-files-archive.ts [options]',
        '  --dry-run                     Preview eligible files (default)',
        '  --copy-only                   Upload + verify + upsert backed_up (keep hot files)',
        '  --unlink                      Upload + verify + upsert archived + unlink hot files',
        '  --uid <id[,id...]>            Restrict to specific user IDs',
        '  --older-than-days <N>         Minimum file age in days (default: 60)',
        '  --rehydrate-cooldown-days <N> Skip files rehydrated within N days (default: 30)',
        '  --min-bytes <N>               Minimum file size in bytes (default: 65536)',
        '  --max-bytes <N>               Maximum file size in bytes (default: 536870912)',
        '  --subdirs <csv>               Subdirs to scan (default: uploads,generated,workspace/sessions)',
        '  --limit <N>                   Max files to process in one run (0 = unlimited)',
      ].join('\n'),
    )
    return
  }

  const channel = getRuntimeChannel()
  const cutoffMs = Date.now() - opts.olderThanDays * 24 * 60 * 60 * 1000
  const volumes = await discoverVolumes(opts.volumeBaseDir, channel, opts.uids)

  const candidates: CandidateFile[] = []
  for (const vol of volumes) {
    for (const subdir of opts.subdirs) {
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Offline operator CLI scanning per-user volumes sequentially.
      await collectAgedFilesInSubdir({
        uid: vol.uid,
        volumeDataDir: vol.volumeDataDir,
        subdir,
        cutoffMs,
        minBytes: opts.minBytes,
        maxBytes: opts.maxBytes,
        maxResults: opts.limit,
        out: candidates,
      })
    }
  }

  const totalCandidateBytes = candidates.reduce((acc, c) => acc + c.sizeBytes, 0)
  if (opts.mode === 'dry-run') {
    console.log(
      JSON.stringify({
        mode: 'dry-run',
        channel,
        volumesScanned: volumes.length,
        candidates: candidates.length,
        totalBytes: totalCandidateBytes,
        sample: candidates.slice(0, 10).map((c) => ({
          uid: c.uid,
          relPath: c.relPath,
          sizeBytes: c.sizeBytes,
        })),
      }),
    )
    return
  }

  const store = createColdVolumeFileBlobStoreFromEnv(process.env)
  if (!store) {
    throw new Error(
      'Cold file blob store not configured (set COMMERCIAL_FILE_COLD_R2_* or COMMERCIAL_FILE_COLD_CAS_DIR)',
    )
  }

  const pool = getPool()
  const recentlyRehydrated = await loadRecentlyRehydratedSet(opts.rehydrateCooldownDays)
  let processed = 0
  let skipped = 0
  let failed = 0
  let archivedBytes = 0

  try {
    for (const cand of candidates) {
      if (recentlyRehydrated.has(`${cand.uid}:${cand.relPath}`)) {
        skipped += 1
        continue
      }
      try {
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Offline operator CLI sequential upload+verify loop to keep Drive/S3 IO bounded.
        const result = await archiveSingleVolumeFile({
          pool,
          store,
          uid: cand.uid,
          volumeDataDir: cand.volumeDataDir,
          relPath: cand.relPath,
          unlinkHot: opts.mode === 'unlink',
          maxBytes: opts.maxBytes,
        })
        if (result.status === 'skipped') {
          skipped += 1
        } else {
          processed += 1
          archivedBytes += result.sizeBytes
        }
      } catch (err) {
        failed += 1
        console.error(
          `[cold-volume-files-archive] failed uid=${cand.uid} path=${cand.relPath}: ${(err as Error)?.message ?? String(err)}`,
        )
      }
    }
  } finally {
    await closePool().catch(() => {})
  }

  console.log(
    JSON.stringify({
      mode: opts.mode,
      channel,
      volumesScanned: volumes.length,
      candidates: candidates.length,
      processed,
      skipped,
      failed,
      archivedBytes,
    }),
  )
  if (failed > 0) process.exitCode = 1
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
