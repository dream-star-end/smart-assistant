/**
 * Cron persistence layer: `cron.yaml`, `last-run.json`, `run-history.json`,
 * `retry-state.json`, durable fsynced occurrence records/tapes, and archived outputs.
 *
 * Reuses `@openclaude/kernel`'s `atomicWriteJson` for JSON state persistence.
 * Dependency direction: imports only `cronTypes.ts`, `cronDelivery.ts`, `logger.ts`.
 */

import { createHash } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { atomicWriteJson } from '@openclaude/kernel'
import { gcCronOccurrenceTapes, paths } from '@openclaude/storage'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  CRON_MAX_ATTEMPTS,
  MAX_RUN_HISTORY_PER_JOB,
  cronDeliveryId,
  stableCronErrorClass,
  type CronDeliveryContext,
  type CronFile,
  type CronJob,
  type CronOccurrenceRecord,
  type CronRetryEntry,
  type CronRunRecord,
} from './cronTypes.js'
import { createLogger } from './logger.js'

const logger = createLogger({ module: 'cron' })

export const LAST_RUN_FILE = join(paths.home, 'cron', 'last-run.json')
export const RETRY_STATE_FILE = join(paths.home, 'cron', 'retry-state.json')
export const RUN_HISTORY_FILE = join(paths.home, 'cron', 'run-history.json')
export const OCCURRENCE_DIR = join(paths.home, 'cron', 'occurrences')
export const OCCURRENCE_SETTLED_DIR = join(paths.home, 'cron', 'occurrences-settled')
export const OCCURRENCE_TAPE_DIR = join(paths.home, 'cron', 'occurrence-tapes')
export const PENDING_NOTICES_DIR = join(paths.home, 'cron', 'pending-notices')

let _writeCounter = 0
let _cronYamlVersion = 0
let _cronYamlLock: Promise<void> = Promise.resolve()
let _runHistoryLock: Promise<void> = Promise.resolve()

/** Monotonic in-process counter bumped on every `cron.yaml` mutation. */
export function getCronYamlVersion(): number {
  return _cronYamlVersion
}

function isEnoentError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT'
}

/** Serialize read-modify-write operations on `cron.yaml` within this process. */
export async function withCronYamlLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = _cronYamlLock
  let release!: () => void
  _cronYamlLock = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    return await fn()
  } finally {
    release()
  }
}

async function withRunHistoryLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = _runHistoryLock
  let release!: () => void
  _runHistoryLock = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    return await fn()
  } finally {
    release()
  }
}

