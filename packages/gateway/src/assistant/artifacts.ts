/**
 * Structured deliverable extraction and sandboxed text preview for Personal
 * Assistant Mode (OCV5-1252 P1-2).
 *
 * Security invariants:
 * - Strict realpath sandbox: ONLY regular files strictly under `paths.generatedDir`
 *   or an owner-verified `${paths.workspaceRoot}/sessions/<sid>/`.
 * - Rejects directory traversal, symlink escapes, credentials/secrets/agents,
 *   and cross-session files.
 * - Preview strictly whitelists text/markdown/JSON/code/HTML extensions, rejects
 *   binary bytes, and bounds reads to 256 KB.
 */
import { open, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import {
  type AssistantArtifactKind,
  type AssistantArtifactListResponse,
  type AssistantArtifactPreviewResponse,
  type AssistantArtifactRef,
  type AssistantArtifactShelfItem,
  isCanonicalSessionId,
} from '@openclaude/protocol'
import { paths } from '@openclaude/storage'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { AssistantError } from './operations.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.assistant_artifacts', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
export const MAX_ASSISTANT_ARTIFACTS = reg('gateway.assistant_artifacts.max_assistant_artifacts', 8, 'items', 'Maximum artifact refs extracted per assistant response payload', 'L1_protocol', 'truncate_with_ref')
export const MAX_ARTIFACT_PREVIEW_BYTES = reg('gateway.assistant_artifacts.max_artifact_preview_bytes', 256 * 1024, 'bytes', 'Sandboxed preview read cap in bytes to prevent large file memory pressure', 'L0_physical', 'truncate_with_ref')
export const DEFAULT_ARTIFACT_SHELF_LIMIT = reg('gateway.assistant_artifacts.default_artifact_shelf_limit', 30, 'items', 'Default page size for assistant artifact shelf listing', 'L2_budget', 'paginate')
export const MAX_ARTIFACT_SHELF_LIMIT = reg('gateway.assistant_artifacts.max_artifact_shelf_limit', 100, 'items', 'Maximum page size accepted by assistant artifact shelf listing', 'L1_protocol', 'paginate')
export const ARTIFACT_SHELF_SCAN_LIMIT = reg('gateway.assistant_artifacts.artifact_shelf_scan_limit', 200, 'items', 'Upper bound on sessions scanned when assembling artifact shelf', 'L2_budget', 'paginate')

export const VALID_ARTIFACT_KINDS: ReadonlySet<AssistantArtifactKind> = new Set([
  'markdown',
  'code',
  'html',
  'image',
  'data',
  'file',
])

export function isAssistantArtifactKind(value: string): value is AssistantArtifactKind {
  return VALID_ARTIFACT_KINDS.has(value as AssistantArtifactKind)
}

export interface ArtifactDirs {
  readonly generatedDir?: string
  readonly workspaceRoot?: string
}

export interface ArtifactAccessOptions extends ArtifactDirs {
  readonly userId: string
  readonly checkSessionOwner: (userId: string, sessionId: string) => Promise<boolean>
  /** Single-user container owner may access non-session deliverables under workspaceRoot (excluding dotfiles/secrets/node_modules). */
  readonly allowWorkspaceRootFiles?: boolean
}

export interface ArtifactExtractOptions extends ArtifactAccessOptions {
  readonly maxItems?: number
}

interface ArtifactTypeInfo {
  readonly kind: AssistantArtifactKind
  readonly contentType: string
  readonly previewable: boolean
}

export interface ResolvedArtifact {
  readonly realPath: string
  readonly name: string
  readonly kind: AssistantArtifactKind
  readonly contentType: string
  readonly previewable: boolean
  readonly byteLength: number
}

const PREVIEWABLE_EXTENSIONS: Readonly<Record<string, { kind: AssistantArtifactKind; contentType: string }>> = {
  '.md': { kind: 'markdown', contentType: 'text/markdown; charset=utf-8' },
  '.markdown': { kind: 'markdown', contentType: 'text/markdown; charset=utf-8' },
  '.mdx': { kind: 'markdown', contentType: 'text/markdown; charset=utf-8' },
  '.html': { kind: 'html', contentType: 'text/html; charset=utf-8' },
  '.htm': { kind: 'html', contentType: 'text/html; charset=utf-8' },
  '.json': { kind: 'data', contentType: 'application/json; charset=utf-8' },
  '.jsonl': { kind: 'data', contentType: 'application/x-ndjson; charset=utf-8' },
  '.csv': { kind: 'data', contentType: 'text/csv; charset=utf-8' },
  '.tsv': { kind: 'data', contentType: 'text/tab-separated-values; charset=utf-8' },
  '.yaml': { kind: 'data', contentType: 'application/yaml; charset=utf-8' },
  '.yml': { kind: 'data', contentType: 'application/yaml; charset=utf-8' },
  '.toml': { kind: 'data', contentType: 'text/plain; charset=utf-8' },
  '.xml': { kind: 'data', contentType: 'application/xml; charset=utf-8' },
  '.txt': { kind: 'file', contentType: 'text/plain; charset=utf-8' },
  '.log': { kind: 'file', contentType: 'text/plain; charset=utf-8' },
  '.ts': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.tsx': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.mts': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.cts': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.js': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.jsx': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.mjs': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.cjs': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.py': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.go': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.rs': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.java': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.kt': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.c': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.cc': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.cpp': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.h': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.hpp': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.cs': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.rb': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.php': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.sh': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.bash': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.zsh': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.sql': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.css': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.scss': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.less': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.vue': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.svelte': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.graphql': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
  '.proto': { kind: 'code', contentType: 'text/plain; charset=utf-8' },
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico'])
const FORBIDDEN_BASENAME_RE = /^(?:\.env(?:\..+)?|container-auth\.json|gcli\.json)$/i
const MARKDOWN_FILE_LINK_RE = /\[([^\]\r\n]{1,200})\]\(file:\/\/(\/[^\s)\r\n]+)\)/g
const RAW_ABS_PATH_RE = /(?:^|[\s"'`(<\[{（【「，。；：])(\/[^\s"'`<>()[\]{}，。；：！？）》】」\r\n]+)/g

export function classifyArtifactExtension(filePath: string): ArtifactTypeInfo {
  const ext = extname(filePath).toLowerCase()
  const previewable = PREVIEWABLE_EXTENSIONS[ext]
  if (previewable) {
    return { ...previewable, previewable: true }
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    return { kind: 'image', contentType: 'application/octet-stream', previewable: false }
  }
  return { kind: 'file', contentType: 'application/octet-stream', previewable: false }
}

async function safeRealpath(dir: string): Promise<string> {
  try {
    return await realpath(dir)
  } catch {
    // best-effort: a not-yet-created root has only its lexical path
    return resolve(dir)
  }
}

function isStrictlyInside(targetPath: string, rootDir: string): boolean {
  const rel = relative(rootDir, targetPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function validateRawPathInput(rawPath: string): string {
  if (typeof rawPath !== 'string') throw new AssistantError(400, 'INVALID_ARTIFACT_PATH')
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.length > 2048 || trimmed.includes('\0') || !trimmed.startsWith('/')) {
    throw new AssistantError(400, 'INVALID_ARTIFACT_PATH')
  }
  if (trimmed.split('/').includes('..')) {
    throw new AssistantError(403, 'ARTIFACT_ACCESS_DENIED')
  }
  return trimmed
}

const FORBIDDEN_WORKSPACE_SEGMENT_RE = /^(?:\.|\.{2}|node_modules|credentials|secrets)$/i
const FORBIDDEN_WORKSPACE_BASENAME_RE = /^(?:id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|.*\.(?:pem|key|p12|pfx))$/i

function isAllowedWorkspaceNonSessionFile(
  candidatePath: string,
  workspaceRoot: string,
  sessionsDir: string,
): boolean {
  if (!isStrictlyInside(candidatePath, workspaceRoot)) return false
  if (candidatePath === sessionsDir || isStrictlyInside(candidatePath, sessionsDir)) return false
  const rel = relative(workspaceRoot, candidatePath)
  const parts = rel.split(sep).filter(Boolean)
  if (parts.length === 0) return false
  if (parts.some(seg => seg.startsWith('.') || FORBIDDEN_WORKSPACE_SEGMENT_RE.test(seg))) return false
  if (FORBIDDEN_WORKSPACE_BASENAME_RE.test(basename(candidatePath))) return false
  return true
}

async function verifySandboxContainment(
  candidatePath: string,
  roots: { generatedDir: string; sessionsDir: string; workspaceRoot: string },
  opts: ArtifactAccessOptions,
): Promise<boolean> {
  const name = basename(candidatePath)
  if (FORBIDDEN_BASENAME_RE.test(name)) return false
  if (isStrictlyInside(candidatePath, roots.generatedDir)) {
    return true
  }
  if (isStrictlyInside(candidatePath, roots.sessionsDir)) {
    const rel = relative(roots.sessionsDir, candidatePath)
    const parts = rel.split(sep).filter(Boolean)
    const sid = parts[0]
    if (parts.length < 2 || !sid || !isCanonicalSessionId(sid)) return false
    return await opts.checkSessionOwner(opts.userId, sid)
  }
  if (opts.allowWorkspaceRootFiles === true) {
    return isAllowedWorkspaceNonSessionFile(candidatePath, roots.workspaceRoot, roots.sessionsDir)
  }
  return false
}

export async function resolveAuthorizedArtifactPath(
  rawPath: string,
  opts: ArtifactAccessOptions,
): Promise<ResolvedArtifact> {
  const candidate = validateRawPathInput(rawPath)
  const rawGeneratedDir = resolve(opts.generatedDir ?? paths.generatedDir)
  const rawWorkspaceRoot = resolve(opts.workspaceRoot ?? paths.workspaceRoot)
  const rawSessionsDir = resolve(join(rawWorkspaceRoot, 'sessions'))
  const realRoots = {
    generatedDir: await safeRealpath(rawGeneratedDir),
    workspaceRoot: await safeRealpath(rawWorkspaceRoot),
    sessionsDir: await safeRealpath(rawSessionsDir),
  }

  let realPath: string
  try {
    realPath = await realpath(candidate)
  } catch (err) {
    const normalized = resolve(candidate)
    const inDeclaredRoots =
      (await verifySandboxContainment(
        normalized,
        { generatedDir: rawGeneratedDir, workspaceRoot: rawWorkspaceRoot, sessionsDir: rawSessionsDir },
        opts,
      )) || (await verifySandboxContainment(normalized, realRoots, opts))
    if (!inDeclaredRoots) {
      throw new AssistantError(403, 'ARTIFACT_ACCESS_DENIED')
    }
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new AssistantError(404, 'ARTIFACT_NOT_FOUND')
    }
    throw new AssistantError(403, 'ARTIFACT_ACCESS_DENIED')
  }

  const allowed = await verifySandboxContainment(realPath, realRoots, opts)
  if (!allowed) {
    throw new AssistantError(403, 'ARTIFACT_ACCESS_DENIED')
  }

  let fileStat: Awaited<ReturnType<typeof stat>>
  try {
    fileStat = await stat(realPath)
  } catch (err) {
    void err
    throw new AssistantError(404, 'ARTIFACT_NOT_FOUND')
  }
  if (!fileStat.isFile()) {
    throw new AssistantError(404, 'ARTIFACT_NOT_FOUND')
  }

  const typeInfo = classifyArtifactExtension(realPath)
  return {
    realPath,
    name: basename(realPath),
    kind: typeInfo.kind,
    contentType: typeInfo.contentType,
    previewable: typeInfo.previewable,
    byteLength: fileStat.size,
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return false
  let suspicious = 0
  const sampleLen = Math.min(buf.length, 8192)
  for (let i = 0; i < sampleLen; i++) {
    const byte = buf[i]
    if (byte === 0) return true
    if (byte < 0x09 || (byte >= 0x0e && byte <= 0x1f)) {
      suspicious++
    }
  }
  return suspicious / sampleLen > 0.1
}

export async function previewAssistantArtifact(
  rawPath: string,
  opts: ArtifactAccessOptions,
): Promise<AssistantArtifactPreviewResponse> {
  const resolved = await resolveAuthorizedArtifactPath(rawPath, opts)
  if (!resolved.previewable) {
    throw new AssistantError(415, 'ARTIFACT_NOT_PREVIEWABLE')
  }

  const readBudget = MAX_ARTIFACT_PREVIEW_BYTES + 1
  const fh = await open(resolved.realPath, 'r')
  let slice: Buffer
  try {
    const buf = Buffer.allocUnsafe(Math.min(readBudget, Math.max(resolved.byteLength, 1)))
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    slice = buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }

  const truncated = slice.length > MAX_ARTIFACT_PREVIEW_BYTES || resolved.byteLength > MAX_ARTIFACT_PREVIEW_BYTES
  const bodyBuf = truncated ? slice.subarray(0, MAX_ARTIFACT_PREVIEW_BYTES) : slice
  if (isBinaryBuffer(bodyBuf)) {
    throw new AssistantError(415, 'ARTIFACT_NOT_PREVIEWABLE')
  }

  return {
    ok: true,
    path: resolved.realPath,
    name: resolved.name,
    kind: resolved.kind,
    contentType: resolved.contentType,
    content: bodyBuf.toString('utf8'),
    truncated,
    byteLength: resolved.byteLength,
  }
}

function cleanCandidatePath(raw: string): string {
  let pathStr = raw.replace(/#.*$/, '').replace(/\?.*$/, '').replace(/[.,;:!?)}\]]+$/, '')
  try {
    pathStr = decodeURIComponent(pathStr)
  } catch {
    // best-effort: a literal percent in a filename is not necessarily an escape
  }
  return pathStr.trim()
}

function collectPathCandidates(text: string, prefixes: readonly string[]): Array<{ path: string; label?: string }> {
  const candidates: Array<{ path: string; label?: string }> = []
  const seenRaw = new Set<string>()

  const pushCandidate = (rawPath: string, label?: string) => {
    const cleaned = cleanCandidatePath(rawPath)
    if (!cleaned || seenRaw.has(cleaned)) return
    if (!prefixes.some(prefix => cleaned.startsWith(prefix))) return
    seenRaw.add(cleaned)
    candidates.push({ path: cleaned, label })
  }

  for (const match of text.matchAll(MARKDOWN_FILE_LINK_RE)) {
    const label = match[1]?.trim()
    const pathPart = match[2]
    if (pathPart) pushCandidate(pathPart, label && !label.includes('/') ? label : undefined)
  }
  for (const match of text.matchAll(RAW_ABS_PATH_RE)) {
    const pathPart = match[1]
    if (pathPart) pushCandidate(pathPart)
  }
  return candidates
}

export async function extractAssistantArtifacts(
  text: string,
  opts: ArtifactExtractOptions,
): Promise<AssistantArtifactRef[]> {
  if (!text || !text.includes('/')) return []
  const maxItems = Math.max(1, Math.min(opts.maxItems ?? MAX_ASSISTANT_ARTIFACTS, MAX_ASSISTANT_ARTIFACTS))
  const rawGeneratedDir = resolve(opts.generatedDir ?? paths.generatedDir)
  const rawWorkspaceRoot = resolve(opts.workspaceRoot ?? paths.workspaceRoot)
  const rawSessionsDir = resolve(join(rawWorkspaceRoot, 'sessions'))
  const prefixes = Array.from(
    new Set([
      `${rawGeneratedDir}/`,
      `${rawSessionsDir}/`,
      `${await safeRealpath(rawGeneratedDir)}/`,
      `${await safeRealpath(rawSessionsDir)}/`,
      '/home/agent/.openclaude/generated/',
      '/home/agent/.openclaude/workspace/sessions/',
      ...(opts.allowWorkspaceRootFiles === true
        ? [
            `${rawWorkspaceRoot}/`,
            `${await safeRealpath(rawWorkspaceRoot)}/`,
            ...(opts.workspaceRoot ? [] : ['/home/agent/.openclaude/workspace/']),
          ]
        : []),
    ]),
  )

  const candidates = collectPathCandidates(text, prefixes)
  if (candidates.length === 0) return []

  const results: AssistantArtifactRef[] = []
  const seenReal = new Set<string>()
  for (const candidate of candidates) {
    if (results.length >= maxItems) break
    try {
      const resolved = await resolveAuthorizedArtifactPath(candidate.path, opts)
      if (seenReal.has(resolved.realPath)) continue
      seenReal.add(resolved.realPath)
      results.push({
        path: resolved.realPath,
        name: candidate.label || resolved.name,
        kind: resolved.kind,
      })
    } catch {
      // best-effort: skip missing or inaccessible candidates without disclosing paths
    }
  }
  return results
}

export function normalizeStoredArtifacts(raw: unknown): AssistantArtifactRef[] {
  if (!Array.isArray(raw)) return []
  const out: AssistantArtifactRef[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    if (typeof rec.path !== 'string' || typeof rec.name !== 'string') continue
    if (typeof rec.kind !== 'string' || !isAssistantArtifactKind(rec.kind)) continue
    out.push({
      path: rec.path,
      name: rec.name,
      kind: rec.kind,
    })
    if (out.length >= MAX_ASSISTANT_ARTIFACTS) break
  }
  return out
}

export interface ArtifactShelfOptions extends ArtifactDirs {
  readonly kind?: AssistantArtifactKind | 'doc'
  readonly cursor?: string
  readonly limit?: number
  readonly scanLimit?: number
  readonly checkSessionOwner?: (userId: string, sessionId: string) => Promise<boolean>
  readonly allowWorkspaceRootFiles?: boolean
}

export type ArtifactShelfInbox = Pick<AssistantCallbackInbox, 'listRecentItems'> &
  Partial<Pick<AssistantCallbackInbox, 'listRecentItemsWithArtifacts'>>

const FORBIDDEN_SEGMENT_RE = /^(?:\.secrets|credentials)$/i

async function resolveShelfRoots(opts: ArtifactDirs): Promise<{
  generatedRoots: readonly string[]
  sessionsRoots: readonly string[]
  workspaceRoots: readonly string[]
}> {
  const rawGeneratedDir = resolve(opts.generatedDir ?? paths.generatedDir)
  const rawWorkspaceRoot = resolve(opts.workspaceRoot ?? paths.workspaceRoot)
  const rawSessionsDir = resolve(join(rawWorkspaceRoot, 'sessions'))
  const generatedRoots = Array.from(
    new Set([
      rawGeneratedDir,
      await safeRealpath(rawGeneratedDir),
      ...(opts.generatedDir ? [] : ['/home/agent/.openclaude/generated']),
    ]),
  )
  const sessionsRoots = Array.from(
    new Set([
      rawSessionsDir,
      await safeRealpath(rawSessionsDir),
      ...(opts.workspaceRoot ? [] : ['/home/agent/.openclaude/workspace/sessions']),
    ]),
  )
  const workspaceRoots = Array.from(
    new Set([
      rawWorkspaceRoot,
      await safeRealpath(rawWorkspaceRoot),
      ...(opts.workspaceRoot ? [] : ['/home/agent/.openclaude/workspace']),
    ]),
  )
  return { generatedRoots, sessionsRoots, workspaceRoots }
}

function parseShelfCursor(cursor: string, kind: ArtifactShelfOptions['kind']) {
  const match = /^([a-z]+):(\d{1,16}):(\d{1,16}):(\d{1,2})$/.exec(cursor)
  if (!match || match[1] !== (kind ?? 'all')) throw new AssistantError(400, 'INVALID_cursor')
  const createdAt = Number(match[2])
  const id = Number(match[3])
  const index = Number(match[4])
  if (!Number.isSafeInteger(createdAt) || !Number.isSafeInteger(id) || id < 1 || index >= MAX_ASSISTANT_ARTIFACTS) {
    throw new AssistantError(400, 'INVALID_cursor')
  }
  return { createdAt, id, index }
}

export async function listAssistantArtifactShelf(
  inbox: ArtifactShelfInbox,
  userId: string,
  opts: ArtifactShelfOptions = {},
): Promise<AssistantArtifactListResponse> {
  if (opts.kind !== undefined && opts.kind !== 'doc' && !isAssistantArtifactKind(opts.kind)) {
    throw new AssistantError(400, 'INVALID_kind')
  }
  const rawLimit = opts.limit ?? DEFAULT_ARTIFACT_SHELF_LIMIT
  const clampedLimit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), MAX_ARTIFACT_SHELF_LIMIT)
      : DEFAULT_ARTIFACT_SHELF_LIMIT
  const scanLimit = Math.max(
    1,
    Math.min(Math.floor(opts.scanLimit ?? ARTIFACT_SHELF_SCAN_LIMIT), 500),
  )

  const from = opts.cursor === undefined ? undefined : parseShelfCursor(opts.cursor, opts.kind)
  const recent = inbox.listRecentItemsWithArtifacts
    ? inbox.listRecentItemsWithArtifacts(userId, scanLimit + 1, from)
    : inbox.listRecentItems(userId, scanLimit + 1).filter(row =>
        !from || row.createdAt < from.createdAt || (row.createdAt === from.createdAt && row.id <= from.id))
  const sorted = [...recent].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
  const cursorFor = (row: { createdAt: number; id: number }, index: number) =>
    `${opts.kind ?? 'all'}:${row.createdAt}:${row.id}:${index}`

  const { generatedRoots, sessionsRoots, workspaceRoots } = await resolveShelfRoots(opts)
  const ownerCache = new Map<string, boolean>()

  const isOwnedSession = async (sid: string): Promise<boolean> => {
    if (!opts.checkSessionOwner) return true
    const cached = ownerCache.get(sid)
    if (cached !== undefined) return cached
    const allowed = await opts.checkSessionOwner(userId, sid)
    ownerCache.set(sid, allowed)
    return allowed
  }

  const isContainedSafePath = async (candidatePath: string): Promise<boolean> => {
    const name = basename(candidatePath)
    if (!name || FORBIDDEN_BASENAME_RE.test(name)) return false
    if (candidatePath.split(sep).some(seg => FORBIDDEN_SEGMENT_RE.test(seg))) return false
    if (generatedRoots.some(root => isStrictlyInside(candidatePath, root))) {
      return true
    }
    for (const root of sessionsRoots) {
      if (!isStrictlyInside(candidatePath, root)) continue
      const rel = relative(root, candidatePath)
      const parts = rel.split(sep).filter(Boolean)
      const sid = parts[0]
      if (parts.length < 2 || !sid || !isCanonicalSessionId(sid)) return false
      return await isOwnedSession(sid)
    }
    if (opts.allowWorkspaceRootFiles === true) {
      return workspaceRoots.some(root =>
        isAllowedWorkspaceNonSessionFile(candidatePath, root, join(root, 'sessions')),
      )
    }
    return false
  }

  const normalizeShelfPath = (rawPath: string): string | null => {
    const trimmed = rawPath.trim()
    if (
      !trimmed ||
      trimmed.length > 2048 ||
      trimmed.includes('\0') ||
      trimmed.includes('\\') ||
      !trimmed.startsWith('/') ||
      trimmed.split('/').includes('..')
    ) {
      return null
    }
    return resolve(trimmed)
  }

  const validateShelfPath = async (normalized: string): Promise<string | null> => {
    if (!(await isContainedSafePath(normalized))) return null
    try {
      const real = await realpath(normalized)
      if (real !== normalized && !(await isContainedSafePath(real))) {
        return null
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return null
      }
    }
    return normalized
  }

  const seenPaths = new Set<string>()
  const matched: AssistantArtifactShelfItem[] = []
  let nextCursor: string | undefined
  for (const item of sorted.slice(0, scanLimit)) {
    const artifacts = normalizeStoredArtifacts(item.payload.artifacts)
    if (!artifacts.length) continue
    const rawGoal =
      typeof item.payload.goal === 'string' && item.payload.goal.trim()
        ? item.payload.goal.trim()
        : '后台任务'
    const taskTitle = rawGoal.slice(0, 100)
    for (const [index, art] of artifacts.entries()) {
      if (from && item.id === from.id && index < from.index) continue
      // Only the newest reference determines type, even when the same path
      // changed kind. Reject lexical duplicates before any owner RPC or stat.
      const candidate = normalizeShelfPath(art.path)
      if (!candidate || seenPaths.has(candidate)) continue
      seenPaths.add(candidate)
      if (opts.kind === 'doc') {
        if (art.kind !== 'markdown' && art.kind !== 'html' && art.kind !== 'file') continue
      } else if (opts.kind && art.kind !== opts.kind) continue
      const safePath = await validateShelfPath(candidate)
      if (!safePath) continue
      if (matched.length === clampedLimit) nextCursor = cursorFor(item, index)
      matched.push({
        path: safePath,
        name: art.name.trim() || basename(safePath),
        kind: art.kind,
        jobId: item.jobId,
        taskTitle,
        createdAt: item.createdAt,
      })
    }
  }

  const overflow = sorted[scanLimit]
  if (!nextCursor && overflow) nextCursor = cursorFor(overflow, 0)
  return {
    ok: true,
    items: matched.slice(0, clampedLimit),
    total: matched.length,
    ...(nextCursor ? { nextCursor } : {}),
  }
}
