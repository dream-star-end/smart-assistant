/**
 * Context Governance Control-Plane HTTP API (OCV5-840).
 *
 * Exposes read/write endpoints for:
 *  - GET  /api/agents/:id/context-health
 *  - POST /api/agents/:id/context-hygiene/run
 *  - GET  /api/agents/:id/context-hygiene/history
 *  - GET  /api/agents/:id/memory/archive
 *  - POST /api/agents/:id/memory/archive
 *  - POST /api/agents/:id/memory/archive/restore
 *  - GET  /api/skills/archive
 *  - POST /api/skills/:name/archive
 *  - POST /api/skills/archive/restore
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename } from 'node:path'
import { createLimitRegistry, isRecord, readBoundedJson, sendJson as kernelSendJson } from '@openclaude/kernel'
import { isHiddenSystemAgentId, withUserError } from '@openclaude/protocol'
import type { SkillUsageDbLike } from '@openclaude/storage'

type GovernancePort = Pick<typeof import('@openclaude/storage'),
  | 'archiveMemoryFiles'
  | 'archiveUserSkill'
  | 'buildContextHealthReport'
  | 'createMemoryDirForAgentDir'
  | 'getSessionsDb'
  | 'listArchivedMemories'
  | 'listArchivedSkills'
  | 'listContextHygieneHistory'
  | 'MEMORY_FILE_RE'
  | 'paths'
  | 'recordMemoryUsageEvent'
  | 'restoreArchivedMemories'
  | 'restoreArchivedSkills'
  | 'runContextJanitor'
>

const bodyLimits = createLimitRegistry()
bodyLimits.register({
  id: 'gateway.context_governance.max_json_body_bytes',
  domain: 'gateway.context_governance', owner: 'gateway',
  value: 256 * 1024, unit: 'bytes', tier: 'L1_protocol', onHit: 'fail_loud',
  rationale: 'Bound JSON decoding for archive and hygiene requests before processing any mutation.',
})
const MAX_JSON_BODY_BYTES = bodyLimits.resolve('gateway.context_governance.max_json_body_bytes')

export interface ContextHealthApiDeps {
  agentDir?: (agentId: string) => string
  userProfilePath?: string
  skillsDir?: string
  getSessionsDb?: () => Promise<SkillUsageDbLike | undefined>
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  kernelSendJson(res, code, withUserError(body, code))
}

function sendError(res: ServerResponse, code: number, error: string): void {
  sendJson(res, code, { error })
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  let parsed: unknown
  try {
    parsed = await readBoundedJson(req, MAX_JSON_BODY_BYTES, { emptyValue: {} })
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'PAYLOAD_TOO_LARGE') {
      throw new Error('PAYLOAD_TOO_LARGE')
    }
    throw new Error('INVALID_JSON')
  }
  if (!isRecord(parsed)) {
    throw new Error('INVALID_JSON')
  }
  return parsed
}

async function resolveOptionalDb(port: GovernancePort, deps?: ContextHealthApiDeps): Promise<SkillUsageDbLike | undefined> {
  try {
    return deps?.getSessionsDb ? await deps.getSessionsDb() : await port.getSessionsDb()
  } catch {
    return undefined
  }
}

function resolveAgentDir(port: GovernancePort, agentId: string, deps?: ContextHealthApiDeps): string {
  return deps?.agentDir ? deps.agentDir(agentId) : port.paths.agentDir(agentId)
}

function resolveSkillsDir(port: GovernancePort, deps?: ContextHealthApiDeps): string {
  return deps?.skillsDir ?? port.paths.sharedSkillsDir
}

function resolveUserProfilePath(port: GovernancePort, deps?: ContextHealthApiDeps): string {
  return deps?.userProfilePath ?? port.paths.sharedUserMd
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' && typeof val !== 'string') return fallback
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

// GET /api/agents/:id/context-health[?scope=memory]
async function handleAgentContextHealth(
  port: GovernancePort,
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  url: URL,
  deps?: ContextHealthApiDeps,
): Promise<void> {
  if (isHiddenSystemAgentId(agentId)) return sendError(res, 404, 'agent not found')
  if (req.method !== 'GET') return sendError(res, 405, 'method not allowed')
  const coldSkillDays = clampInt(url.searchParams.get('coldSkillDays'), 60, 7, 365)
  const scope = url.searchParams.get('scope') === 'memory' ? 'memory' : 'all'
  const sessionsDb = await resolveOptionalDb(port, deps)
  const report = await port.buildContextHealthReport({
    agentId,
    agentDir: resolveAgentDir(port, agentId, deps),
    userProfilePath: resolveUserProfilePath(port, deps),
    skillsDir: scope === 'memory' ? undefined : resolveSkillsDir(port, deps),
    sessionsDb,
    coldSkillDays,
  })
  if (scope === 'memory') {
    const slots = report.slots.filter((slot) => slot.id !== 'skills')
    const slimCandidates = report.slimCandidates.filter(
      (c) => c.kind !== 'cold_skill' && c.kind !== 'oversized_skill' && c.kind !== 'skill_history',
    )
    const totalBytes = slots.reduce((sum, slot) => sum + slot.bytes, 0)
    const reclaimableBytes = slimCandidates
      .filter((c) => c.actionable)
      .reduce((sum, c) => sum + c.bytes, 0)
    const status = slots.some((slot) => slot.status === 'critical')
      ? 'critical'
      : slots.some((slot) => slot.status === 'warning')
        ? 'warning'
        : 'healthy'
    sendJson(res, 200, {
      ...report,
      scope: 'memory',
      status,
      totalBytes,
      reclaimableBytes,
      slots,
      slimCandidates,
      summary: {
        ...report.summary,
        activeSkillCount: 0,
        activeSkillBytes: 0,
        coldSkillCount: 0,
        oversizedSkillCount: 0,
        skillHistoryCount: 0,
        skillHistoryBytes: 0,
        archivedSkillCount: 0,
      },
    })
    return
  }
  sendJson(res, 200, report)
}

// POST /api/agents/:id/memory/files/batch-delete
async function handleAgentMemoryFilesBatchDelete(
  port: GovernancePort,
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  deps?: ContextHealthApiDeps,
): Promise<void> {
  if (isHiddenSystemAgentId(agentId)) return sendError(res, 404, 'agent not found')
  if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
  let body: Record<string, unknown>
  try {
    body = await readJsonObject(req)
  } catch (err) {
    const code = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400
    return sendError(res, code, 'invalid JSON body')
  }
  if (!Array.isArray(body.files) || body.files.length === 0) {
    return sendError(res, 400, 'files array is required')
  }
  const md = port.createMemoryDirForAgentDir(resolveAgentDir(port, agentId, deps), agentId)
  const deleted: string[] = []
  const failed: Array<{ file: string; error: string }> = []
  const seen = new Set<string>()
  for (const raw of body.files) {
    if (typeof raw !== 'string' || !raw.trim()) {
      failed.push({ file: String(raw ?? ''), error: 'invalid memory file name' })
      continue
    }
    const safe = basename(raw)
    if (safe !== raw || !port.MEMORY_FILE_RE.test(safe)) {
      failed.push({ file: raw, error: 'invalid memory file name' })
      continue
    }
    if (seen.has(safe)) continue
    seen.add(safe)
    try {
      const removed = await md.remove(safe)
      if (!removed) {
        failed.push({ file: safe, error: 'memory file not found' })
        continue
      }
      deleted.push(safe)
      if (!deps) {
        await port.recordMemoryUsageEvent({
          agentId,
          operation: 'core_delete',
          memoryType: 'core',
          outcome: 'success',
          topMatchKey: safe,
          metadata: { source: 'ui', batch: true },
        }).catch(() => {})
      }
    } catch (err) {
      failed.push({
        file: safe,
        error: err instanceof Error ? err.message : 'delete failed',
      })
    }
  }
  sendJson(res, 200, { ok: true, deleted, failed })
}

function resolvePruningTargets(body: Record<string, unknown>) {
  const pruneSkillHistoryNames = Array.isArray(body.pruneSkillHistoryNames)
    ? body.pruneSkillHistoryNames
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
        .map((n) => n.trim())
    : undefined
  const pruneArchivalIds = Array.isArray(body.pruneArchivalIds)
    ? body.pruneArchivalIds
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
        .map((n) => n.trim())
    : undefined
  const mode: 'auto' | 'manual' = body.mode === 'auto' ? 'auto' : 'manual'
  // B2: Never allow a bare manual boolean `pruneSkillHistory: true` without explicit target names
  // (or explicit `pruneAllSkillHistories: true`) to silently wipe unselected skills' history.
  const effectivePruneSkillHistory =
    pruneSkillHistoryNames !== undefined
      ? pruneSkillHistoryNames.length > 0
      : typeof body.pruneSkillHistory === 'boolean'
        ? body.pruneSkillHistory && (mode === 'auto' || body.pruneAllSkillHistories === true)
        : undefined

  return { mode, effectivePruneSkillHistory, pruneSkillHistoryNames, pruneArchivalIds }
}

// POST /api/agents/:id/context-hygiene/run
async function handleAgentContextHygieneRun(
  port: GovernancePort,
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  deps?: ContextHealthApiDeps,
): Promise<void> {
  if (isHiddenSystemAgentId(agentId)) return sendError(res, 404, 'agent not found')
  if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
  let body: Record<string, unknown>
  try {
    body = await readJsonObject(req)
  } catch (err) {
    const code = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400
    return sendError(res, code, 'invalid JSON body')
  }
  const { mode, effectivePruneSkillHistory, pruneSkillHistoryNames, pruneArchivalIds } = resolvePruningTargets(body)
  const sessionsDb = await resolveOptionalDb(port, deps)
  const run = await port.runContextJanitor({
    agentId,
    agentDir: resolveAgentDir(port, agentId, deps),
    skillsDir: resolveSkillsDir(port, deps),
    sessionsDb,
    dryRun: body.dryRun === true,
    mode,
    ...(typeof body.archiveExpiredMemories === 'boolean'
      ? { archiveExpiredMemories: body.archiveExpiredMemories }
      : {}),
    ...(typeof body.archiveColdSkills === 'boolean'
      ? { archiveColdSkills: body.archiveColdSkills }
      : {}),
    ...(body.coldSkillDays !== undefined
      ? { coldSkillDays: clampInt(body.coldSkillDays, 60, 7, 365) }
      : {}),
    ...(effectivePruneSkillHistory !== undefined
      ? { pruneSkillHistory: effectivePruneSkillHistory }
      : {}),
    ...(pruneSkillHistoryNames !== undefined ? { pruneSkillHistoryNames } : {}),
    ...(pruneArchivalIds !== undefined ? { pruneArchivalIds } : {}),
    ...(body.maxSkillHistoryVersions !== undefined
      ? { maxSkillHistoryVersions: clampInt(body.maxSkillHistoryVersions, 5, 1, 50) }
      : {}),
    ...(typeof body.decayArchival === 'boolean' ? { decayArchival: body.decayArchival } : {}),
  })
  sendJson(res, 200, { ok: true, run })
}

// GET /api/agents/:id/context-hygiene/history
async function handleAgentContextHygieneHistory(
  port: GovernancePort,
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  url: URL,
  deps?: ContextHealthApiDeps,
): Promise<void> {
  if (isHiddenSystemAgentId(agentId)) return sendError(res, 404, 'agent not found')
  if (req.method !== 'GET') return sendError(res, 405, 'method not allowed')
  const limit = clampInt(url.searchParams.get('limit'), 10, 1, 50)
  const runs = await port.listContextHygieneHistory(resolveAgentDir(port, agentId, deps), limit)
  sendJson(res, 200, { runs })
}

// GET / POST /api/agents/:id/memory/archive
async function handleAgentMemoryArchive(
  port: GovernancePort,
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  deps?: ContextHealthApiDeps,
): Promise<void> {
  if (isHiddenSystemAgentId(agentId)) return sendError(res, 404, 'agent not found')
  const agentDir = resolveAgentDir(port, agentId, deps)
  if (req.method === 'GET') {
    const items = await port.listArchivedMemories(agentDir)
    sendJson(res, 200, { items })
    return
  }
  if (req.method === 'POST') {
    let body: Record<string, unknown>
    try {
      body = await readJsonObject(req)
    } catch (err) {
      const code = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400
      return sendError(res, code, 'invalid JSON body')
    }
    const files = Array.isArray(body.files)
      ? body.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      : []
    if (files.length === 0) {
      return sendError(res, 400, 'files array is required')
    }
    const reason =
      typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 200)
        : 'manual_archive'
    // B1: Always mint a fresh server-owned batchId; never accept caller-supplied batchId
    // that could collide with or overwrite an earlier archived version.
    const result = await port.archiveMemoryFiles(agentDir, files, {
      reason,
      actor: 'user',
    })
    sendJson(res, 200, { ok: true, ...result })
    return
  }
  sendError(res, 405, 'method not allowed')
}

// POST /api/agents/:id/memory/archive/restore
async function handleAgentMemoryArchiveRestore(
  port: GovernancePort,
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
  deps?: ContextHealthApiDeps,
): Promise<void> {
  if (isHiddenSystemAgentId(agentId)) return sendError(res, 404, 'agent not found')
  if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
  let body: Record<string, unknown>
  try {
    body = await readJsonObject(req)
  } catch (err) {
    const code = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400
    return sendError(res, code, 'invalid JSON body')
  }
  const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined
  const batchId =
    typeof body.batchId === 'string' && body.batchId.trim() ? body.batchId.trim() : undefined
  if (!id && !batchId) {
    return sendError(res, 400, 'id or batchId is required')
  }
  const result = await port.restoreArchivedMemories(resolveAgentDir(port, agentId, deps), { id, batchId })
  sendJson(res, 200, { ok: true, ...result })
}

// GET /api/skills/archive
async function handleSkillsArchiveList(
  port: GovernancePort,
  req: IncomingMessage,
  res: ServerResponse,
  deps?: ContextHealthApiDeps,
): Promise<void> {
  if (req.method !== 'GET') return sendError(res, 405, 'method not allowed')
  const items = await port.listArchivedSkills(resolveSkillsDir(port, deps))
  sendJson(res, 200, { items })
}

// POST /api/skills/:name/archive
async function handleSkillArchiveItem(
  port: GovernancePort,
  req: IncomingMessage,
  res: ServerResponse,
  skillName: string,
  deps?: ContextHealthApiDeps,
): Promise<void> {
  if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
  let body: Record<string, unknown>
  try {
    body = await readJsonObject(req)
  } catch (err) {
    const code = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400
    return sendError(res, code, 'invalid JSON body')
  }
  const reason =
    typeof body.reason === 'string' && body.reason.trim()
      ? body.reason.trim().slice(0, 200)
      : 'manual_archive'
  // B1: Always mint a fresh server-owned batchId; never trust caller-supplied batchId.
  const result = await port.archiveUserSkill(resolveSkillsDir(port, deps), skillName, {
    reason,
    actor: 'user',
  })
  if (!result.entry) {
    const status = result.skippedReason === 'invalid_skill_name' ? 400 : 404
    return sendError(res, status, result.skippedReason ?? 'skill not found')
  }
  sendJson(res, 200, { ok: true, batchId: result.batchId, entry: result.entry })
}

// POST /api/skills/archive/restore
async function handleSkillsArchiveRestore(
  port: GovernancePort,
  req: IncomingMessage,
  res: ServerResponse,
  deps?: ContextHealthApiDeps,
): Promise<void> {
  if (req.method !== 'POST') return sendError(res, 405, 'method not allowed')
  let body: Record<string, unknown>
  try {
    body = await readJsonObject(req)
  } catch (err) {
    const code = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400
    return sendError(res, code, 'invalid JSON body')
  }
  const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined
  const batchId =
    typeof body.batchId === 'string' && body.batchId.trim() ? body.batchId.trim() : undefined
  if (!id && !name && !batchId) {
    return sendError(res, 400, 'id, name, or batchId is required')
  }
  const result = await port.restoreArchivedSkills(resolveSkillsDir(port, deps), { id, name, batchId })
  sendJson(res, 200, { ok: true, ...result })
}

/** Keep per-request overrides independent from the ownership of the backing services. */
export function bindContextHealthApi(port: GovernancePort) {
  return {
    handleAgentContextHealth: handleAgentContextHealth.bind(null, port),
    handleAgentMemoryFilesBatchDelete: handleAgentMemoryFilesBatchDelete.bind(null, port),
    handleAgentContextHygieneRun: handleAgentContextHygieneRun.bind(null, port),
    handleAgentContextHygieneHistory: handleAgentContextHygieneHistory.bind(null, port),
    handleAgentMemoryArchive: handleAgentMemoryArchive.bind(null, port),
    handleAgentMemoryArchiveRestore: handleAgentMemoryArchiveRestore.bind(null, port),
    handleSkillsArchiveList: handleSkillsArchiveList.bind(null, port),
    handleSkillArchiveItem: handleSkillArchiveItem.bind(null, port),
    handleSkillsArchiveRestore: handleSkillsArchiveRestore.bind(null, port),
  }
}
