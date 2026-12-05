import { systemHelpEnvironment } from '../systemHelpEnvironment.js'
import { identityCompatEnvironment, type IdentityCompatRuntimeContext } from '@openclaude/storage'
/** First-class adapter facade for the pinned official Cursor Agent CLI.
 * Authentication remains exclusively inside the account-scoped oc-cursor
 * launcher; this adapter neither reads nor transports credentials. */
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { CURSOR_ENGINE_MODELS, type GoalStateSnapshot, isAdvisorReadOnlyMcpTool } from '@openclaude/protocol'
import { paths } from '@openclaude/storage'
import { registerEngine } from './registry.js'
import { classifyRunError } from '../errorClassify.js'
import { formatCursorCliFailureDetail, formatCursorCliFailureLog } from './cursorCliErrorSanitize.js'
import { createLogger } from '../logger.js'
import { type McpMemoryLaunch, resolveMcpMemoryLaunch } from '../mcpMemoryEntry.js'
import {
  OPENCLAUDE_REMOTE_MCP_SERVER_ID,
  buildRemoteMcpBridgeEnv,
  hasRemoteMcpBridgeEndpoint,
  resolveMcpRemoteBridgeLaunch,
} from '../mcpRemoteBridgeEntry.js'
import { getPlatformPrompt } from '../platformPrompts.js'
import {
  atomicWriteJsonFile, buildCursorEfficiencyHooks, isEfficiencyBrokerHookRequired,
  resolveActiveEfficiencyBrokerHook,
} from '../efficiencyHookConfig.js'
import { decideEngineCwd } from '../engineCwd.js'
import { persistRunContextSnapshot } from '../runContextPersist.js'
import { buildPromptContext, memoryInstructionsFingerprint } from '../promptSlots.js'
import {
  buildResumedEnvelopeInputsKey, clearResumedEnvelopeState, decideResumedEnvelopeElision,
  resumedEnvelopePreamble, writeResumedEnvelopeState,
} from './resumedEnvelopeDedup.js'
import { issueParentCallerToken } from '../delegateContext.js'
import { formatPresentOptionsFence } from './presentOptions.js'
import { CursorRoutingAdapter } from './cursorRoutingAdapter.js'
import { CursorAdapter } from './cursorNativeAdapter.js'
import { renderCcbGoalPrompt } from '../goalPrompt.js'
import { CREDIT_EXHAUSTED_DETAIL, runningCostFenForUsage, shouldAbortForCreditBudget } from '../creditExhaustion.js'
import {
  CORE_MEMORY_EMBEDDING_SPAWN_KEYS, CURSOR_CHATS_DIR_NAME, CURSOR_HOTCFG_WRAPPER_BIN,
  CURSOR_IMAGE_WRAPPER_BIN, CURSOR_MAX_PLATFORM_ENVELOPE_BYTES, CURSOR_MAX_PROMPT_ARG_BYTES,
  CURSOR_MAX_TURN_PAYLOAD_BYTES, CURSOR_PREAMBLE, CURSOR_RESUME_ID_RE, CURSOR_SAFE_ENV_KEYS,
  OPENCLAUDE_MEMORY_MCP_TOOLS, cursorSandBoxCcResumeInnerId, cursorSandOfficialCcResumeInnerId,
  cursorSandResumeInnerId, isAnyCursorSandResumeId, isCursorSandBoxCcResumeId,
  isCursorSandOfficialCcResumeId, isCursorSandResumeId, isolatedSessionWorkspaceFromEnv,
  registerCursorNativeHostDeps, validateCursorFinalPrompt, validateCursorTurnPayload,
  webChatSessionIdFromSessionKey,
  type CursorPendingKeepaliveProgressSignal, type CursorPendingKeepaliveTestHooks,
  type CursorTranscriptFileStamp, type CursorTranscriptFingerprint,
  type CursorTurnFailureFormatInput, type CursorTurnFailureFormatResult,
  type CursorTurnLaunchInput, type CursorTurnLaunchResult,
} from './cursorResumeId.js'
import { promptOf, unavailable } from './cursorStreamParser.js'
import {
  fallbackPendingToolProgress, isBlockingOcMemoryDelegateCommand, progressDetailFromJsonlTail,
  questionSkippedByRuntime, toolFailed, toolInputOf, toolNameOf, toolOutputOf,
} from './cursorToolNormalizer.js'
import { findGrownTranscriptFiles } from './cursorKeepaliveProbes.js'
import {
  PENDING_KEEPALIVE_INTERVAL_DEFAULT_MS, PENDING_KEEPALIVE_INTERVAL_MAX_MS,
  PENDING_KEEPALIVE_INTERVAL_MIN_MS, PENDING_KEEPALIVE_MAX_DEFAULT_MS,
  PENDING_KEEPALIVE_MAX_MAX_MS, PENDING_KEEPALIVE_MAX_MIN_MS,
  PENDING_KEEPALIVE_MIN_CPU_TICKS_DEFAULT, PENDING_KEEPALIVE_MIN_CPU_TICKS_MAX,
  PENDING_KEEPALIVE_MIN_CPU_TICKS_MIN, PENDING_KEEPALIVE_STALL_DEFAULT_MS,
  PENDING_KEEPALIVE_STALL_MAX_MS, PENDING_KEEPALIVE_STALL_MIN_MS,
  parseClampedPositiveMs, setPendingKeepaliveTestHooks,
} from './cursorProcessSupervisor.js'
import { composeBoundedCursorPrompt } from './cursorTurnState.js'

const log = createLogger({ module: 'cursorAdapter' })
const CURSOR_CONTEXT_DIR_PREFIX = 'openclaude-cursor-context-'
const TRANSCRIPT_TAIL_BYTES = 48 * 1024

