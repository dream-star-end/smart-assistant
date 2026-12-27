/**
 * Wave 2 resumed-turn preparation caches for AntigravityAdapter (OCV5-1133).
 *
 * 1. `AntigravityComposeCache`: caches `composePlatformContent` results in memory
 *    keyed by a fail-closed fingerprint covering config, model/effort/mode/workspace,
 *    MCP tools/toolsets, identity/repo snapshots, memory rules, privacy policy, and
 *    fast filesystem mtime/size stamps (SOUL/CLAUDE/USER/MEMORY/skills/agents).
 * 2. `AntigravityTrajectoryBaselineCache`: caches resumed conversation `MAX(idx)`
 *    baselines keyed by `(conversationsDir, conversationId, cliPath)` + SQLite `.db`
 *    and `-wal` stat stamps, and advances incrementally via PK-indexed `idx >= ?`
 *    when the conversation DB grows between turns.
 */
import { antigravityCacheTtlSetting, antigravityComposeSettings } from '../../gatewayRuntimeSettings.js'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { promptPrivacyFingerprint } from '../../contracts/enginePromptPrivacy.js'
import type { AntigravityNativeBinding } from '../antigravityNativeTrajectory.js'
import { CONVERSATION_ID_RE } from './types.js'

export interface ComposedPlatformContent {
  readonly content: string
  readonly inputsKey: string | null
  readonly slotHashes: Record<string, string> | null
  readonly contentSha256: string | null
  readonly totalBytes: number
}

export interface ComposeFingerprintInput {
  /** Only the path lookups used by the cache. No storage client or runtime import. */
  readonly assetPaths: Pick<typeof import('@openclaude/storage').paths,
    'agentDir' | 'agentMemoryDir' | 'agentMemoryMd' | 'agentSkillsDir' | 'projectSkillsDir' |
    'agentClaudeMd' | 'sharedUserMd' | 'agentsDir'>
  readonly openClaudeHome: string
  readonly agentId: string
  readonly sessionKey: string
  readonly sessionId?: string
  readonly projectId?: string
  readonly persona?: string
  readonly model?: string
  readonly effort?: string
  readonly readOnly: boolean
  readonly hermeticNoTools: boolean
  readonly cwd: string
  readonly cwdSource: string
  readonly sessionRepoOverlay?: unknown
  readonly availableMcpTools: readonly string[]
  readonly toolsets?: readonly string[]
  readonly identityCompatFingerprint?: string | null
  readonly repoSnapshot?: unknown
  readonly skillEvalMode?: boolean
  readonly skillEvalExclude?: string
  readonly skillEvalDraft?: { name: string; dir: string }
  readonly memoryInstructionsFingerprint?: string | null
  readonly promptPolicy?: unknown
  readonly assistantOrchestrator?: boolean
  readonly env?: NodeJS.ProcessEnv
}

export const DEFAULT_PROMPT_CACHE_TTL_MS = 5 * 60_000
const MAX_SKILL_DIR_STAT_ENTRIES = 64
const BASELINE_CACHE_MAX_ENTRIES = 256

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function statPathSignature(targetPath: string | null | undefined): string {
  if (!targetPath) return 'none'
  try {
    const st = lstatSync(targetPath)
    return `${st.dev}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}:${Math.trunc(st.ctimeMs)}:${st.mode}`
  } catch {
    return 'missing'
  }
}

/** Fast bounded stat of a skills directory (dir mtime + direct child SKILL.md mtimes). */
function statSkillsDirSignature(dirPath: string | null | undefined): string {
  if (!dirPath) return 'none'
  const rootSig = statPathSignature(dirPath)
  if (rootSig === 'missing') return 'missing'
  try {
    const entries = readdirSync(dirPath).sort()
    const capped = entries.length <= MAX_SKILL_DIR_STAT_ENTRIES
      ? entries
      : entries.slice(0, MAX_SKILL_DIR_STAT_ENTRIES)
    const parts = [rootSig, String(entries.length)]
    for (const name of capped) {
      const childDir = join(dirPath, name)
      parts.push(`${name}=${statPathSignature(childDir)}:${statPathSignature(join(childDir, 'SKILL.md'))}`)
    }
    return sha256Hex(parts.join('|')).slice(0, 24)
  } catch {
    return rootSig
  }
}