const DEFAULT_JOBS: CronJob[] = [
  {
    id: 'daily-reflection',
    schedule: '17 3 * * *', // 3:17 AM user local time (Asia/Shanghai by default)
    agent: 'main',
    enabled: true,
    deliver: 'local',
    prompt: `You are doing a DAILY REFLECTION pass. It is currently early morning.

1. Run \`oc-memory session-search "<query>"\` in the shell with query terms that cover yesterday's activity (e.g. the current date, common topics).
2. Review the last 5-10 turns you find.
3. Extract durable facts, user preferences, and patterns that should persist across sessions.
4. Save anything worth keeping as Core memory the memdir way (see the \`# Memory\` section of your system prompt): use Write to create a \`memory/<slug>.md\` file with frontmatter (name / description / type = user|feedback|project|reference), then use Edit to append one index line \`- [标题](memory/<slug>.md) — 钩子\` to \`MEMORY.md\`. Prefer updating an existing file over creating a near-duplicate. Be selective — only things that will actually help next time.
5. If you notice a pattern of tasks that could be reused, use \`skill_save\` to distill it into a reusable skill.
6. IMPORTANT: 重点检查今天是否有超过 3 次工具调用的复杂任务。如果有且没有对应 skill,立即用 skill_save 创建。
7. 如果某条 \`memory/<slug>.md\` 正文过于冗长,先用 \`oc-memory archival-add "..."\` 迁到归档记忆,再删掉该文件并同步移除 \`MEMORY.md\` 里对应那一行。
8. Write a SHORT summary of what you learned today (max 200 words).
9. If you learned nothing significant, reply with exactly "[SILENT]" and nothing else.`,
  },
  {
    id: 'weekly-curation',
    schedule: '31 4 * * 0',
    agent: 'main',
    enabled: true,
    deliver: 'local',
    prompt: `You are doing a WEEKLY CURATION pass.

1. Read \`MEMORY.md\` (the Core memory index) and open the \`memory/<slug>.md\` files it points at with Read to see everything currently stored; also Read the shared \`user.md\` user profile.
2. Call \`skill_list()\` to see accumulated skills.
3. Run \`oc-memory archival-search "*"\` to review archival memory entries.
4. Look for:
   - Duplicate or contradictory memory files → Edit one file to consolidate, delete the redundant \`memory/<slug>.md\`, and sync \`MEMORY.md\` (remove its index line).
   - Obsolete facts (outdated preferences, stale technical details) → delete the stale \`memory/<slug>.md\` and remove its \`MEMORY.md\` index line.
   - Index lines pointing at files that no longer exist, or files missing from the index → fix \`MEMORY.md\` so index and files agree.
   - Skills that are too narrow/specific → consider deleting with \`skill_delete\`.
   - Skills with updated_at 超过 30 天 → 检查是否需要刷新或删除。
   - Archival 中过时的知识 → \`oc-memory archival-delete <id>\`。
5. Write a SHORT summary of curation actions taken (max 200 words).
6. If no curation was needed, reply with exactly "[SILENT]".`,
  },
  {
    id: 'skill-check',
    schedule: '47 */6 * * *',
    agent: 'main',
    enabled: true,
    deliver: 'local',
    prompt: `Quick skill extraction pass (every 6 hours). Use the current local time to search.

1. \`oc-memory session-search "<query>"\` with today's date or recent keywords to find conversations from the last 6 hours.
2. If no results, try broader search terms (e.g. common topics the user discusses).
3. For any multi-step task found (3+ tool calls), check \`skill_list()\` for existing coverage.
4. If a useful new skill pattern is found, \`skill_save\` immediately with concrete steps and commands.
5. Also skim \`MEMORY.md\` and open any relevant \`memory/<slug>.md\` — if an entry is stale or incorrect, Edit the file (or delete it and remove its index line).
6. If genuinely nothing new to extract or update, reply with exactly "[SILENT]".`,
  },
  {
    id: 'heartbeat',
    schedule: '13 */4 * * *',
    agent: 'main',
    enabled: true,
    deliver: 'webchat',
    heartbeat: true, // UI hint only — execution is isolated like other cron jobs
    prompt: `Periodic heartbeat check (every 4 hours). You are proactively checking on the user's standing items.

1. Read \`MEMORY.md\` and open any \`memory/<slug>.md\` it points at — scan for time-sensitive items, deadlines, or follow-ups.
2. \`oc-memory archival-search "pending OR reminder OR TODO OR deadline"\` — check for stored reminders/tasks.
3. \`oc-memory session-search "<query>"\` with the current date or recent keywords — look for conversations where the user said "later", "tomorrow", or "remind me".
4. If you find something actionable (missed deadline, pending follow-up, stale reminder), compose a SHORT proactive update for the user.
5. If everything is normal and nothing to report, reply with exactly "HEARTBEAT_OK".
6. DO NOT report that you checked and found nothing — that's what HEARTBEAT_OK is for.`,
  },
]

function canonicalCronSeedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalCronSeedValue)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalCronSeedValue(child)]),
    )
  }
  return value
}

function cronSeedFingerprint(job: CronJob): string {
  return createHash('sha256').update(JSON.stringify(canonicalCronSeedValue(job))).digest('hex')
}

/** Every exact personal DEFAULT_JOBS semantic fingerprint that existed in
 * repository history and could have reached a persistent commercial volume.
 * Generated from the full git history of cron.ts; groups are current/memdir
 * (147a14e8), oc-memory CLI (80697968), original MCP defaults (948f69ab and
 * earlier), plus the two older heartbeat prompt revisions. Do not replace this
 * allowlist with fuzzy id/name matching. */