export {
  CURSOR_MAX_PROMPT_ARG_BYTES, CURSOR_MAX_TURN_PAYLOAD_BYTES, CURSOR_MAX_PLATFORM_ENVELOPE_BYTES,
  CURSOR_CHATS_DIR_NAME, CursorAdapter, isCursorSandResumeId, cursorSandResumeInnerId,
  isCursorSandOfficialCcResumeId, cursorSandOfficialCcResumeInnerId, isCursorSandBoxCcResumeId,
  cursorSandBoxCcResumeInnerId, isAnyCursorSandResumeId, webChatSessionIdFromSessionKey,
  type CursorTranscriptFileStamp, type CursorTranscriptFingerprint,
  type CursorPendingKeepaliveProgressSignal, type CursorPendingKeepaliveTestHooks,
}

export const CURSOR_SAND_RESUME_PREFIX = 'sand-ccb:'
export const CURSOR_SAND_OFFICIAL_CC_RESUME_PREFIX = 'sand-official-cc:'
export const CURSOR_SAND_BOX_CC_RESUME_PREFIX = 'sand-box-cc:'

const parsePendingKeepaliveIntervalMs = (raw = process.env.OPENCLAUDE_CURSOR_PENDING_KEEPALIVE_INTERVAL_MS): number =>
  parseClampedPositiveMs(raw, PENDING_KEEPALIVE_INTERVAL_DEFAULT_MS, PENDING_KEEPALIVE_INTERVAL_MIN_MS, PENDING_KEEPALIVE_INTERVAL_MAX_MS)
const parsePendingKeepaliveMaxMs = (raw = process.env.OPENCLAUDE_CURSOR_PENDING_KEEPALIVE_MAX_MS): number =>
  parseClampedPositiveMs(raw, PENDING_KEEPALIVE_MAX_DEFAULT_MS, PENDING_KEEPALIVE_MAX_MIN_MS, PENDING_KEEPALIVE_MAX_MAX_MS)
const parsePendingKeepaliveStallMs = (raw = process.env.OPENCLAUDE_CURSOR_PENDING_STALL_MS): number =>
  parseClampedPositiveMs(raw, PENDING_KEEPALIVE_STALL_DEFAULT_MS, PENDING_KEEPALIVE_STALL_MIN_MS, PENDING_KEEPALIVE_STALL_MAX_MS)
const parsePendingKeepaliveMinCpuTicks = (raw = process.env.OPENCLAUDE_CURSOR_PENDING_KEEPALIVE_MIN_CPU_TICKS): number =>
  parseClampedPositiveMs(raw, PENDING_KEEPALIVE_MIN_CPU_TICKS_DEFAULT, PENDING_KEEPALIVE_MIN_CPU_TICKS_MIN, PENDING_KEEPALIVE_MIN_CPU_TICKS_MAX)

function readFileTailUtf8(filePath: string, maxBytes = TRANSCRIPT_TAIL_BYTES): string {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const size = fstatSync(fd).size
    if (size <= 0) return ''
    const length = Math.min(size, Math.max(1, maxBytes))
    const buf = Buffer.alloc(length)
    readSync(fd, buf, 0, length, size - length)
    return buf.toString('utf8')
  } catch (err) {
    void err
    return ''
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch (err) { void err }
    }
  }
}

function summarizeGrownTranscriptProgress(
  dir: string,
  prev: CursorTranscriptFingerprint | null,
  next: CursorTranscriptFingerprint | null,
): string | null {
  if (!dir) return null
  for (const file of findGrownTranscriptFiles(prev, next).slice(0, 3)) {
    const detail = progressDetailFromJsonlTail(readFileTailUtf8(join(dir, file.rel)))
    if (detail) return detail
  }
  return null
}

function resolveCursorWrapperBin(
  override = process.env.OC_CURSOR_WRAPPER_BIN,
  hotConfigAvailable = existsSync(CURSOR_HOTCFG_WRAPPER_BIN),
): string {
  const explicit = override?.trim()
  if (explicit) return explicit
  return hotConfigAvailable ? CURSOR_HOTCFG_WRAPPER_BIN : CURSOR_IMAGE_WRAPPER_BIN
}

function renderCursorPrompt(
  platformContext: string,
  payload: string,
  preamble: string,
  goal: GoalStateSnapshot | null = null,
  opts?: { elidePlatformContext?: boolean },
): string {
  const payloadJson = JSON.stringify(payload).replace(/</g, '\\u003c')
  const goalText = renderCcbGoalPrompt(goal)
  const header = opts?.elidePlatformContext
    ? [resumedEnvelopePreamble('cursor')]
    : [preamble.trimEnd(), '<openclaude_platform_context>', platformContext, '</openclaude_platform_context>']
  return [
    ...header,
    ...(goalText ? ['', goalText] : []),
    '',
    '<openclaude_current_turn_payload_json>',
    'The next line is a JSON string containing the complete current OpenClaude turn payload.',
    payloadJson,
    '</openclaude_current_turn_payload_json>',
  ].join('\n')
}

interface CursorMemoryMcpConfigInput {
  readOnly?: boolean; systemHelpContextFile?: string; identityCompat?: IdentityCompatRuntimeContext
  launch: McpMemoryLaunch; claudeCodePath?: string; tokenFile: string; delegateContextFile: string; agentId: string
  projectId?: string; sessionKey: string; gatewayPort: number; delegationDepth: number
  skillEvalMode?: boolean; skillEvalExclude?: string; skillEvalDraft?: { name: string; dir: string }
  skillTrainRunId?: string
}