export function resolveAntigravityPromptCacheTtlMs(env?: NodeJS.ProcessEnv): number {
  const raw = antigravityCacheTtlSetting(env)?.trim()
  if (!raw) return DEFAULT_PROMPT_CACHE_TTL_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_PROMPT_CACHE_TTL_MS
  return Math.floor(parsed)
}

export function buildComposePlatformFingerprint(input: ComposeFingerprintInput): string {
  const env = antigravityComposeSettings(input.env)
  const paths = input.assetPaths
  const agentDir = paths.agentDir(input.agentId)
  const memoryDir = paths.agentMemoryDir(input.agentId)
  const memoryMd = paths.agentMemoryMd(input.agentId)
  const agentSkillsDir = paths.agentSkillsDir(input.agentId)
  const projectSkillsDir = input.projectId ? paths.projectSkillsDir(input.projectId) : null
  const baselineSkillsDir = env.OPENCLAUDE_BASELINE_SKILLS_DIR?.trim() || null
  const platformPromptsDir = env.OPENCLAUDE_PLATFORM_PROMPTS_DIR?.trim() || null
  const draftSkillMd = input.skillEvalDraft?.dir ? join(input.skillEvalDraft.dir, 'SKILL.md') : null

  const fsStamps = {
    persona: statPathSignature(input.persona),
    soul: statPathSignature(agentDir ? join(agentDir, 'SOUL.md') : null),
    claudeMd: statPathSignature(paths.agentClaudeMd(input.agentId)),
    memoryMd: statPathSignature(memoryMd),
    memoryDir: statPathSignature(memoryDir),
    sharedUserMd: statPathSignature(paths.sharedUserMd),
    agentSkills: statSkillsDirSignature(agentSkillsDir),
    projectSkills: statSkillsDirSignature(projectSkillsDir),
    baselineSkills: statSkillsDirSignature(baselineSkillsDir),
    platformPrompts: statPathSignature(platformPromptsDir),
    agentsDir: statPathSignature(paths.agentsDir),
    agentsJson: statPathSignature(join(input.openClaudeHome, 'agents.json')),
    configJson: statPathSignature(join(input.openClaudeHome, 'openclaude.json')),
    draftSkillMd: statPathSignature(draftSkillMd),
  }

  return sha256Hex(
    JSON.stringify([
      'agy-compose-v1',
      input.openClaudeHome,
      input.agentId,
      input.sessionKey,
      input.sessionId ?? null,
      input.projectId ?? null,
      input.persona ?? null,
      input.model ?? null,
      input.effort ?? null,
      input.readOnly,
      input.hermeticNoTools,
      input.cwd,
      input.cwdSource,
      input.sessionRepoOverlay ?? null,
      [...input.availableMcpTools].sort(),
      [...(input.toolsets ?? [])].sort(),
      input.identityCompatFingerprint ?? null,
      input.repoSnapshot ?? null,
      Boolean(input.skillEvalMode),
      input.skillEvalExclude ?? null,
      input.skillEvalDraft ?? null,
      input.memoryInstructionsFingerprint ?? null,
      promptPrivacyFingerprint(input.promptPolicy, input.sessionId),
      env.OC_USER_ROLE ?? null,
      env.OPENCLAUDE_HOME ?? null,
      platformPromptsDir,
      baselineSkillsDir,
      fsStamps,
      ...(input.assistantOrchestrator ? ['assistant_orchestrator'] : []),
    ]),
  )
}

export class AntigravityComposeCache {
  private entry: {
    fingerprint: string
    composed: ComposedPlatformContent
    cachedAt: number
  } | null = null
  private lastPersistedRunContextKey: string | null = null
  private hitsCount = 0
  private missesCount = 0

  get(fingerprint: string, now = Date.now(), env?: NodeJS.ProcessEnv): ComposedPlatformContent | null {
    const ttlMs = resolveAntigravityPromptCacheTtlMs(env)
    if (ttlMs <= 0 || !this.entry) {
      this.missesCount += 1
      return null
    }
    if (this.entry.fingerprint !== fingerprint || now - this.entry.cachedAt > ttlMs) {
      this.missesCount += 1
      return null
    }
    this.hitsCount += 1
    return this.entry.composed
  }

  set(fingerprint: string, composed: ComposedPlatformContent, now = Date.now()): void {
    this.entry = { fingerprint, composed, cachedAt: now }
  }

  shouldPersistRunContext(key: string): boolean {
    return this.lastPersistedRunContextKey !== key
  }