const KNOWN_DEFAULT_CRON_SEED_FINGERPRINTS = new Set([
  // 147a14e8+
  '1080714f0958de174435357d007ecc2bff95cad6272f8415ff677b37f2b7e81c',
  '4290bc62d5dac58463c532212843042224d97f91dda84f54d563b3018e3711f7',
  'ada7d700379a8de7813cd7f1e94ac4087741f7da85da509696e204e1b00fb0b3',
  '367fb7b20f1a6e56555f52e49ddeb89bef295fd00c633c5c4f1396fcb26dd624',
  // 80697968
  'bc694c21d0d73bc7f5eb3e529ebd8582ad8c3f8f0c93cdf8a7efc0dace5ba0ea',
  '86a297d04726ef85ad3628e84a03eab60ed6f662e1326491df3d190bc1bc76cf',
  'b9f396f9279c17a57a42fe79bf35602cf94bcef24ad963477a6e0c156e2c8e6d',
  'f8d1b45da9c29e8c9fa0d8b07917d32200fba468dbf2bc48573e7573ab3c7332',
  // 948f69ab and earlier production defaults
  '10645f9c4032d6bd43d54463b51ff5f0cef515fb3aa2c989607130fdb9c2c66f',
  '33dd9c4010e3ce17e8ea8f4ffe74e4de1e5c980a1a05e1a05c669a9d88914741',
  '3e732d9b8413b60f618288545674c54fe1678a6f5024a1e7953318c7759099c4',
  'faffde435d553e2b6b637e4c7c87afb1f8a3263c6eedfd718619ffcd59efd88e',
  '98192ae8724857e481c1e961d2082fedeac9ef6bb4155c5d97ab8bcd5d5bc311',
  'f50a77b27538aa330348cf2e88489447abf5249e9a438e4195a3ec342f5bba34',
])

/** Exact legacy seed fingerprint. Commercial containers may remove only an
 * untouched known personal default. Any top-level/nested field addition or
 * edit changes the canonical fingerprint and preserves the user's job. */
export function isUntouchedDefaultCronJob(job: CronJob): boolean {
  return KNOWN_DEFAULT_CRON_SEED_FINGERPRINTS.has(cronSeedFingerprint(job))
}

