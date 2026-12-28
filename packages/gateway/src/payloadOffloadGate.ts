/**
 * Unified Large Payload Offload Gate (OCV5-840).
 *
 * Prevents oversized attachments, web extractions, delegate returns, and
 * swarm board payloads from flooding in-session context. Oversized payloads
 * are written atomically to `<workspaceDir>/.openclaude-artifacts/` (0600)
 * and replaced with a compact head+tail preview + file path handle for
 * on-demand `Read`/`Grep`.
 */
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { contextPayloadOffloadsTotal } from './metrics.js'

import { safeSliceHead, safeSliceTail } from './contracts/previewSlice.js'
import { SESSION_ARTIFACTS_DIR_NAME, sessionArtifactScopeId } from './engine/sessionArtifacts.js'

export { SESSION_ARTIFACTS_DIR_NAME, sessionArtifactScopeId, safeSliceHead, safeSliceTail }
export { truncateUtf8Safe } from './contracts/previewSlice.js'
export { cleanupSessionArtifacts } from './engine/sessionArtifacts.js'

export interface OffloadPayloadOptions {
  workspaceDir: string
  /** Full server-side sessionKey (preferred for B4 strict per-session ownership). */
  sessionKey?: string
  sessionId?: string
  category: string
  content: string
  inlineMaxChars: number
  headChars?: number
  tailChars?: number
  label?: string
}

export interface OffloadPayloadResult {
  offloaded: boolean
  text: string
  artifactPath?: string
  originalChars: number
  originalBytes: number
  inlineChars: number
}

function sanitizeSlug(raw: string, fallback: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 32) || fallback
}

function resolveArtifactDirectory(opts: OffloadPayloadOptions) {
  mkdirSync(opts.workspaceDir, { recursive: true, mode: 0o700 })
  const wsStat = lstatSync(opts.workspaceDir)
  if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
    throw new Error('ARTIFACT_WORKSPACE_UNSAFE')
  }
  const realWs = realpathSync(opts.workspaceDir)
  const rootDir = join(opts.workspaceDir, SESSION_ARTIFACTS_DIR_NAME)
  mkdirSync(rootDir, { recursive: true, mode: 0o700 })
  const rootStat = lstatSync(rootDir)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('ARTIFACT_ROOT_UNSAFE')
  }
  const realRoot = realpathSync(rootDir)
  if (realRoot !== realWs && !realRoot.startsWith(`${realWs}${sep}`)) {
    throw new Error('ARTIFACT_ROOT_ESCAPE')
  }
  const targetDir = opts.sessionKey
    ? join(rootDir, sessionArtifactScopeId(opts.sessionKey))
    : rootDir
  if (targetDir !== rootDir) {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 })
    const scopeStat = lstatSync(targetDir)
    if (scopeStat.isSymbolicLink() || !scopeStat.isDirectory()) {
      throw new Error('ARTIFACT_SCOPE_UNSAFE')
    }
    const realScope = realpathSync(targetDir)
    if (!realScope.startsWith(`${realRoot}${sep}`)) {
      throw new Error('ARTIFACT_SCOPE_ESCAPE')
    }
  }
  return { realRoot, targetDir }
}

function writePayloadArtifact(opts: OffloadPayloadOptions, category: string, content: string): string {
  const { realRoot, targetDir } = resolveArtifactDirectory(opts)
  const sessTag = opts.sessionId ? `-${sanitizeSlug(opts.sessionId, 's').slice(0, 12)}` : ''
  const rand = randomBytes(4).toString('hex')
  const filename = `${category}${sessTag}-${Date.now()}-${rand}.txt`
  const finalPath = join(targetDir, filename)
  const tmpPath = `${finalPath}.${process.pid}.tmp`
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  const realTmp = realpathSync(tmpPath)
  if (!realTmp.startsWith(`${realRoot}${sep}`)) {
    rmSync(tmpPath, { force: true })
    throw new Error('ARTIFACT_TMP_ESCAPE')
  }
  renameSync(tmpPath, finalPath)
  return finalPath
}

export function offloadPayloadIfOversized(opts: OffloadPayloadOptions): OffloadPayloadResult {
  const content = opts.content ?? ''
  const originalChars = content.length
  const originalBytes = Buffer.byteLength(content, 'utf8')
  const inlineMax = Math.max(256, Math.floor(opts.inlineMaxChars))

  if (originalChars <= inlineMax) {
    return {
      offloaded: false,
      text: content,
      originalChars,
      originalBytes,
      inlineChars: originalChars,
    }
  }

  const category = sanitizeSlug(opts.category, 'payload')
  const defaultHead = Math.max(128, Math.floor(inlineMax * 0.65))
  const defaultTail = Math.max(64, Math.floor(inlineMax * 0.2))
  const headChars = Math.min(opts.headChars ?? defaultHead, inlineMax)
  const tailChars = Math.min(opts.tailChars ?? defaultTail, Math.max(0, inlineMax - headChars))

  let artifactPath: string | undefined
  if (opts.workspaceDir) {
    try {
      artifactPath = writePayloadArtifact(opts, category, content)
    } catch {
      // Fail-open: still return bounded preview even if artifact write fails.
      artifactPath = undefined
    }
  }

  contextPayloadOffloadsTotal.inc({ category })

  const head = safeSliceHead(content, headChars)
  const tail = tailChars > 0 ? safeSliceTail(content, tailChars) : ''
  const omittedChars = Math.max(0, originalChars - head.length - tail.length)
  const labelPrefix = opts.label ? `[${opts.label}] ` : ''
  const locationLine = artifactPath
    ? `Full content offloaded to: \`${artifactPath}\` (${originalChars} chars, ${originalBytes} bytes). Use Read/Grep in bounded chunks if needed.`
    : `Content truncated (${originalChars} chars, ${originalBytes} bytes; artifact spill unavailable).`

  const sections = [head, `\n\n… (${labelPrefix}${omittedChars} chars omitted; ${locationLine}) …`]
  if (tail) sections.push(`\n\n${tail}`)
  const text = sections.join('')

  return {
    offloaded: true,
    text,
    artifactPath,
    originalChars,
    originalBytes,
    inlineChars: text.length,
  }
}