  markRunContextPersisted(key: string): void {
    this.lastPersistedRunContextKey = key
  }

  invalidate(): void {
    this.entry = null
    this.lastPersistedRunContextKey = null
  }

  stats(): { hits: number; misses: number; hasEntry: boolean } {
    return { hits: this.hitsCount, misses: this.missesCount, hasEntry: this.entry !== null }
  }
}

export interface FileStamp {
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

const MISSING_STAMP: FileStamp = Object.freeze({ dev: -1, ino: -1, size: -1, mtimeMs: -1, ctimeMs: -1 })

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  )
}

function statFileStamp(filePath: string, rejectSymlink: boolean): FileStamp | null {
  try {
    const st = lstatSync(filePath)
    if (rejectSymlink && st.isSymbolicLink()) return null
    if (!st.isFile()) return null
    return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs }
  } catch {
    return null
  }
}

function statConversationDbFiles(
  conversationsDir: string,
  conversationId: string,
): { resolvedDir: string; dbPath: string; dbStamp: FileStamp; walStamp: FileStamp } | null {
  if (!CONVERSATION_ID_RE.test(conversationId)) return null
  let resolvedDir: string
  try {
    resolvedDir = realpathSync(conversationsDir)
  } catch {
    return null
  }
  const dbPath = join(resolvedDir, `${conversationId}.db`)
  const dbStamp = statFileStamp(dbPath, true)
  if (!dbStamp) return null
  try {
    if (realpathSync(dbPath) !== dbPath) return null
  } catch {
    return null
  }
  const walStamp = statFileStamp(`${dbPath}-wal`, true) ?? MISSING_STAMP
  return { resolvedDir, dbPath, dbStamp, walStamp }
}

interface CachedBaselineEntry {
  readonly resolvedDir: string
  readonly conversationId: string
  readonly cliPath: string
  readonly dbStamp: FileStamp
  readonly walStamp: FileStamp
  readonly binding: AntigravityNativeBinding
  readonly updatedAt: number
}

export type BaselineLookupResult =
  | { readonly hit: 'exact'; readonly binding: AntigravityNativeBinding }
  | { readonly hit: 'incremental'; readonly binding: AntigravityNativeBinding }
  | { readonly hit: 'miss' }

export class AntigravityTrajectoryBaselineCache {
  private readonly entries = new Map<string, CachedBaselineEntry>()
  private exactHits = 0
  private incrementalHits = 0
  private misses = 0
  private incrementalQueries = 0

  private keyOf(resolvedDir: string, conversationId: string, cliPath: string): string {
    return `${resolvedDir}\0${conversationId}\0${cliPath}`
  }

