import { transcriptProbeSettings } from '../settings/toolProcesses.js'
import {
  parseOrthogonalResumeToken,
  type ParsedOrthogonalResumeToken,
} from '@openclaude/protocol/collaboration'
import { isCc5ResumeId } from './cc5ResumeId.js'
import { isRemoteV4ResumeId } from '../contracts/remoteResumeId.js'
/**
 * Engine-agnostic "is this native resume id still resumable on disk?" probe.
 *
 * Every engine persists its transcript somewhere under a durable volume, and
 * every engine has a stale-resume failure mode when the resume-map points at
 * an id whose transcript never landed (the CLI emitted `session_id` and died
 * before the first frame) or was wiped. Until now each engine handled that
 * differently: CCB and Cursor Sand validated the JSONL and dropped the map,
 * Codex self-healed by starting a fresh thread, Grok/zcode surfaced a stale
 * error. All of them lost the conversation the user could still see, and the
 * gateway fell back to replaying the master history ("已重新加载会话上下文").
 *
 * This module gives sessionManager a single contract:
 *
 *   - `resumeArtifactExists(engine, id, ctx)` — durable artifact present and
 *     non-empty for the id.
 *   - `resumeArtifactMtime(engine, id, ctx)` — for ranking fallback candidates.
 *
 * Callers keep a short history of ids per session (see
 * `sessionManager._resumeHistory`) and walk it newest-first through this probe
 * when the head id is dead, so a container rebuild that produced one empty
 * spawn no longer forces the whole session back to lossy replay.
 *
 * The probe is conservative: unknown engine / unreadable filesystem → `true`
 * (let the engine's own stale detection fire) — the same posture as
 * `SessionManager._ccbJsonlExists`.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { paths } from '@openclaude/storage/paths'

export type ResumeArtifactEngine = 'ccb' | 'cursor' | 'codex' | 'grok' | 'zcode' | 'antigravity' | 'pi'

export interface ResumeArtifactContext {
  /** `$CLAUDE_CONFIG_DIR`; CCB / Cursor Sand JSONL lives under `<dir>/projects/*`. */
  claudeConfigDir?: string
  /** `$CODEX_HOME` or `~/.codex`; rollouts under `<dir>/sessions/YYYY/MM/DD/`. */
  codexHome?: string
  /** `$OPENCLAUDE_HOME` or `paths.home`; grok under `<dir>/grok-build/sessions`, zcode under `<dir>/zcode-cli`. */
  openclaudeHome?: string
  /** Spawn cwd for native Cursor (chats/<md5(cwd)>/<id>/store.db). */
  workspacePath?: string | null
  env?: NodeJS.ProcessEnv
}