function buildCursorMemoryMcpConfig(input: CursorMemoryMcpConfigInput): Record<string, unknown> {
  const env: Record<string, string> = {
    OPENCLAUDE_AGENT_ID: input.agentId,
    OC_AGENT_ID: input.agentId,
    ...identityCompatEnvironment(input.identityCompat),
    ...(input.projectId ? { OPENCLAUDE_PROJECT_ID: input.projectId } : {}),
    OPENCLAUDE_SESSION_KEY: input.sessionKey,
    ...systemHelpEnvironment(input.systemHelpContextFile, input.gatewayPort),
    OPENCLAUDE_GATEWAY_PORT: String(input.gatewayPort),
    OPENCLAUDE_GATEWAY_TOKEN_FILE: input.tokenFile,
    OPENCLAUDE_DELEGATE_CONTEXT_FILE: input.delegateContextFile,
    OPENCLAUDE_DELEGATION_DEPTH: String(input.delegationDepth),
    OPENCLAUDE_ENGINE: 'cursor',
    OPENCLAUDE_ADVISOR_READ_ONLY: input.readOnly ? '1' : '0',
    ...(process.env.OPENCLAUDE_HOME ? { OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME } : {}),
    ...(process.env.OPENCLAUDE_BASELINE_SKILLS_DIR ? { OPENCLAUDE_BASELINE_SKILLS_DIR: process.env.OPENCLAUDE_BASELINE_SKILLS_DIR } : {}),
    ...(input.skillEvalMode ? { OPENCLAUDE_SKILL_EVAL_MODE: '1' } : {}),
    ...(input.skillEvalExclude ? { OPENCLAUDE_SKILL_EVAL_EXCLUDE: input.skillEvalExclude } : {}),
    ...(input.skillEvalDraft ? { OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: input.skillEvalDraft.name, OPENCLAUDE_SKILL_EVAL_DRAFT_DIR: input.skillEvalDraft.dir } : {}),
    ...(input.skillTrainRunId ? { OPENCLAUDE_SKILL_TRAIN_RUN_ID: input.skillTrainRunId } : {}),
  }
  const mcpServers: Record<string, unknown> = {
    'openclaude-memory': { command: input.launch.command, args: input.launch.args, env },
  }
  if (!input.readOnly && !input.skillEvalMode) {
    const openclaudeHome = process.env.OPENCLAUDE_HOME?.trim() || paths.home
    const probeEnv: NodeJS.ProcessEnv = { ...process.env, OPENCLAUDE_HOME: openclaudeHome }
    if (hasRemoteMcpBridgeEndpoint(probeEnv)) {
      const remoteLaunch = resolveMcpRemoteBridgeLaunch(input.claudeCodePath, { fallback: 'node-tsx' })
      if (remoteLaunch) {
        mcpServers[OPENCLAUDE_REMOTE_MCP_SERVER_ID] = {
          command: remoteLaunch.command,
          args: remoteLaunch.args,
          env: buildRemoteMcpBridgeEnv({ openclaudeHome, env: probeEnv }),
        }
      }
    }
  }
  return { mcpServers }
}

function buildCursorSpawnEnv(agentId: string, sessionKey: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: '/run/oc/platform/current/bin:/usr/local/bin:/usr/bin:/bin',
    OC_AGENT_ID: agentId,
    OC_SESSION_KEY: sessionKey,
    OPENCLAUDE_HOME: paths.home,
    OC_MEMORY_POLICY_HOME: paths.home,
  }
  for (const key of CURSOR_SAFE_ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  for (const key of CORE_MEMORY_EMBEDDING_SPAWN_KEYS) {
    const value = process.env[key]?.trim()
    if (value) env[key] = value
  }
  return env
}

export function attachCursorGatewayRouting(
  env: NodeJS.ProcessEnv,
  routing: { gatewayPort: number; contextFile: string; systemHelpContextFile?: string },
): void {
  env.OPENCLAUDE_GATEWAY_PORT = String(routing.gatewayPort)
  env.OPENCLAUDE_DELEGATE_CONTEXT_FILE = routing.contextFile
  env.OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE = routing.systemHelpContextFile ?? ''
  env.OPENCLAUDE_ENGINE = 'cursor'
}

export function cursorChatsRoot(): string { return join(paths.home, CURSOR_CHATS_DIR_NAME) }

export function cursorResumeStorePath(workspacePath: string, sessionId: string): string {
  const wsHash = createHash('md5').update(resolve(workspacePath)).digest('hex')
  return join(cursorChatsRoot(), wsHash, sessionId, 'store.db')
}

export function cursorResumeStoreExists(workspacePath: string, sessionId: string): boolean {
  try { return existsSync(cursorResumeStorePath(workspacePath, sessionId)) } catch (err) { void err; return false }
}

export function usableCursorResumeId(opts: {
  workspacePath?: string | null; liveId?: string | null; mappedId?: string | null
}): string | undefined {
  const workspacePath = typeof opts.workspacePath === 'string' ? opts.workspacePath.trim() : ''
  if (!workspacePath) return undefined
  for (const id of [opts.liveId, opts.mappedId]) {
    if (typeof id === 'string' && id.length > 0 && cursorResumeStoreExists(workspacePath, id)) return id
  }
  return undefined
}

export function cursorResumeStoreDir(workspacePath: string, sessionId: string): string {
  return dirname(cursorResumeStorePath(workspacePath, sessionId))
}

export function isolatedSessionWorkspaceCandidate(
  webSessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return isolatedSessionWorkspaceFromEnv(webSessionId, env)
}

function cursorStoreDbReady(storePath: string): boolean {
  try { return statSync(storePath).isFile() } catch (err) { void err; return false }
}