/** Atomically write a YAML file by writing to a unique .tmp then renaming. */
export async function atomicWriteYaml(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${++_writeCounter}.tmp`
  await writeFile(tmp, stringifyYaml(data))
  await rename(tmp, filePath)
  if (filePath === paths.cronYaml) _cronYamlVersion += 1
}

/**
 * Unlocked read/bootstrap/scrub helper — MUST ONLY be called while holding `withCronYamlLock`.
 */
export async function ensureCronFileUnlocked(): Promise<CronFile> {
  const path = paths.cronYaml
  if (!existsSync(path)) {
    await mkdir(dirname(path), { recursive: true })
    // Controls first-time bootstrap. Existing commercial files are also
    // scrubbed below, but only for exact untouched legacy seed fingerprints.
    // Set OC_SEED_DEFAULT_CRON=0 in v3 commercial containers to skip seeding
    // the personal-version self-reflection jobs (they would burn user credits).
    const seedDefaults = process.env.OC_SEED_DEFAULT_CRON !== '0'
    const initialJobs = seedDefaults ? DEFAULT_JOBS : []
    await atomicWriteYaml(path, { jobs: initialJobs })
    return { jobs: initialJobs }
  }
  try {
    const raw = await readFile(path, 'utf-8')
    const file = parseYaml(raw) as CronFile
    if (!file || !Array.isArray(file.jobs)) return { jobs: [] }
    // Commercial images historically inherited the personal seed before
    // OC_SEED_DEFAULT_CRON=0 was introduced. Remove only byte-for-byte semantic
    // defaults; modified or user-created jobs remain untouched.
    if (process.env.OC_SEED_DEFAULT_CRON === '0') {
      const kept = file.jobs.filter((job) => !isUntouchedDefaultCronJob(job))
      if (kept.length !== file.jobs.length) {
        file.jobs = kept
        await atomicWriteYaml(path, file)
      }
    }
    return file
  } catch {
    return { jobs: [] }
  }
}

export async function ensureCronFile(): Promise<CronFile> {
  const path = paths.cronYaml
  try {
    const raw = await readFile(path, 'utf-8')
    const file = parseYaml(raw) as CronFile
    if (!file || !Array.isArray(file.jobs)) return { jobs: [] }
    if (
      process.env.OC_SEED_DEFAULT_CRON === '0' &&
      file.jobs.some((job) => isUntouchedDefaultCronJob(job))
    ) {
      return withCronYamlLock(() => ensureCronFileUnlocked())
    }
    return file
  } catch (err) {
    if (isEnoentError(err)) {
      return withCronYamlLock(() => ensureCronFileUnlocked())
    }
    return { jobs: [] }
  }
}

/** Helper to update a single job in the cron file under the cron.yaml mutex. */
export async function saveCronFile(_file: CronFile, updatedJob: CronJob): Promise<void> {
  await withCronYamlLock(async () => {
    const latest = await ensureCronFileUnlocked()
    const idx = latest.jobs.findIndex((j) => j.id === updatedJob.id)
    if (idx >= 0) {
      latest.jobs[idx] = updatedJob
      await atomicWriteYaml(paths.cronYaml, latest)
    }
  })
}

export type CronJobDisableExpected = Pick<CronJob, 'schedule' | 'oneshot' | 'createdAt'>

/**
 * Disable a single job in `cron.yaml` without clobbering concurrent edits to other jobs or fields.
 * When `expected` is provided, skips disabling if the job definition has been replaced/rescheduled
 * or converted between oneshot and recurring since execution began.
 */
export async function disableCronJobInFile(
  jobId: string,
  expected?: CronJobDisableExpected,
): Promise<CronFile> {
  return withCronYamlLock(async () => {
    const latest = await ensureCronFileUnlocked()
    const target = latest.jobs.find((j) => j.id === jobId)
    if (target && target.enabled !== false) {
      if (
        expected &&
        (target.schedule !== expected.schedule ||
          Boolean(target.oneshot) !== Boolean(expected.oneshot) ||
          target.createdAt !== expected.createdAt)
      ) {
        return latest
      }
      target.enabled = false
      await atomicWriteYaml(paths.cronYaml, latest)
    }
    return latest
  })
}

/** Remove jobs matching `shouldRemove` from `cron.yaml` under the cron.yaml mutex. */
export async function pruneCronJobsInFile(
  shouldRemove: (job: CronJob) => boolean,
): Promise<{ file: CronFile; removedCount: number }> {
  return withCronYamlLock(async () => {
    const latest = await ensureCronFileUnlocked()
    const before = latest.jobs.length
    latest.jobs = latest.jobs.filter((job) => !shouldRemove(job))
    const removedCount = before - latest.jobs.length
    if (removedCount > 0) {
      await atomicWriteYaml(paths.cronYaml, latest)
    }
    return { file: latest, removedCount }
  })
}

/** Strict loader for read-modify-write paths: only ENOENT is treated as empty; EIO/corrupt JSON throws. */
export async function loadLastRunStrict(): Promise<Record<string, number>> {
  let raw: string
  try {
    raw = await readFile(LAST_RUN_FILE, 'utf-8')
  } catch (err) {
    if (isEnoentError(err)) return {}
    throw err
  }
  const parsed = JSON.parse(raw) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid last-run.json payload')
  }
  return parsed as Record<string, number>
}

export async function loadLastRun(): Promise<Record<string, number>> {
  try {
    return await loadLastRunStrict()
  } catch {
    return {}
  }
}

export async function saveLastRun(map: Record<string, number>): Promise<void> {
  await atomicWriteJson(LAST_RUN_FILE, map, { syncDir: false })
}

function parseRunHistoryObject(parsed: unknown): Record<string, CronRunRecord[]> {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid run-history.json payload')
  }
  const out: Record<string, CronRunRecord[]> = {}
  for (const [jobId, rows] of Object.entries(parsed)) {
    if (!Array.isArray(rows)) continue
    out[jobId] = rows.filter(
      (r): r is CronRunRecord =>
        typeof r === 'object' &&
        r !== null &&
        typeof (r as CronRunRecord).id === 'string' &&
        typeof (r as CronRunRecord).startedAt === 'number' &&
        typeof (r as CronRunRecord).finishedAt === 'number',
    )
  }
  return out
}

/** Strict loader for read-modify-write paths: only ENOENT is treated as empty; EIO/corrupt JSON throws. */
export async function loadRunHistoryStrict(): Promise<Record<string, CronRunRecord[]>> {
  let raw: string
  try {
    raw = await readFile(RUN_HISTORY_FILE, 'utf-8')
  } catch (err) {
    if (isEnoentError(err)) return {}
    throw err
  }
  return parseRunHistoryObject(JSON.parse(raw) as unknown)
}

export async function loadRunHistory(): Promise<Record<string, CronRunRecord[]>> {
  try {
    return await loadRunHistoryStrict()
  } catch {
    return {}
  }
}

export async function saveRunHistory(map: Record<string, CronRunRecord[]>): Promise<void> {
  await atomicWriteJson(RUN_HISTORY_FILE, map, { syncDir: false })
}

export async function appendRunHistory(record: CronRunRecord): Promise<void> {
  await withRunHistoryLock(async () => {
    try {
      const history = await loadRunHistoryStrict()
      const prev = history[record.jobId] ?? []
      history[record.jobId] = [record, ...prev].slice(0, MAX_RUN_HISTORY_PER_JOB)
      await saveRunHistory(history)
    } catch (err) {
      logger.warn(`appendRunHistory failed for ${record.jobId}`, {
        jobId: record.jobId,
        errorClass: stableCronErrorClass(err),
      })
    }
  })
}

export async function removeJobRunHistory(id: string): Promise<void> {
  await withRunHistoryLock(async () => {
    try {
      const history = await loadRunHistoryStrict()
      if (history[id]) {
        delete history[id]
        await saveRunHistory(history)
      }
    } catch {
      // Best-effort cleanup: removing a job must succeed even if run-history.json is unreadable,
      // without overwriting an unreadable ledger with an empty map.
    }
  })
}

function isValidRetryOutputFile(phase: 'execution' | 'delivery', outputFile: unknown): boolean {
  if (phase === 'execution') return true
  return (
    typeof outputFile === 'string' &&
    outputFile === basename(outputFile) &&
    outputFile.length >= 1 &&
    outputFile.length <= 240
  )
}

function isValidRetryNumericFields(
  row: Partial<CronRetryEntry>,
  phase: 'execution' | 'delivery',
): boolean {
  if (!Number.isSafeInteger(row.dueMinuteKey)) return false
  if (!Number.isSafeInteger(row.failures)) return false
  const failures = Number(row.failures)
  if (failures < (phase === 'delivery' ? 0 : 1)) return false
  if (phase !== 'delivery' && failures >= CRON_MAX_ATTEMPTS) return false
  return Number.isSafeInteger(row.nextAttemptAt) && Number(row.nextAttemptAt) >= 0
}

function parseCronRetryEntry(jobId: string, value: unknown): CronRetryEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const row = value as Partial<CronRetryEntry>
  const phase = row.phase === 'delivery' ? 'delivery' : 'execution'
  if (!isValidRetryOutputFile(phase, row.outputFile)) return null
  if (!isValidRetryNumericFields(row, phase)) return null
  if (typeof row.schedule !== 'string' || row.schedule.length > 128) return null
  if (typeof row.code !== 'string' || !/^[A-Z0-9_]{1,64}$/.test(row.code)) return null
  const deliveryId =
    typeof row.deliveryId === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(row.deliveryId)
      ? row.deliveryId
      : cronDeliveryId(jobId, Number(row.dueMinuteKey))
  const deliver =
    typeof row.deliver === 'string' && row.deliver.length >= 1 && row.deliver.length <= 128
      ? row.deliver
      : undefined
  return {
    dueMinuteKey: row.dueMinuteKey!,
    schedule: row.schedule,
    failures: Number(row.failures),
    nextAttemptAt: row.nextAttemptAt!,
    code: row.code,
    phase,
    ...(phase === 'delivery' ? { outputFile: row.outputFile! } : {}),
    ...(deliver ? { deliver } : {}),
    deliveryId,
  }
}

/** Strict loader for read-modify-write paths: only ENOENT is treated as empty; EIO/corrupt JSON throws. */
export async function loadRetryStateStrict(): Promise<Map<string, CronRetryEntry>> {
  let raw: string
  try {
    raw = await readFile(RETRY_STATE_FILE, 'utf8')
  } catch (err) {
    if (isEnoentError(err)) return new Map()
    throw err
  }
  const parsed = JSON.parse(raw) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid retry-state.json payload')
  }
  const out = new Map<string, CronRetryEntry>()
  for (const [jobId, value] of Object.entries(parsed)) {
    const entry = parseCronRetryEntry(jobId, value)
    if (entry) out.set(jobId, entry)
  }
  return out
}

export async function loadRetryState(): Promise<Map<string, CronRetryEntry>> {
  try {
    return await loadRetryStateStrict()
  } catch {
    return new Map()
  }
}

export async function saveRetryState(map: Map<string, CronRetryEntry>): Promise<void> {
  await atomicWriteJson(RETRY_STATE_FILE, Object.fromEntries(map), { syncDir: false })
}

export function occurrencePath(deliveryId: string): string {
  return join(OCCURRENCE_DIR, `${deliveryId}.json`)
}

export function durableJsonWrite(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${++_writeCounter}.tmp`
  const fd = openSync(temporary, 'w', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, filePath)
  const dir = openSync(dirname(filePath), 'r')
  try {
    fsyncSync(dir)
  } finally {
    closeSync(dir)
  }
}