  private setEntry(key: string, entry: CachedBaselineEntry): void {
    if (this.entries.has(key)) {
      this.entries.delete(key)
    } else if (this.entries.size >= BASELINE_CACHE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(key, entry)
  }

  lookupResumed(
    conversationsDir: string,
    conversationId: string,
    cliPath: string,
  ): BaselineLookupResult {
    const statInfo = statConversationDbFiles(conversationsDir, conversationId)
    if (!statInfo) {
      this.misses += 1
      return { hit: 'miss' }
    }
    const key = this.keyOf(statInfo.resolvedDir, conversationId, cliPath)
    const cached = this.entries.get(key)
    if (!cached || cached.binding.baseline === null) {
      this.misses += 1
      return { hit: 'miss' }
    }

    if (sameStamp(cached.dbStamp, statInfo.dbStamp) && sameStamp(cached.walStamp, statInfo.walStamp)) {
      this.exactHits += 1
      return { hit: 'exact', binding: cached.binding }
    }

    // DB file replaced (different dev/ino) -> fail closed to full prepare.
    if (cached.dbStamp.dev !== statInfo.dbStamp.dev || cached.dbStamp.ino !== statInfo.dbStamp.ino) {
      this.entries.delete(key)
      this.misses += 1
      return { hit: 'miss' }
    }

    // Same DB inode grew/updated (e.g. previous turn appended steps): advance baseline incrementally
    // via PK-indexed `idx >= ?` instead of scanning conversationsDir or hashing the binary.
    const nextBaseline = this.queryIncrementalBaseline(statInfo.dbPath, statInfo.dbStamp, cached.binding.baseline)
    if (nextBaseline === null) {
      this.entries.delete(key)
      this.misses += 1
      return { hit: 'miss' }
    }
    const updatedBinding: AntigravityNativeBinding = Object.freeze({
      baseline: nextBaseline,
      binaryVerified: cached.binding.binaryVerified,
      ...(cached.binding.reason ? { reason: cached.binding.reason } : {}),
    })
    this.setEntry(key, {
      resolvedDir: statInfo.resolvedDir,
      conversationId,
      cliPath,
      dbStamp: statInfo.dbStamp,
      walStamp: statInfo.walStamp,
      binding: updatedBinding,
      updatedAt: Date.now(),
    })
    this.incrementalHits += 1
    return { hit: 'incremental', binding: updatedBinding }
  }

  private queryIncrementalBaseline(dbPath: string, expectedStamp: FileStamp, minBaseline: number): number | null {
    let db: Database.Database | null = null
    try {
      this.incrementalQueries += 1
      db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 500 })
      db.pragma('query_only = ON')
      const row = db
        .prepare('SELECT MAX(idx) AS maxIdx FROM steps WHERE idx >= ?')
        .get(Math.max(0, minBaseline)) as { maxIdx?: unknown } | undefined
      const after = statFileStamp(dbPath, true)
      if (!after || after.dev !== expectedStamp.dev || after.ino !== expectedStamp.ino) return null
      const maxIdx = row?.maxIdx
      if (maxIdx === null || maxIdx === undefined) {
        // Table has no rows >= minBaseline; verify if empty when minBaseline was -1, else fail closed.
        return minBaseline === -1 ? -1 : null
      }
      if (typeof maxIdx !== 'number' || !Number.isSafeInteger(maxIdx) || maxIdx < minBaseline) {
        return null
      }
      return maxIdx
    } catch {
      return null
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  recordPrepared(
    conversationsDir: string,
    conversationId: string,
    cliPath: string,
    binding: AntigravityNativeBinding,
  ): void {
    if (binding.baseline === null) return
    const statInfo = statConversationDbFiles(conversationsDir, conversationId)
    if (!statInfo) return
    const key = this.keyOf(statInfo.resolvedDir, conversationId, cliPath)
    this.setEntry(key, {
      resolvedDir: statInfo.resolvedDir,
      conversationId,
      cliPath,
      dbStamp: statInfo.dbStamp,
      walStamp: statInfo.walStamp,
      binding,
      updatedAt: Date.now(),
    })
  }

  /** Record a settled turn's observed max step_index alongside the current DB stamp. */
  recordSettledBaseline(
    conversationsDir: string,
    conversationId: string,
    cliPath: string,
    observedMaxStepIndex: number,
    binaryVerified: boolean,
  ): void {
    if (!Number.isSafeInteger(observedMaxStepIndex) || observedMaxStepIndex < -1) return
    const statInfo = statConversationDbFiles(conversationsDir, conversationId)
    if (!statInfo) return
    const key = this.keyOf(statInfo.resolvedDir, conversationId, cliPath)
    const existing = this.entries.get(key)
    const effectiveBaseline =
      existing && existing.binding.baseline !== null
        ? Math.max(existing.binding.baseline, observedMaxStepIndex)
        : observedMaxStepIndex
    const binding: AntigravityNativeBinding = Object.freeze({
      baseline: effectiveBaseline,
      binaryVerified,
    })
    this.setEntry(key, {
      resolvedDir: statInfo.resolvedDir,
      conversationId,
      cliPath,
      dbStamp: statInfo.dbStamp,
      walStamp: statInfo.walStamp,
      binding,
      updatedAt: Date.now(),
    })
  }

  invalidate(conversationId?: string): void {
    if (!conversationId) {
      this.entries.clear()
      return
    }
    for (const [key, entry] of this.entries) {
      if (entry.conversationId === conversationId) {
        this.entries.delete(key)
      }
    }
  }

  stats(): {
    exactHits: number
    incrementalHits: number
    misses: number
    incrementalQueries: number
    size: number
  } {
    return {
      exactHits: this.exactHits,
      incrementalHits: this.incrementalHits,
      misses: this.misses,
      incrementalQueries: this.incrementalQueries,
      size: this.entries.size,
    }
  }

  resetStats(): void {
    this.exactHits = 0
    this.incrementalHits = 0
    this.misses = 0
    this.incrementalQueries = 0
  }
}

export const sharedAntigravityTrajectoryBaselineCache = new AntigravityTrajectoryBaselineCache()