export interface ResumeArtifactProbe {
  exists: boolean
  /** Undefined when the engine has no on-disk artifact we know how to locate. */
  mtimeMs?: number
  /** Where we looked (for logs). */
  path?: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ZCODE_SESS_RE = /^sess_[A-Za-z0-9_-]{8,80}$/

function nonEmptyFile(path: string): ResumeArtifactProbe | null {
  try {
    const st = statSync(path)
    if (st.isFile() && st.size > 0) return { exists: true, mtimeMs: st.mtimeMs, path }
    return null
  } catch {
    return null
  }
}

function dirWithContent(path: string): ResumeArtifactProbe | null {
  try {
    const st = statSync(path)
    if (!st.isDirectory()) return null
    const entries = readdirSync(path)
    if (entries.length === 0) return null
    return { exists: true, mtimeMs: st.mtimeMs, path }
  } catch {
    return null
  }
}

function resolveCtx(ctx: ResumeArtifactContext) {
  const env = ctx.env ?? transcriptProbeSettings()
  const claudeConfigDir = ctx.claudeConfigDir ?? env.CLAUDE_CONFIG_DIR?.trim() ?? ''
  const codexHome = ctx.codexHome ?? env.CODEX_HOME?.trim() ?? join(homedir(), '.codex')
  const openclaudeHome = ctx.openclaudeHome ?? env.OPENCLAUDE_HOME?.trim() ?? paths.home
  return { claudeConfigDir, codexHome, openclaudeHome }
}

/** `<CLAUDE_CONFIG_DIR>/projects/<any>/<id>.jsonl` with size > 0. */
export function ccbJsonlArtifact(
  innerId: string,
  claudeConfigDir: string,
): ResumeArtifactProbe | 'unknown' | null {
  // Ids that do not look like the engine's own format cannot be located on
  // disk; leave them to the engine's stale detection instead of evicting.
  if (!UUID_RE.test(innerId)) return 'unknown'
  if (!claudeConfigDir) return 'unknown'
  const projectsDir = join(claudeConfigDir, 'projects')
  if (!existsSync(projectsDir)) return 'unknown'
  let entries: string[]
  try {
    entries = readdirSync(projectsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return 'unknown'
  }
  for (const name of entries) {
    const hit = nonEmptyFile(join(projectsDir, name, `${innerId}.jsonl`))
    if (hit) return hit
  }
  return null
}

/** `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`. */
export function codexRolloutArtifact(
  threadId: string,
  codexHome: string,
): ResumeArtifactProbe | 'unknown' | null {
  if (!UUID_RE.test(threadId)) return 'unknown'
  const root = join(codexHome, 'sessions')
  if (!existsSync(root)) return 'unknown'
  const suffix = `-${threadId.toLowerCase()}.jsonl`
  try {
    for (const y of readdirSync(root)) {
      const yDir = join(root, y)
      for (const m of readdirSync(yDir)) {
        const mDir = join(yDir, m)
        for (const d of readdirSync(mDir)) {
          const dDir = join(mDir, d)
          for (const f of readdirSync(dDir)) {
            if (f.startsWith('rollout-') && f.toLowerCase().endsWith(suffix)) {
              const hit = nonEmptyFile(join(dDir, f))
              if (hit) return hit
            }
          }
        }
      }
    }
  } catch {
    return 'unknown'
  }
  return null
}

/** Non-empty `<cwd-key>/<sessionId>/` under either Grok home.
 *
 * Standard transcripts live in `grok-build/sessions`. Fast (`grok-build-fast`)
 * uses a separate GROK_HOME and writes the same layout under
 * `grok-build/fast/sessions`. Scanning only the standard root makes every
 * Fast follow-up look like a missing transcript. */
export function grokSessionArtifact(
  sessionId: string,
  openclaudeHome: string,
): ResumeArtifactProbe | 'unknown' | null {
  if (!UUID_RE.test(sessionId)) return 'unknown'
  const roots = [
    join(openclaudeHome, 'grok-build', 'sessions'),
    join(openclaudeHome, 'grok-build', 'fast', 'sessions'),
  ]
  const present = roots.filter((root) => existsSync(root))
  if (present.length === 0) return 'unknown'
  let sawUnreadable = false
  for (const root of present) {
    try {
      for (const group of readdirSync(root, { withFileTypes: true })) {
        if (!group.isDirectory()) continue
        const hit = dirWithContent(join(root, group.name, sessionId))
        if (hit) return hit
      }
    } catch {
      sawUnreadable = true
    }
  }
  // A root we could not list is not evidence the transcript is gone.
  if (sawUnreadable) return 'unknown'
  return null
}

/** zcode keeps transcripts inside `<OPENCLAUDE_HOME>/zcode-cli/cli/db/db.sqlite`;
 *  per-session exec scratch under `cli/exec/<sess_id>` is best-effort. We can
 *  only assert "db present" without opening sqlite — treat as unknown so the
 *  CLI's own `Session not found: sess_*` stays the authority. */
export function zcodeSessionArtifact(
  sessionId: string,
  openclaudeHome: string,
): ResumeArtifactProbe | 'unknown' | null {
  if (!ZCODE_SESS_RE.test(sessionId)) return 'unknown'
  const db = join(openclaudeHome, 'zcode-cli', 'cli', 'db', 'db.sqlite')
  if (!existsSync(db)) return null
  const exec = dirWithContent(join(openclaudeHome, 'zcode-cli', 'cli', 'exec', sessionId))
  if (exec) return exec
  return 'unknown'
}

/** Antigravity keeps one SQLite file per conversation under the stable CLI
 * HOME that antigravityPlatform.ts pins (`<OPENCLAUDE_HOME>/antigravity-cli/home`). */
export function antigravitySessionArtifact(
  conversationId: string,
  openclaudeHome: string,
): ResumeArtifactProbe | 'unknown' | null {
  if (!UUID_RE.test(conversationId)) return 'unknown'
  return nonEmptyFile(
    join(openclaudeHome, 'antigravity-cli', 'home', '.gemini', 'antigravity-cli', 'conversations', `${conversationId}.db`),
  )
}

/** Pi stores JSONL transcripts (`<timestamp>_<session-id>.jsonl` or `<session-id>.jsonl`)
 *  under `<OPENCLAUDE_HOME>/pi-agent/sessions/<group>/`. */
export function piSessionArtifact(
  sessionId: string,
  openclaudeHome: string,
): ResumeArtifactProbe | 'unknown' | null {
  const id = sessionId.trim()
  if (!id || id.includes('/') || id.includes('\\') || id.includes('..')) return 'unknown'
  const sessionsRoot = join(openclaudeHome, 'pi-agent', 'sessions')
  if (!existsSync(sessionsRoot)) return 'unknown'
  const lowerExact = `${id.toLowerCase()}.jsonl`
  const lowerSuffix = `_${id.toLowerCase()}.jsonl`
  let sawUnreadable = false
  try {
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      const full = join(sessionsRoot, entry.name)
      if (entry.isFile()) {
        const lower = entry.name.toLowerCase()
        if (lower === lowerExact || lower.endsWith(lowerSuffix)) {
          const hit = nonEmptyFile(full)
          if (hit) return hit
        }
        continue
      }
      if (!entry.isDirectory()) continue
      try {
        for (const child of readdirSync(full, { withFileTypes: true })) {
          if (!child.isFile()) continue
          const lower = child.name.toLowerCase()
          if (lower === lowerExact || lower.endsWith(lowerSuffix)) {
            const hit = nonEmptyFile(join(full, child.name))
            if (hit) return hit
          }
        }
      } catch {
        sawUnreadable = true
      }
    }
  } catch {
    return 'unknown'
  }
  return sawUnreadable ? 'unknown' : null
}

/**
 * Probe a resume id for the engine. Returns `exists:true` for unknown/unprobeable
 * cases (conservative), and `exists:false` only when we positively looked at the
 * durable location and found nothing usable.
 */
export function probeResumeArtifact(
  engine: string,
  resumeId: string,
  ctx: ResumeArtifactContext = {},
): ResumeArtifactProbe {
  // Remote evidence is never inferred from a local Cursor store/JSONL.
  if (isCc5ResumeId(resumeId) || isRemoteV4ResumeId(resumeId)) return { exists: false }
  const { claudeConfigDir, codexHome, openclaudeHome } = resolveCtx(ctx)
  let r: ResumeArtifactProbe | 'unknown' | null
  switch (engine) {
    case 'ccb':
      r = ccbJsonlArtifact(resumeId, claudeConfigDir)
      break
    case 'cursor':
      // Cursor gateway engine is retired; persisted cursor artifacts are no longer resumable.
      r = null
      break
    case 'codex':
      r = codexRolloutArtifact(resumeId, codexHome)
      break
    case 'grok':
      r = grokSessionArtifact(resumeId, openclaudeHome)
      break
    case 'zcode':
      r = zcodeSessionArtifact(resumeId, openclaudeHome)
      break
    case 'antigravity':
      r = antigravitySessionArtifact(resumeId, openclaudeHome)
      break
    case 'pi':
      r = piSessionArtifact(resumeId, openclaudeHome)
      break
    default:
      r = 'unknown'
  }
  if (r === 'unknown') return { exists: true }
  if (r === null) return { exists: false }
  return r
}

export function resumeArtifactExists(
  engine: string,
  resumeId: string,
  ctx: ResumeArtifactContext = {},
): boolean {
  return probeResumeArtifact(engine, resumeId, ctx).exists
}

/** Major-versioned capsule schema contract for production export/import compatibility checks. */
export const ENGINE_CAPSULE_SCHEMA_VERSION = '1.0.0'

const CAPSULE_SUPPORTED_ENGINES: ReadonlySet<string> = new Set<ResumeArtifactEngine>([
  'ccb',
  'cursor',
  'codex',
  'grok',
  'zcode',
  'antigravity',
  'pi',
])

export function isCapsuleSupportedEngine(tag: string): tag is ResumeArtifactEngine {
  return CAPSULE_SUPPORTED_ENGINES.has(tag)
}

/**
 * Resolve the actual on-disk native state root that each engine consumes
 * (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCLAUDE_HOME/antigravity-cli/...`, etc.).
 */
export function resolveEngineNativeStateRoot(
  engine: ResumeArtifactEngine,
  ctx: ResumeArtifactContext = {},
): string {
  const { claudeConfigDir, codexHome, openclaudeHome } = resolveCtx(ctx)
  switch (engine) {
    case 'ccb':
      return claudeConfigDir || join(homedir(), '.claude')
    case 'codex':
      return codexHome
    case 'antigravity':
      return join(openclaudeHome, 'antigravity-cli', 'home', '.gemini', 'antigravity-cli')
    case 'grok':
      return join(openclaudeHome, 'grok-build')
    case 'zcode':
      return join(openclaudeHome, 'zcode-cli')
    case 'pi':
      return join(openclaudeHome, 'pi-agent')
    case 'cursor':
      return join(homedir(), '.cursor')
  }
}

/**
 * Resolves a resume token (`<pureId>`, `orthocapsule:<digest>:<pureId>`, or legacy
 * `remotev4:<operationId>:<pureId>`) into its routing-binding metadata and pure on-disk
 * artifact ownership key (`nativeSessionId`). Returns `null` for `cc5:` or malformed tokens.
 */
export function resolveCapsuleArtifactResumeToken(
  resumeId: string | null | undefined,
): ParsedOrthogonalResumeToken | null {
  if (typeof resumeId !== 'string' || resumeId.length === 0) return null
  if (isCc5ResumeId(resumeId)) return null
  return parseOrthogonalResumeToken(resumeId)
}

/**
 * Strict probe for Tier 1.5 warm-capsule recovery (OCV5-907 B7 / OCV5-1185 B7).
 * Unlike conservative `probeResumeArtifact`, a brand-new clean container volume
 * where `<claudeConfigDir>/projects` or `<codexHome>/sessions` does not yet
 * exist is reported as `'missing'` (NOT `'unknown'` -> `exists:true`), so
 * warm-capsule import runs reliably on fresh volumes.
 *
 * Extracts the pure `nativeSessionId` file-ownership key from valid `remotev4:` /
 * `orthocapsule:` tokens while rejecting malformed or `cc5:` tokens as `'missing'`.
 */
export function probeResumeArtifactForCapsule(
  engine: string,
  resumeId: string,
  ctx: ResumeArtifactContext = {},
): 'present' | 'missing' | 'unprobeable' {
  const resolved = resolveCapsuleArtifactResumeToken(resumeId)
  if (!resolved) return 'missing'
  const artifactId = resolved.nativeSessionId
  const { claudeConfigDir, codexHome, openclaudeHome } = resolveCtx(ctx)
  switch (engine) {
    case 'ccb': {
      if (!UUID_RE.test(artifactId)) return 'unprobeable'
      const root = claudeConfigDir || join(homedir(), '.claude')
      if (!existsSync(join(root, 'projects'))) return 'missing'
      const r = ccbJsonlArtifact(artifactId, root)
      return r === null ? 'missing' : r === 'unknown' ? 'unprobeable' : 'present'
    }
    case 'codex': {
      if (!UUID_RE.test(artifactId)) return 'unprobeable'
      if (!existsSync(join(codexHome, 'sessions'))) return 'missing'
      const r = codexRolloutArtifact(artifactId, codexHome)
      return r === null ? 'missing' : r === 'unknown' ? 'unprobeable' : 'present'
    }
    case 'antigravity': {
      if (!UUID_RE.test(artifactId)) return 'unprobeable'
      const r = antigravitySessionArtifact(artifactId, openclaudeHome)
      return r === null ? 'missing' : r === 'unknown' ? 'unprobeable' : 'present'
    }
    case 'grok': {
      if (!UUID_RE.test(artifactId)) return 'unprobeable'
      const r = grokSessionArtifact(artifactId, openclaudeHome)
      if (r === 'unknown') {
        const roots = [
          join(openclaudeHome, 'grok-build', 'sessions'),
          join(openclaudeHome, 'grok-build', 'fast', 'sessions'),
        ]
        return roots.some((dir) => existsSync(dir)) ? 'unprobeable' : 'missing'
      }
      return r === null ? 'missing' : 'present'
    }
    case 'zcode': {
      if (!ZCODE_SESS_RE.test(artifactId)) return 'unprobeable'
      const db = join(openclaudeHome, 'zcode-cli', 'cli', 'db', 'db.sqlite')
      return nonEmptyFile(db) ? 'present' : 'missing'
    }
    case 'pi': {
      const sessionsRoot = join(openclaudeHome, 'pi-agent', 'sessions')
      if (!existsSync(sessionsRoot)) return 'missing'
      const r = piSessionArtifact(artifactId, openclaudeHome)
      return r === null ? 'missing' : r === 'unknown' ? 'unprobeable' : 'present'
    }
    case 'cursor':
      return 'missing'
    default:
      return 'unprobeable'
  }
}

/** Upper bound on remembered prior ids per session. Small on purpose: this is
 *  a fallback ladder for "the newest id never landed", not an archive. */
export const RESUME_HISTORY_MAX = 4

/**
 * Pick the first id (newest first) whose artifact positively exists. `head` is
 * tried first; `history` is newest-first. Returns undefined when nothing on the
 * ladder is resumable. Ids equal to `head` in history are skipped.
 */
export function pickResumableId(
  engine: string,
  head: string | undefined,
  history: readonly string[],
  ctx: ResumeArtifactContext = {},
): { id: string; fromHistory: boolean; probe: ResumeArtifactProbe } | undefined {
  if (head) {
    const probe = probeResumeArtifact(engine, head, ctx)
    if (probe.exists) return { id: head, fromHistory: false, probe }
  }
  const seen = new Set<string>(head ? [head] : [])
  for (const id of history) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    const probe = probeResumeArtifact(engine, id, ctx)
    // History fallback requires a *positive* hit; an 'unknown' probe on a
    // stale older id would otherwise resurrect something we can't vouch for.
    if (probe.exists && probe.path) return { id, fromHistory: true, probe }
  }
  return undefined
}