export function writeOccurrence(record: CronOccurrenceRecord): void {
  durableJsonWrite(occurrencePath(record.deliveryId), record)
}

export function settleOccurrence(
  record: CronOccurrenceRecord,
  state: 'delivered' | 'delivery_terminal' | 'execution_terminal' | 'needs_confirmation' = 'delivered',
): void {
  writeOccurrence({ ...record, state, updatedAt: Date.now() })
  mkdirSync(OCCURRENCE_SETTLED_DIR, { recursive: true })
  renameSync(
    occurrencePath(record.deliveryId),
    join(OCCURRENCE_SETTLED_DIR, `${record.deliveryId}.json`),
  )
  for (const directory of [OCCURRENCE_DIR, OCCURRENCE_SETTLED_DIR]) {
    const fd = openSync(directory, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
}

export function readOccurrence(deliveryId: string): CronOccurrenceRecord | null {
  try {
    const raw = JSON.parse(readFileSync(occurrencePath(deliveryId), 'utf8')) as CronOccurrenceRecord
    return raw?.version === 1 && raw.deliveryId === deliveryId ? raw : null
  } catch {
    return null
  }
}

export type SettledOccurrenceReadResult =
  | { status: 'missing' }
  | { status: 'settled'; record: CronOccurrenceRecord }
  | { status: 'error'; error: unknown }

/**
 * Strictly inspect `occurrences-settled/` for a durable terminal receipt.
 * Distinguishes ENOENT (`missing`) from I/O or JSON parse failures (`error`) so callers
 * fail closed instead of treating an unreadable receipt as non-existent.
 */
export function readSettledOccurrenceStrict(deliveryId: string): SettledOccurrenceReadResult {
  const filePath = join(OCCURRENCE_SETTLED_DIR, `${deliveryId}.json`)
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (err) {
    if (isEnoentError(err)) return { status: 'missing' }
    return { status: 'error', error: err }
  }
  try {
    const raw = JSON.parse(text) as CronOccurrenceRecord
    if (raw?.version === 1 && raw.deliveryId === deliveryId) {
      return { status: 'settled', record: raw }
    }
    return { status: 'error', error: new Error('Invalid settled occurrence payload') }
  } catch (err) {
    return { status: 'error', error: err }
  }
}

/** Read a durable terminal receipt from `occurrences-settled/` if this deliveryId already settled. */
export function readSettledOccurrence(deliveryId: string): CronOccurrenceRecord | null {
  const res = readSettledOccurrenceStrict(deliveryId)
  return res.status === 'settled' ? res.record : null
}

/** Remove an unexecuted `prepared` occurrence (e.g. when a deferred job is deleted or rescheduled). */
export function deletePreparedOccurrence(deliveryId: string): void {
  try {
    const record = readOccurrence(deliveryId)
    if (record?.state === 'prepared') {
      unlinkSync(occurrencePath(deliveryId))
    }
  } catch {
    // Best-effort cleanup of stale prepared occurrences.
  }
}

export interface PersistedRecoveryNotice {
  version: 1
  job: CronJob
  deliveryContext: CronDeliveryContext
  createdAt: number
}

export function writePendingConfirmationNotice(notice: {
  job: CronJob
  deliveryContext: CronDeliveryContext
}): void {
  const filePath = join(PENDING_NOTICES_DIR, `${notice.deliveryContext.deliveryId}.json`)
  const payload: PersistedRecoveryNotice = {
    version: 1,
    job: { ...notice.job },
    deliveryContext: { ...notice.deliveryContext },
    createdAt: Date.now(),
  }
  durableJsonWrite(filePath, payload)
}

export async function deletePendingConfirmationNotice(deliveryId: string): Promise<void> {
  const filePath = join(PENDING_NOTICES_DIR, `${deliveryId}.json`)
  try {
    await unlink(filePath)
  } catch (err) {
    if (!isEnoentError(err)) {
      logger.warn(`failed to delete pending confirmation notice ${deliveryId}`, {
        deliveryId,
        errorClass: stableCronErrorClass(err),
      })
    }
  }
}

export async function loadPendingConfirmationNotices(): Promise<
  Array<{ job: CronJob; deliveryContext: CronDeliveryContext }>
> {
  if (!existsSync(PENDING_NOTICES_DIR)) return []
  let names: string[]
  try {
    names = await readdir(PENDING_NOTICES_DIR)
  } catch {
    return []
  }
  const out: Array<{ job: CronJob; deliveryContext: CronDeliveryContext }> = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = JSON.parse(
        await readFile(join(PENDING_NOTICES_DIR, name), 'utf8'),
      ) as PersistedRecoveryNotice
      if (
        raw?.version === 1 &&
        raw.job &&
        typeof raw.job.id === 'string' &&
        raw.deliveryContext &&
        typeof raw.deliveryContext.deliveryId === 'string' &&
        name === `${raw.deliveryContext.deliveryId}.json`
      ) {
        out.push({ job: raw.job, deliveryContext: raw.deliveryContext })
      }
    } catch {
      // Ignore unreadable/corrupt notice files so they do not block scheduling.
    }
  }
  return out
}