function copyDirRecursive(src: string, dest: string, afterCopyFile?: (from: string, to: string) => void): void {
  mkdirSync(dest, { recursive: true, mode: 0o700 })
  for (const ent of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, ent.name)
    const to = join(dest, ent.name)
    if (ent.isDirectory()) copyDirRecursive(from, to, afterCopyFile)
    else { copyFileSync(from, to); afterCopyFile?.(from, to) }
  }
}

function listStoreFileSizes(dir: string): Map<string, number> {
  const out = new Map<string, number>()
  const walk = (base: string, prefix: string): void => {
    for (const ent of readdirSync(base, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name
      const full = join(base, ent.name)
      if (ent.isDirectory()) walk(full, rel)
      else { try { out.set(rel, statSync(full).size) } catch (err) { void err; out.set(rel, -1) } }
    }
  }
  walk(dir, '')
  return out
}

function stagingMatchesSource(srcDir: string, stagingDir: string): boolean {
  if (!cursorStoreDbReady(join(stagingDir, 'store.db'))) return false
  const src = listStoreFileSizes(srcDir)
  if (src.size === 0) return false
  const dst = listStoreFileSizes(stagingDir)
  for (const [rel, size] of src) if (dst.get(rel) !== size) return false
  return true
}

function findCursorResumeStoreElsewhere(sessionId: string, currentDir: string): string | undefined {
  let root: string
  let hashes: string[]
  try { root = cursorChatsRoot(); hashes = readdirSync(root) } catch (err) { void err; return undefined }
  const currentResolved = resolve(currentDir)
  let best: { dir: string; mtime: number } | undefined
  for (const hash of hashes) {
    if (!/^[0-9a-f]{32}$/.test(hash)) continue
    const dir = join(root, hash, sessionId)
    if (resolve(dir) === currentResolved) continue
    const store = join(dir, 'store.db')
    if (!cursorStoreDbReady(store)) continue
    let mtime = 0
    try { mtime = statSync(store).mtimeMs } catch (err) { void err }
    if (!best || mtime >= best.mtime) best = { dir, mtime }
  }
  return best?.dir
}

function resolveRelocateSourceDir(opts: {
  resumeId: string; currentWorkspacePath: string; destDir: string
  previousWorkspacePaths?: Array<string | null | undefined>; sessionKey?: string; env: NodeJS.ProcessEnv
}): string | undefined {
  const candidates: Array<string | null | undefined> = [...(opts.previousWorkspacePaths ?? [])]
  const webId = typeof opts.sessionKey === 'string' ? webChatSessionIdFromSessionKey(opts.sessionKey) : undefined
  if (webId) candidates.push(isolatedSessionWorkspaceCandidate(webId, opts.env))
  const seen = new Set<string>()
  const currentKey = resolve(opts.currentWorkspacePath)
  for (const raw of candidates) {
    const prev = typeof raw === 'string' ? raw.trim() : ''
    if (!prev) continue
    const key = resolve(prev)
    if (seen.has(key) || key === currentKey) continue
    seen.add(key)
    if (cursorResumeStoreExists(prev, opts.resumeId)) return cursorResumeStoreDir(prev, opts.resumeId)
  }
  return findCursorResumeStoreElsewhere(opts.resumeId, opts.destDir)
}

function publishRelocatedStaging(
  resumeId: string, sourceDir: string, stagingDir: string, destDir: string, destStore: string,
): { resumeId: string; relocated: boolean } | undefined {
  if (!stagingMatchesSource(sourceDir, stagingDir)) {
    try { rmSync(stagingDir, { recursive: true, force: true }) } catch (err) { void err }
    return undefined
  }
  try {
    renameSync(stagingDir, destDir)
  } catch (err) {
    void err
    try { rmSync(stagingDir, { recursive: true, force: true }) } catch (rmErr) { void rmErr }
    return existsSync(destDir) && cursorStoreDbReady(destStore) ? { resumeId, relocated: false } : undefined
  }
  try { rmSync(sourceDir, { recursive: true, force: true }) } catch (err) {
    void err
    log.warn('Cursor resume store old dir cleanup failed', { resumeId, srcDir: sourceDir })
  }
  return { resumeId, relocated: true }
}

function copyRelocateFallback(
  resumeId: string, sourceDir: string, destParent: string, destDir: string, destStore: string, renameErr: unknown,
): { resumeId: string; relocated: boolean } | undefined {
  if (existsSync(destDir)) return cursorStoreDbReady(destStore) ? { resumeId, relocated: false } : undefined
  let stagingDir: string | undefined
  try {
    stagingDir = mkdtempSync(join(destParent, `.${basename(destDir)}.relocating-`))
    copyDirRecursive(sourceDir, stagingDir, _internals.relocateTest.afterCopyFile)
    return publishRelocatedStaging(resumeId, sourceDir, stagingDir, destDir, destStore)
  } catch (copyErr) {
    if (stagingDir) { try { rmSync(stagingDir, { recursive: true, force: true }) } catch (err) { void err } }
    log.warn('Cursor resume store relocate failed', {
      resumeId, srcDir: sourceDir, destDir, renameErr: String(renameErr), copyErr: String(copyErr),
    })
    return undefined
  }
}

function clearIncompleteDestDir(destDir: string, destStore: string): 'ready' | 'cleared' | 'failed' {
  if (!existsSync(destDir)) return 'cleared'
  if (cursorStoreDbReady(destStore)) return 'ready'
  try { rmSync(destDir, { recursive: true, force: true }) } catch (err) { void err; return 'failed' }
  return existsSync(destDir) || cursorStoreDbReady(destStore) ? 'failed' : 'cleared'
}

export function relocateCursorResumeStore(opts: {
  resumeId: string; currentWorkspacePath: string
  previousWorkspacePaths?: Array<string | null | undefined>; sessionKey?: string; env?: NodeJS.ProcessEnv
}): { resumeId: string; relocated: boolean } | undefined {
  try {
    const resumeId = opts.resumeId.trim()
    const currentWorkspacePath = opts.currentWorkspacePath.trim()
    if (!CURSOR_RESUME_ID_RE.test(resumeId) || !currentWorkspacePath) return undefined
    if (cursorResumeStoreExists(currentWorkspacePath, resumeId)) return { resumeId, relocated: false }
    const destDir = cursorResumeStoreDir(currentWorkspacePath, resumeId)
    const destStore = join(destDir, 'store.db')
    const destState = clearIncompleteDestDir(destDir, destStore)
    if (destState === 'ready') return { resumeId, relocated: false }
    if (destState === 'failed') return undefined
    const sourceDir = resolveRelocateSourceDir({
      resumeId, currentWorkspacePath, destDir,
      previousWorkspacePaths: opts.previousWorkspacePaths, sessionKey: opts.sessionKey, env: opts.env ?? process.env,
    })
    if (!sourceDir) return undefined
    if (resolve(sourceDir) === resolve(destDir)) {
      return cursorStoreDbReady(destStore) ? { resumeId, relocated: false } : undefined
    }
    if (!cursorStoreDbReady(join(sourceDir, 'store.db'))) return undefined
    const destParent = dirname(destDir)
    try { mkdirSync(destParent, { recursive: true, mode: 0o700 }) } catch (err) {
      log.warn('Cursor resume store dest parent create failed', { resumeId, destDir, err: String(err) })
      return undefined
    }
    _internals.relocateTest.attempts += 1
    try {
      if (_internals.relocateTest.forceCopy) {
        const err = new Error('EXDEV') as NodeJS.ErrnoException; err.code = 'EXDEV'; throw err
      }
      renameSync(sourceDir, destDir)
      return cursorStoreDbReady(destStore) ? { resumeId, relocated: true } : undefined
    } catch (renameErr) {
      return copyRelocateFallback(resumeId, sourceDir, destParent, destDir, destStore, renameErr)
    }
  } catch (err) {
    log.warn('Cursor resume store relocate threw', { err: String(err) })
    return undefined
  }
}

function createFencedContextDir(ownedContextDirs: Set<string>): string {
  const tempRoot = realpathSync(tmpdir())
  const contextDir = mkdtempSync(resolve(tempRoot, CURSOR_CONTEXT_DIR_PREFIX))
  ownedContextDirs.add(contextDir)
  try { chmodSync(contextDir, 0o700); return contextDir } catch (err) {
    cleanupFencedContextDir(contextDir, null, ownedContextDirs)
    throw err
  }
}

function cleanupFencedContextDir(
  contextDir: string | null, revokeBrokerHook: (() => void) | null, ownedContextDirs: Set<string>,
): void {
  revokeBrokerHook?.()
  if (!contextDir || !ownedContextDirs.has(contextDir)) return
  ownedContextDirs.delete(contextDir)
  try {
    const tempRoot = realpathSync(tmpdir())
    if (!isAbsolute(contextDir) || dirname(contextDir) !== tempRoot) return
    if (!basename(contextDir).startsWith(CURSOR_CONTEXT_DIR_PREFIX)) return
    const info = lstatSync(contextDir)
    if (info.isSymbolicLink() || !info.isDirectory()) return
    rmSync(contextDir, { recursive: true, force: true })
  } catch (err) { void err }
}

async function setupTurnEfficiencyHooks(
  input: CursorTurnLaunchInput, contextDir: string, env: NodeJS.ProcessEnv, workspaceCwd: string,
): Promise<void> {
  const brokerRequired = isEfficiencyBrokerHookRequired()
  let brokerHook: Awaited<ReturnType<typeof resolveActiveEfficiencyBrokerHook>> = null
  try {
    brokerHook = await resolveActiveEfficiencyBrokerHook({
      protocol: 'cursor', sessionKey: input.opts.sessionKey, gatewayPort: input.opts.config.gateway.port,
      readOnly: Boolean(input.params.readOnly), hermeticNoTools: Boolean(input.opts.hermeticNoTools), workspaceCwd,
    })
    if (brokerRequired && !brokerHook) throw new Error('missing selfhost broker hook binding')
    input.setRevokeBrokerHook(brokerHook?.revoke ?? null)
    const hooks = buildCursorEfficiencyHooks(undefined, undefined, brokerHook ? { brokerApprovalActive: true, brokerHook } : undefined)
    if (brokerRequired && !hooks) throw new Error('missing cursor efficiency hooks config')
    if (hooks) {
      const hooksFile = resolve(contextDir, 'hooks.json')
      atomicWriteJsonFile(hooksFile, hooks, 0o600)
      chmodSync(hooksFile, 0o600)
      env.OPENCLAUDE_CURSOR_HOOKS_JSON = hooksFile
    }
  } catch (err) {
    brokerHook?.revoke()
    input.setRevokeBrokerHook(null)
    if (brokerRequired) throw new Error(`TOOL_BROKER_HOOK_SETUP_FAILED: ${err instanceof Error ? err.message : String(err)}`)
    log.warn('failed to write cursor efficiency hooks', { sessionKey: input.opts.sessionKey }, err)
  }
}

function attachMcpTurnFiles(
  input: CursorTurnLaunchInput, mcpLaunch: McpMemoryLaunch, contextDir: string, env: NodeJS.ProcessEnv,
): void {
  const gatewayToken = input.opts.config.gateway.accessToken
  if (!gatewayToken) throw new Error('Cursor platform MCP gateway token is unavailable')
  const tokenFile = resolve(contextDir, 'gateway-token')
  const configFile = resolve(contextDir, 'mcp.json')
  const contextFile = resolve(contextDir, 'delegate-context')
  writeFileSync(tokenFile, gatewayToken, { mode: 0o600 })
  chmodSync(tokenFile, 0o600)
  const consultTurn = input.params.consultTurn && input.params.turnKey
    ? { turnKey: input.params.turnKey, turnIndex: input.params.consultTurn.turnIndex, configVersion: input.params.consultTurn.configVersion }
    : null
  writeFileSync(contextFile, `${issueParentCallerToken({
    agentId: input.opts.agentId, sessionKey: input.opts.sessionKey, traceId: input.params.traceId,
    depth: input.opts.delegationDepth ?? 0, consultTurn,
  })}\n`, { mode: 0o600 })
  chmodSync(contextFile, 0o600)
  const mcpConfig = buildCursorMemoryMcpConfig({
    readOnly: input.params.readOnly, systemHelpContextFile: input.opts.systemHelpContextFile,
    identityCompat: input.opts.identityCompat, launch: mcpLaunch, claudeCodePath: input.opts.config.auth.claudeCodePath,
    tokenFile, delegateContextFile: contextFile,
    agentId: input.opts.agentId, projectId: input.opts.projectId, sessionKey: input.opts.sessionKey,
    gatewayPort: input.opts.config.gateway.port, delegationDepth: input.opts.delegationDepth ?? 0,
    skillEvalMode: input.opts.skillEvalMode, skillEvalExclude: input.opts.skillEvalExclude,
    skillEvalDraft: input.opts.skillEvalDraft, skillTrainRunId: input.opts.skillTrainRunId,
  })
  writeFileSync(configFile, `${JSON.stringify(mcpConfig, null, 2)}\n`, { mode: 0o600 })
  chmodSync(configFile, 0o600)
  env.OPENCLAUDE_CURSOR_MCP_CONFIG = configFile
  attachCursorGatewayRouting(env, {
    gatewayPort: input.opts.config.gateway.port, contextFile, systemHelpContextFile: input.opts.systemHelpContextFile,
  })
}

function buildTurnLaunchEnv(
  input: CursorTurnLaunchInput, mcpLaunch: McpMemoryLaunch | null, contextDir: string, resumeId: string | null,
): NodeJS.ProcessEnv {
  const env = buildCursorSpawnEnv(input.opts.agentId, input.opts.sessionKey)
  env.OPENCLAUDE_ADVISOR_READ_ONLY = input.params.readOnly ? '1' : '0'
  Object.assign(env, identityCompatEnvironment(input.opts.identityCompat), { OPENCLAUDE_AGENT_ID: input.opts.agentId })
  Object.assign(env, systemHelpEnvironment(input.opts.systemHelpContextFile, input.opts.config.gateway.port))
  if (input.opts.cursorCredentialSelection) {
    env.OPENCLAUDE_CURSOR_SELECTED_KEY = input.opts.cursorCredentialSelection.keyName
    env.OPENCLAUDE_CURSOR_POOL_GENERATION = input.opts.cursorCredentialSelection.poolGeneration
    env.OPENCLAUDE_CURSOR_ACCOUNT_ID = input.opts.cursorCredentialSelection.accountId
    env.OPENCLAUDE_CURSOR_KEY_FINGERPRINT = input.opts.cursorCredentialSelection.keyFingerprint
  }
  if (mcpLaunch) attachMcpTurnFiles(input, mcpLaunch, contextDir, env)
  if (resumeId !== null) env.OPENCLAUDE_CURSOR_RESUME_ID = resumeId
  return env
}

function resolveTurnResumeId(input: CursorTurnLaunchInput, cwd: string, discoveryCwd: string): string | null {
  mkdirSync(cursorChatsRoot(), { recursive: true, mode: 0o700 })
  let workspaceForResume = discoveryCwd
  try { workspaceForResume = realpathSync(discoveryCwd) } catch (err) { void err }
  if (input.nativeId && !cursorResumeStoreExists(workspaceForResume, input.nativeId)) {
    relocateCursorResumeStore({
      resumeId: input.nativeId, currentWorkspacePath: workspaceForResume,
      previousWorkspacePaths: [cwd], sessionKey: input.opts.sessionKey,
    })
  }
  const resumeId = input.nativeId && cursorResumeStoreExists(workspaceForResume, input.nativeId) ? input.nativeId : null
  if (input.nativeId && resumeId === null) input.setNativeId(null)
  return resumeId
}

async function buildAndPersistCursorPromptContext(
  input: CursorTurnLaunchInput,
  repoSnapshot: ReturnType<NonNullable<CursorTurnLaunchInput['opts']['getRepoSnapshot']>> | null,
  cwdDecision: ReturnType<typeof decideEngineCwd>,
  availableMcpTools: string[],
) {
  const platformResult = await buildPromptContext({
    agentId: input.opts.agentId, sessionKey: input.opts.sessionKey, persona: input.opts.persona,
    identityCompat: input.opts.identityCompat?.assets, provider: 'cursor', model: input.currentModel,
    repoSnapshot: repoSnapshot ?? undefined, availableMcpTools, skillEvalExclude: input.opts.skillEvalExclude,
    skillEvalDraft: input.opts.skillEvalDraft, sessionId: input.opts.sessionId, projectId: input.opts.projectId,
  })
  await persistRunContextSnapshot({
    descriptor: input.opts.runContext, applied: platformResult.applied,
    promptContentSha256: platformResult.contentSha256, frozen: platformResult.frozenProjectContext,
    cwd: cwdDecision.cwd, cwdSource: cwdDecision.source, sessionRepoOverlay: cwdDecision.sessionRepoOverlay,
  })
  log.info('prompt_context_built', {
    sessionKey: input.opts.sessionKey, agentId: input.opts.agentId, backend: 'cursor',
    prompt_bytes: Buffer.byteLength(platformResult.content || '', 'utf8'),
    prompt_sha256: createHash('sha256').update(platformResult.content || '', 'utf8').digest('hex').slice(0, 12),
    board_project_id: input.opts.runContext?.boardProjectId ?? input.opts.projectId ?? null,
  })
  return platformResult
}

function decideCursorPromptElision(
  input: CursorTurnLaunchInput,
  platformResult: Awaited<ReturnType<typeof buildPromptContext>>,
  repoSnapshot: ReturnType<NonNullable<CursorTurnLaunchInput['opts']['getRepoSnapshot']>> | null,
  cwdDecision: ReturnType<typeof decideEngineCwd>,
  availableMcpTools: string[],
  resumeId: string | null,
): { cursorPreamble: string; promptInputsKey: string; elidedPlatformContext: boolean } {
  const cursorPreamble = getPlatformPrompt('cursor-preamble', CURSOR_PREAMBLE)
  const ocHome = process.env.OPENCLAUDE_HOME?.trim() || paths.home
  const promptInputsKey = buildResumedEnvelopeInputsKey({
    engine: 'cursor', preamble: cursorPreamble, agentId: input.opts.agentId, projectId: input.opts.projectId,
    sessionId: input.opts.sessionId, cwd: cwdDecision.cwd, cwdSource: cwdDecision.source,
    sessionRepoOverlay: cwdDecision.sessionRepoOverlay, availableMcpTools,
    identityCompatFingerprint: input.opts.identityCompat?.fingerprint, repoSnapshot,
    skillEvalMode: input.opts.skillEvalMode, skillEvalExclude: input.opts.skillEvalExclude,
    skillEvalDraft: input.opts.skillEvalDraft, intelligentUi: platformResult.intelligentUi,
    promptPolicyFingerprint: platformResult.promptPolicyFingerprint,
    frozenProjectContext: platformResult.frozenProjectContext, readOnly: input.params.readOnly,
    applied: platformResult.applied, memoryInstructionsFingerprint: memoryInstructionsFingerprint(input.opts.agentId),
  })
  const elideDecision = decideResumedEnvelopeElision({
    openClaudeHome: ocHome, engine: 'cursor', sessionKey: input.opts.sessionKey,
    requestedResumeId: resumeId, inputsKey: promptInputsKey,
  })
  const elidedPlatformContext = Boolean(resumeId) && elideDecision.elide
  log.info('cursor_prompt_context_mode', {
    sessionKey: input.opts.sessionKey, traceId: input.params.traceId, resumeId,
    decision: elidedPlatformContext ? 'elide_resumed' : 'full_inject', reason: elideDecision.reason,
    savedBytes: elidedPlatformContext ? Buffer.byteLength(platformResult.content || '', 'utf8') : 0,
  })
  return { cursorPreamble, promptInputsKey, elidedPlatformContext }
}

async function prepareTurnLaunch(input: CursorTurnLaunchInput): Promise<CursorTurnLaunchResult> {
  const repoSnapshot =
    input.opts.sessionId && input.opts.getRepoSnapshot ? input.opts.getRepoSnapshot(input.opts.sessionId) : null
  const cwdDecision = decideEngineCwd({
    agentBaseDir: input.opts.agentBaseDir, repoSnapshot, projectBound: Boolean(input.opts.projectId),
  })
  const cwd = cwdDecision.cwd
  const bin = resolveCursorWrapperBin()
  const selected = CURSOR_ENGINE_MODELS.find((model) => model.id === input.currentModel)
  if (!selected) throw new Error(`Cursor model '${String(input.currentModel)}' is not allowlisted`)
  const rawPayload = promptOf(input.params.input)
  if (!rawPayload.startsWith('<openclaude_previous_context_json>\n')) validateCursorTurnPayload(rawPayload)
  const contextDir = createFencedContextDir(input.ownedContextDirs)
  input.setContextDir(contextDir)
  const discoveryCwd = input.params.readOnly ? join(contextDir, 'workspace') : cwd
  if (input.params.readOnly) mkdirSync(discoveryCwd, { mode: 0o700 })
  const mcpLaunch = resolveMcpMemoryLaunch(input.opts.config.auth.claudeCodePath, { fallback: 'node-tsx' })
  const availableMcpTools = mcpLaunch
    ? input.params.readOnly
      ? [...OPENCLAUDE_MEMORY_MCP_TOOLS.filter(isAdvisorReadOnlyMcpTool), 'consult_advisor']
      : [...OPENCLAUDE_MEMORY_MCP_TOOLS]
    : []
  const platformResult = await buildAndPersistCursorPromptContext(input, repoSnapshot, cwdDecision, availableMcpTools)
  const resumeId = resolveTurnResumeId(input, cwd, discoveryCwd)
  const { cursorPreamble, promptInputsKey, elidedPlatformContext } = decideCursorPromptElision(
    input, platformResult, repoSnapshot, cwdDecision, availableMcpTools, resumeId,
  )
  const prompt = await composeBoundedCursorPrompt(
    input,
    (turnPayload) => renderCursorPrompt(platformResult.content, turnPayload, cursorPreamble, input.platformGoal, { elidePlatformContext: elidedPlatformContext }),
    rawPayload,
    cwd,
  )
  const env = buildTurnLaunchEnv(input, mcpLaunch, contextDir, resumeId)
  await setupTurnEfficiencyHooks(input, contextDir, env, discoveryCwd)
  const args = [
    ...(selected.upstreamModel === null ? [] : ['--model', selected.upstreamModel]),
    ...(input.params.readOnly ? ['--mode', 'ask'] : ['--force']),
    '--',
    prompt,
  ]
  return { bin, args, discoveryCwd, env, resumeId, promptInputsKey, elidedPlatformContext }
}

function formatTurnFailure(input: CursorTurnFailureFormatInput): CursorTurnFailureFormatResult {
  const { detail, creditExhausted, interrupted } = input
  const cls = !creditExhausted && detail ? unavailable(detail) : null
  const errorClass = creditExhausted
    ? ('insufficient_credits' as const)
    : detail ? classifyRunError(detail).code : undefined
  const keepRawForTape =
    !creditExhausted && detail != null && (errorClass === 'context_too_long' || /PROMPT_TOO_LONG/.test(detail))
  const safeDetail = creditExhausted
    ? CREDIT_EXHAUSTED_DETAIL
    : detail === null ? null
      : interrupted ? 'Cursor turn cancelled'
        : cls === 'auth' ? 'Cursor authentication unavailable'
          : cls === 'quota' ? 'Cursor quota unavailable'
            : keepRawForTape ? detail : formatCursorCliFailureDetail(detail)
  if (detail && !creditExhausted && !interrupted && cls !== 'auth' && cls !== 'quota' && !keepRawForTape) {
    log.warn('cursor CLI failed', {
      sessionId: input.sessionId, sessionKey: input.sessionKey, traceId: input.traceId,
      requestId: input.requestId, errorClass, error: formatCursorCliFailureLog(detail),
    })
  }
  return { cls, errorClass, safeDetail, creditExhaustedDetail: CREDIT_EXHAUSTED_DETAIL }
}

registerCursorNativeHostDeps({
  prepareTurnLaunch,
  cleanupContextDir: cleanupFencedContextDir,
  formatTurnFailure,
  async checkCreditBudget(input) {
    const fen = await runningCostFenForUsage({ modelId: input.modelId, usage: input.usage })
    return { abort: fen !== null && shouldAbortForCreditBudget(fen, input.budgetFen), detail: CREDIT_EXHAUSTED_DETAIL }
  },
  writeResumedEnvelopeState(input) {
    writeResumedEnvelopeState(process.env.OPENCLAUDE_HOME?.trim() || paths.home, {
      v: 1, engine: 'cursor', sessionKey: input.sessionKey,
      resumeId: input.resumeId, inputsKey: input.inputsKey, updatedAt: input.updatedAt,
    })
  },
  clearResumedEnvelopeState(sessionKey) {
    clearResumedEnvelopeState(process.env.OPENCLAUDE_HOME?.trim() || paths.home, 'cursor', sessionKey)
  },
  readKeepaliveEnvConfig() {
    return {
      intervalMs: parsePendingKeepaliveIntervalMs(), maxMs: parsePendingKeepaliveMaxMs(),
      stallMs: parsePendingKeepaliveStallMs(), minCpuDeltaTicks: parsePendingKeepaliveMinCpuTicks(),
    }
  },
  summarizeGrownTranscriptProgress,
})

export const _internals = {
  relocateTest: {
    forceCopy: false,
    afterCopyFile: undefined as undefined | ((from: string, to: string) => void),
    attempts: 0,
    reset(): void { this.forceCopy = false; this.afterCopyFile = undefined; this.attempts = 0 },
  },
  CURSOR_PREAMBLE, OPENCLAUDE_MEMORY_MCP_TOOLS, formatPresentOptionsFence, promptOf, renderCursorPrompt,
  promptWithStoredGoal(adapter: CursorAdapter, platformContext: string, payload: string, preamble: string): string {
    return renderCursorPrompt(platformContext, payload, preamble, adapter.getPlatformGoalForTest())
  },
  validateCursorTurnPayload, validateCursorFinalPrompt, buildCursorMemoryMcpConfig, buildCursorSpawnEnv,
  attachCursorGatewayRouting, CURSOR_HOTCFG_WRAPPER_BIN, CURSOR_IMAGE_WRAPPER_BIN, resolveCursorWrapperBin,
  toolNameOf, toolInputOf, toolFailed, toolOutputOf, questionSkippedByRuntime,
  parsePendingKeepaliveIntervalMs, parsePendingKeepaliveMaxMs, parsePendingKeepaliveStallMs, parsePendingKeepaliveMinCpuTicks,
  PENDING_KEEPALIVE_INTERVAL_DEFAULT_MS, PENDING_KEEPALIVE_INTERVAL_MIN_MS, PENDING_KEEPALIVE_INTERVAL_MAX_MS,
  PENDING_KEEPALIVE_MAX_DEFAULT_MS, PENDING_KEEPALIVE_MAX_MIN_MS, PENDING_KEEPALIVE_MAX_MAX_MS,
  PENDING_KEEPALIVE_STALL_DEFAULT_MS, PENDING_KEEPALIVE_STALL_MIN_MS, PENDING_KEEPALIVE_STALL_MAX_MS,
  PENDING_KEEPALIVE_MIN_CPU_TICKS_DEFAULT, PENDING_KEEPALIVE_MIN_CPU_TICKS_MIN, PENDING_KEEPALIVE_MIN_CPU_TICKS_MAX,
  setPendingKeepaliveTestHooks, readFileTailUtf8, progressDetailFromJsonlTail,
  summarizeGrownTranscriptProgress, fallbackPendingToolProgress, isBlockingOcMemoryDelegateCommand,
}

registerEngine('cursor', (opts) => {
  // Resolve this route before constructing any real credential-pool selector.
  return new CursorRoutingAdapter(opts)
})
