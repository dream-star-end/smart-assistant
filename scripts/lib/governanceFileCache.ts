/**
 * Mathematically lossless, content-addressed per-file scanner cache & shared CJS worker runner
 * for V5 governance scanners (`check-security-sast`, `check-config-registry`).
 *
 * Cache path: `<gitCommonDir>/oc-gov-cache/v1/<scannerName>-<ruleHash>.json`
 * Invalidation:
 *   - `ruleHash` hashes ALL scanner/helper source files + extracted spec/rule options, so any
 *     rule or spec edit automatically moves to a fresh cache key (zero stale hits).
 *   - Each entry is keyed by normalized relative path + in-memory `sha256(fileText)` (immune to mtime).
 *   - Automatically disabled when `CI=true`/`CI=1`, `OC_GOV_NO_CACHE=1`, `--no-cache`, or when
 *     `<root>` has no writable git common dir.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const GIT_ENV_STRIP = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'])

function sanitizedGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !GIT_ENV_STRIP.has(k)))
}

function safeSlug(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'default'
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function isGovernanceCacheDisabled(
  argv: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (argv.includes('--no-cache')) return true
  if (env.CI === 'true' || env.CI === '1') return true
  if (env.OC_GOV_NO_CACHE === '1') return true
  return false
}

export function resolveGitCommonDir(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  try {
    const cleanEnv = sanitizedGitEnv(env)
    const topRaw = execFileSync(
      'git',
      ['-C', root, '-c', 'safe.directory=*', 'rev-parse', '--show-toplevel'],
      { encoding: 'utf8', env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()
    if (!topRaw || !existsSync(topRaw) || realpathSync(topRaw) !== realpathSync(root)) {
      return null
    }
    const commonRaw = execFileSync(
      'git',
      ['-C', root, '-c', 'safe.directory=*', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()
    if (!commonRaw) return null
    const resolved = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(root, commonRaw)
    return existsSync(resolved) ? resolved : null
  } catch {
    return null
  }
}

export function computeGovernanceRuleHash(
  ruleFiles: readonly string[],
  extraParts: readonly string[] = [],
): string {
  const h = createHash('sha256')
  for (const file of ruleFiles) {
    h.update(`file:${path.basename(file)}\0`)
    if (existsSync(file)) {
      h.update(readFileSync(file, 'utf8'))
    } else {
      h.update(`missing:${file}`)
    }
    h.update('\0')
  }
  for (const part of extraParts) {
    h.update(`extra:${part}\0`)
  }
  return h.digest('hex').slice(0, 32)
}

export interface GovernanceCacheEntry<T> {
  sha256: string
  value: T
}

interface GovernanceCachePayload<T> {
  version: 1
  scannerName: string
  ruleHash: string
  entries: Record<string, GovernanceCacheEntry<T>>
}

export interface GovernanceCacheHandle<T> {
  enabled: boolean
  cachePath: string | null
  entries: Record<string, GovernanceCacheEntry<T>>
  save: () => boolean
}

export function loadGovernanceFileCache<T>(opts: {
  root: string
  scannerName: string
  ruleHash: string
  noCache?: boolean
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
}): GovernanceCacheHandle<T> {
  const env = opts.env ?? process.env
  const disabled: GovernanceCacheHandle<T> = {
    enabled: false,
    cachePath: null,
    entries: {},
    save: () => false,
  }
  if (opts.noCache || isGovernanceCacheDisabled(opts.argv, env)) return disabled

  const gitCommonDir = resolveGitCommonDir(opts.root, env)
  if (!gitCommonDir) return disabled

  const cacheDir = path.join(gitCommonDir, 'oc-gov-cache', 'v1')
  const cachePath = path.join(
    cacheDir,
    `${safeSlug(opts.scannerName)}-${safeSlug(opts.ruleHash)}.json`,
  )
  let entries: Record<string, GovernanceCacheEntry<T>> = {}
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as Partial<GovernanceCachePayload<T>>
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.scannerName === opts.scannerName &&
        parsed.ruleHash === opts.ruleHash &&
        typeof parsed.entries === 'object' &&
        parsed.entries !== null &&
        !Array.isArray(parsed.entries)
      ) {
        entries = parsed.entries
      }
    } catch {
      entries = {}
    }
  }

  return {
    enabled: true,
    cachePath,
    entries,
    save: () => {
      const tmpPath = `${cachePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
      try {
        mkdirSync(cacheDir, { recursive: true })
        const payload: GovernanceCachePayload<T> = {
          version: 1,
          scannerName: opts.scannerName,
          ruleHash: opts.ruleHash,
          entries,
        }
        writeFileSync(tmpPath, JSON.stringify(payload))
        renameSync(tmpPath, cachePath)
        return true
      } catch {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath)
        } catch {
          // ignore cleanup failure on read-only fs
        }
        return false
      }
    },
  }
}

export function executeCachedPerFileScan<T>(opts: {
  root: string
  files: readonly string[]
  cache: GovernanceCacheHandle<T>
  scanOne: (rel: string, text: string) => T
}): T[] {
  const results: T[] = []
  let dirty = false
  for (const rel of opts.files) {
    const normRel = rel.replace(/\\/g, '/')
    const buf = readFileSync(path.join(opts.root, rel))
    if (!opts.cache.enabled) {
      results.push(opts.scanOne(rel, buf.toString('utf8')))
      continue
    }
    const sha256 = sha256Buffer(buf)
    const hit = opts.cache.entries[normRel]
    if (hit && hit.sha256 === sha256) {
      results.push(hit.value)
      continue
    }
    const val = opts.scanOne(rel, buf.toString('utf8'))
    opts.cache.entries[normRel] = { sha256, value: val }
    results.push(val)
    dirty = true
  }
  if (dirty) opts.cache.save()
  return results
}

export async function executeCachedPerFileScanAsync<T>(opts: {
  root: string
  files: readonly string[]
  cache: GovernanceCacheHandle<T>
  scanOne: (rel: string, text: string) => T
  scanParallel?: (missFiles: readonly string[]) => Promise<T[]>
  parallelThreshold?: number
}): Promise<T[]> {
  const threshold = opts.parallelThreshold ?? 200
  if (!opts.cache.enabled) {
    if (opts.scanParallel && opts.files.length >= threshold) {
      return opts.scanParallel(opts.files)
    }
    return opts.files.map((rel) => opts.scanOne(rel, readFileSync(path.join(opts.root, rel), 'utf8')))
  }

  const results = new Array<T>(opts.files.length)
  const misses: Array<{ idx: number; rel: string; normRel: string; text?: string; sha256: string }> = []
  const IO_CONCURRENCY = 64
  let cursor = 0
  const hashWorker = async () => {
    while (cursor < opts.files.length) {
      const i = cursor++
      const rel = opts.files[i]!
      const normRel = rel.replace(/\\/g, '/')
      const buf = await readFile(path.join(opts.root, rel))
      const sha256 = sha256Buffer(buf)
      const hit = opts.cache.entries[normRel]
      if (hit && hit.sha256 === sha256) {
        results[i] = hit.value
      } else {
        misses.push({
          idx: i,
          rel,
          normRel,
          sha256,
          text: opts.scanParallel ? undefined : buf.toString('utf8'),
        })
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(IO_CONCURRENCY, Math.max(1, opts.files.length)) }, () => hashWorker()),
  )

  if (misses.length > 0) {
    misses.sort((a, b) => a.idx - b.idx)
    if (opts.scanParallel && misses.length >= threshold) {
      const scanned = await opts.scanParallel(misses.map((m) => m.rel))
      for (let j = 0; j < misses.length; j++) {
        const m = misses[j]!
        const val = scanned[j]!
        results[m.idx] = val
        opts.cache.entries[m.normRel] = { sha256: m.sha256, value: val }
      }
    } else {
      for (const m of misses) {
        const text = m.text ?? readFileSync(path.join(opts.root, m.rel), 'utf8')
        const val = opts.scanOne(m.rel, text)
        results[m.idx] = val
        opts.cache.entries[m.normRel] = { sha256: m.sha256, value: val }
      }
    }
    opts.cache.save()
  }

  return results
}

export async function runGovernanceCjsWorkers<TItem>(opts: {
  entryUrl: string
  exportName: string
  root: string
  files: readonly string[]
  extraArgs?: readonly unknown[]
  maxWorkers?: number
}): Promise<TItem[]> {
  const { Worker } = await import('node:worker_threads')
  const esbuild = (await import('esbuild')).default
  const selfPath = fileURLToPath(opts.entryUrl)
  const out = esbuild.buildSync({
    entryPoints: [selfPath],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { 'import.meta.url': JSON.stringify(opts.entryUrl) },
  })
  const code = out.outputFiles[0]!.text.replace(/^#![^\n]*\n/, '')
  const workers = Math.min(
    opts.maxWorkers ?? 4,
    Math.max(1, os.availableParallelism?.() ?? 2),
    opts.files.length,
  )
  const buckets: string[][] = Array.from({ length: workers }, () => [])
  const bucketIndices: number[][] = Array.from({ length: workers }, () => [])
  for (let i = 0; i < opts.files.length; i++) {
    const b = i % workers
    buckets[b]!.push(opts.files[i]!)
    bucketIndices[b]!.push(i)
  }
  const bootstrap =
    "const { parentPort, workerData } = require('node:worker_threads'); const { createRequire } = require('node:module'); const m = { exports: {} }; new Function('exports', 'require', 'module', '__filename', '__dirname', workerData.code)(m.exports, createRequire(workerData.selfPath), m, workerData.selfPath, workerData.selfDir); parentPort.postMessage(m.exports[workerData.exportName](workerData.root, workerData.files, ...workerData.extraArgs));"
  const batches = await Promise.all(
    buckets.map((files) =>
      files.length === 0
        ? Promise.resolve([] as TItem[])
        : new Promise<TItem[]>((res, rej) => {
            const w = new Worker(bootstrap, {
              eval: true,
              workerData: {
                code,
                exportName: opts.exportName,
                selfPath,
                selfDir: path.dirname(selfPath),
                root: opts.root,
                files,
                extraArgs: opts.extraArgs ?? [],
              },
            })
            w.once('message', res)
            w.once('error', rej)
          }),
    ),
  )
  const results = new Array<TItem>(opts.files.length)
  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b]!
    const indices = bucketIndices[b]!
    for (let j = 0; j < batch.length; j++) {
      results[indices[j]!] = batch[j]!
    }
  }
  return results
}