export function appendOccurrenceTape(deliveryId: string, event: unknown): number {
  mkdirSync(OCCURRENCE_TAPE_DIR, { recursive: true })
  const filePath = join(OCCURRENCE_TAPE_DIR, `${deliveryId}.jsonl`)
  const fd = openSync(filePath, 'a', 0o600)
  try {
    appendFileSync(fd, `${JSON.stringify({ observedAt: Date.now(), event })}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  const record = readOccurrence(deliveryId)
  return (record?.tapeEvents ?? 0) + 1
}

export function readOccurrenceTape(deliveryId: string): unknown[] {
  try {
    return readFileSync(join(OCCURRENCE_TAPE_DIR, `${deliveryId}.jsonl`), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: unknown })
      .map((row) => row.event)
  } catch {
    return []
  }
}

export async function loadOccurrenceRecords(): Promise<CronOccurrenceRecord[]> {
  if (!existsSync(OCCURRENCE_DIR)) return []
  const records: CronOccurrenceRecord[] = []
  for (const name of await readdir(OCCURRENCE_DIR)) {
    if (!name.endsWith('.json')) continue
    try {
      const row = JSON.parse(
        await readFile(join(OCCURRENCE_DIR, name), 'utf8'),
      ) as CronOccurrenceRecord
      if (
        row?.version === 1 &&
        typeof row.deliveryId === 'string' &&
        name === `${row.deliveryId}.json` &&
        typeof row.jobId === 'string' &&
        Number.isSafeInteger(row.dueMinuteKey) &&
        typeof row.schedule === 'string' &&
        typeof row.sessionKey === 'string'
      ) {
        records.push(row)
      }
    } catch {
      // Invalid/torn records are fail-closed and never authorize execution.
    }
  }
  return records
}

export async function archiveCronOutput(jobId: string, content: string): Promise<string> {
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const outPath = join(paths.cronOutputsDir, `${jobId}-${ts}.md`)
  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, content)
  return basename(outPath)
}

export async function readArchivedCronOutput(outputFile: string): Promise<string> {
  return readFile(join(paths.cronOutputsDir, outputFile), 'utf8')
}

/** Delete output files and terminal occurrence tapes older than 7 days. */
export async function cleanupOldCronOutputs(): Promise<void> {
  const dir = paths.cronOutputsDir
  if (existsSync(dir)) {
    const cutoff = Date.now() - 7 * 24 * 3600_000
    try {
      for (const f of await readdir(dir)) {
        const fp = join(dir, f)
        if ((await stat(fp)).mtimeMs < cutoff) await unlink(fp)
      }
    } catch {
      // Best-effort cleanup of expired cron output files.
    }
  }
  await gcCronOccurrenceTapes().catch(() => {
    // Best-effort GC of settled occurrence tapes.
  })
}
