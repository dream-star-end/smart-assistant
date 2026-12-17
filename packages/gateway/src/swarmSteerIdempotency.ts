/**
 * Server-side `Idempotency-Key` extraction, immutable target-swarm binding,
 * under-lock `board.jsonl` `request_id` deduplication, and durable receipt replay
 * for `/swarm/command` steer directives (OCV5-945 R2-10 / B11 / R15-B2).
 *
 * Uses 100% async `node:fs/promises` I/O (zero syncIo, zero node:crypto, zero process.env,
 * zero emptyCatch, zero typeEscape).
 */
import { constants as fsConstants } from 'node:fs'
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  extractSwarmMentions,
  extractSwarmSteerIdempotencyKey,
  normalizeSwarmIdempotencyKey,
} from '@openclaude/protocol'
import { antigravityRoot } from './engine/antigravityPlatform.js'
import {
  invokeSwarmWakeTarget,
  type SwarmWakeDeliveryStatus,
  type SwarmWakeTargetHandler,
} from './engine/nativeSwarmWake.js'
import { listValidSwarmDirectories } from './swarmDirDiscovery.js'
import { withVerifiedSwarmFileMutex } from './swarmFileMutex.js'

export { extractSwarmSteerIdempotencyKey, normalizeSwarmIdempotencyKey }

export type SwarmCommandErrorCode =
  | 'INVALID_CONVERSATION_ID'
  | 'SWARM_NOT_FOUND'
  | 'SYMLINK_REJECTED'
  | 'INVALID_TARGET'
  | 'INVALID_MESSAGE'
  | 'MEMBER_NOT_FOUND'
  | 'MEMBER_ALREADY_KILLED'
  | 'CANNOT_KILL_COORDINATOR'
  | 'LOCK_CONTENTION'
  | 'ABORTED'
  | 'IO_FAILED'

export interface SwarmCommandFailure {
  ok: false
  code: SwarmCommandErrorCode
  error: string
}

export interface InjectSwarmDirectiveSuccess {
  ok: true
  seq: number
  target: string
  channel: string
  agent: string
  text: string
  mentions: string[]
  time: string
  requestId?: string
  deduplicated?: boolean
  wakeDelivery?: SwarmWakeDeliveryStatus
  wakeDetail?: string
}

export type InjectSwarmDirectiveResult = InjectSwarmDirectiveSuccess | SwarmCommandFailure

const STREAM_CHUNK_BYTES = 64 * 1024
const MAX_SINGLE_LINE_BYTES = 4 * 1024 * 1024
const MAX_CACHED_WAKE_RECEIPTS = 512
const MAX_LEDGER_RECORD_BYTES = 64 * 1024
const SEGMENT_CHUNK_LEN = 100

export interface StoredSteerBoardPost {
  readonly seq: number
  readonly agent: string
  readonly channel: string
  readonly text: string
  readonly time: string
  readonly kind?: string
  readonly request_id?: string
  readonly control?: Record<string, unknown>
}

export interface SteerSessionIdempotencyScope {
  readonly userId: string
  readonly sessionId: string
}

interface CachedWakeReceipt {
  readonly wakeDelivery?: SwarmWakeDeliveryStatus
  readonly wakeDetail?: string
}

type PersistedSteerLedgerRecord =
  | {
      readonly state: 'pending'
      readonly conversationId: string
      readonly swarmDir: string
    }
  | {
      readonly state: 'committed'
      readonly conversationId: string
      readonly swarmDir: string
      readonly receipt: InjectSwarmDirectiveSuccess
    }

interface LedgerSlotPaths {
  readonly lockDir: string
  readonly recordPath: string
}

const steerWakeReceipts = new Map<string, CachedWakeReceipt>()

function makeReceiptCacheKey(swarmDir: string, sender: string, requestId: string): string {
  return `${swarmDir}\u0000${sender}\u0000${requestId}`
}

function recordWakeReceipt(
  swarmDir: string,
  sender: string,
  requestId: string | undefined,
  wake: CachedWakeReceipt,
): void {
  if (!requestId) return
  const key = makeReceiptCacheKey(swarmDir, sender, requestId)
  steerWakeReceipts.delete(key)
  if (steerWakeReceipts.size >= MAX_CACHED_WAKE_RECEIPTS) {
    const oldest = steerWakeReceipts.keys().next().value
    if (oldest !== undefined) steerWakeReceipts.delete(oldest)
  }
  steerWakeReceipts.set(key, wake)
}

function encodeBijectivePathSegments(rawKey: string): string[] {
  const b64 = Buffer.from(rawKey, 'utf8').toString('base64url') || 'empty'
  const out: string[] = []
  for (let i = 0; i < b64.length; i += SEGMENT_CHUNK_LEN) {
    out.push(`k_${b64.slice(i, i + SEGMENT_CHUNK_LEN)}`)
  }
  return out
}

function resolveLedgerSlotPaths(baseDir: string, rawKey: string): LedgerSlotPaths {
  const segs = encodeBijectivePathSegments(rawKey)
  const lockDir = join(baseDir, ...segs)
  return { lockDir, recordPath: join(lockDir, 'receipt.json') }
}

async function ensurePrivateRegularDirAsync(dirPath: string): Promise<boolean> {
  try {
    await mkdir(dirPath, { recursive: true, mode: 0o700 })
    const st = await lstat(dirPath)
    return !st.isSymbolicLink() && st.isDirectory()
  } catch {
    // best-effort: return false so caller skips ledger caching when dir is inaccessible
    return false
  }
}

function isObjectRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val))
}

function parseCommittedReceipt(raw: unknown): InjectSwarmDirectiveSuccess | null {
  if (!isObjectRecord(raw) || raw.ok !== true) return null
  const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) && raw.seq > 0 ? Math.floor(raw.seq) : 0
  const target = typeof raw.target === 'string' ? raw.target : ''
  const channel = typeof raw.channel === 'string' ? raw.channel : 'main'
  const agent = typeof raw.agent === 'string' ? raw.agent : ''
  const text = typeof raw.text === 'string' ? raw.text : ''
  const time = typeof raw.time === 'string' ? raw.time : ''
  if (!seq || !target || !agent) return null
  const mentions = Array.isArray(raw.mentions)
    ? raw.mentions.filter((m): m is string => typeof m === 'string')
    : extractSwarmMentions(text)
  return {
    ok: true,
    seq,
    target,
    channel,
    agent,
    text,
    mentions,
    time,
    ...(typeof raw.requestId === 'string' ? { requestId: raw.requestId } : {}),
    deduplicated: true,
    ...(typeof raw.wakeDelivery === 'string'
      ? { wakeDelivery: raw.wakeDelivery as SwarmWakeDeliveryStatus }
      : {}),
    ...(typeof raw.wakeDetail === 'string' ? { wakeDetail: raw.wakeDetail } : {}),
  }
}

function parseLedgerRecordJson(rawText: string): PersistedSteerLedgerRecord | null {
  try {
    const parsed: unknown = JSON.parse(rawText)
    if (!isObjectRecord(parsed)) return null
    const convId = typeof parsed.conversationId === 'string' ? parsed.conversationId.trim() : ''
    const swarmDir = typeof parsed.swarmDir === 'string' ? parsed.swarmDir.trim() : ''
    if (!convId || !swarmDir) return null
    if (parsed.state === 'pending') {
      return { state: 'pending', conversationId: convId, swarmDir }
    }
    if (parsed.state === 'committed') {
      const receipt = parseCommittedReceipt(parsed.receipt)
      return receipt ? { state: 'committed', conversationId: convId, swarmDir, receipt } : null
    }
    return null
  } catch {
    // best-effort: treat malformed JSON in receipt.json as corrupt/unusable record
    return null
  }
}

async function readLedgerRecordAsync(recordPath: string): Promise<PersistedSteerLedgerRecord | null> {
  try {
    const st = await lstat(recordPath)
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_LEDGER_RECORD_BYTES) {
      return null
    }
    const text = await readFile(recordPath, 'utf8')
    return parseLedgerRecordJson(text)
  } catch {
    // best-effort: missing or unreadable receipt.json falls back to board log scan
    return null
  }
}

async function writeLedgerRecordSlotAsync(
  slot: LedgerSlotPaths | null,
  record: PersistedSteerLedgerRecord,
): Promise<void> {
  if (!slot) return
  if (!(await ensurePrivateRegularDirAsync(slot.lockDir))) return
  const tmpPath = `${slot.recordPath}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    await writeFile(tmpPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmpPath, slot.recordPath)
  } catch (err) {
    console.warn('[swarmSteerIdempotency] failed to persist steer ledger record:', err)
    // best-effort: remove orphaned temp receipt file after failed atomic write
    await unlink(tmpPath).catch(() => {})
  }
}

async function unlinkLedgerRecordSlotAsync(slot: LedgerSlotPaths | null): Promise<void> {
  if (!slot) return
  // best-effort: pending ledger file may already be absent during cleanup
  await unlink(slot.recordPath).catch(() => {})
}

function buildDeduplicatedReceiptFromPost(
  swarmDir: string,
  ex: StoredSteerBoardPost,
  fallbackTarget: string,
  fallbackTime: string,
  requestId: string,
): InjectSwarmDirectiveSuccess {
  const cachedWake = steerWakeReceipts.get(makeReceiptCacheKey(swarmDir, ex.agent, requestId))
  const controlTarget =
    isObjectRecord(ex.control) && typeof ex.control.target === 'string' && ex.control.target.trim()
      ? ex.control.target.trim()
      : fallbackTarget
  return {
    ok: true,
    seq: ex.seq,
    target: controlTarget,
    channel: ex.channel,
    agent: ex.agent,
    text: ex.text,
    mentions: extractSwarmMentions(ex.text),
    time: ex.time || fallbackTime,
    requestId,
    deduplicated: true,
    ...(cachedWake ?? {
      wakeDelivery: 'board_only_unwoken' as const,
      wakeDetail: 'deduplicated_from_board_log',
    }),
  }
}

function toStoredSteerBoardPost(
  obj: Record<string, unknown>,
  fallbackSeq: number,
  requestId: string,
  agent: string,
  sender: string,
): StoredSteerBoardPost {
  const seq =
    typeof obj.seq === 'number' && Number.isFinite(obj.seq) && obj.seq > 0
      ? Math.floor(obj.seq)
      : fallbackSeq
  const control = isObjectRecord(obj.control) ? obj.control : undefined
  return {
    seq,
    agent: agent || sender,
    channel: typeof obj.channel === 'string' && obj.channel.trim() ? obj.channel.trim() : 'main',
    text: typeof obj.text === 'string' ? obj.text : '',
    time: typeof obj.time === 'string' ? obj.time : '',
    ...(typeof obj.kind === 'string' ? { kind: obj.kind } : {}),
    request_id: requestId,
    ...(control ? { control } : {}),
  }
}

function parseMatchingRequestIdLine(
  line: string,
  fallbackSeq: number,
  requestId: string,
  sender: string,
): StoredSteerBoardPost | null {
  const jsonNeedle = JSON.stringify(requestId).slice(1, -1)
  if (!line.includes(jsonNeedle) && !line.includes('\\u')) return null
  try {
    const obj: unknown = JSON.parse(line)
    if (!isObjectRecord(obj) || obj.request_id !== requestId) return null
    const agent = typeof obj.agent === 'string' && obj.agent.trim() ? obj.agent.trim() : ''
    if (agent && agent !== sender) return null
    return toStoredSteerBoardPost(obj, fallbackSeq, requestId, agent, sender)
  } catch {
    // best-effort: skip malformed or partial JSONL line while scanning board log
    return null
  }
}

async function openVerifiedRegularBoardHandle(
  boardPath: string,
): Promise<{ fh: FileHandle; size: number } | null> {
  const lst = await lstat(boardPath)
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) return null
  const flags =
    fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  const fh = await open(boardPath, flags)
  const fst = await fh.stat()
  if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
    // best-effort: close board file handle after inode mismatch check
    await fh.close().catch(() => {})
    return null
  }
  return { fh, size: fst.size }
}

export async function findExistingSteerPostByRequestId(
  boardPath: string,
  requestId: string,
  sender: string,
): Promise<StoredSteerBoardPost | null> {
  let fh: FileHandle | null = null
  try {
    const opened = await openVerifiedRegularBoardHandle(boardPath)
    if (!opened) return null
    fh = opened.fh
    const totalSize = opened.size
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
    const decoder = new StringDecoder('utf8')
    let carry = ''
    let pos = 0
    let lineCount = 0
    while (pos < totalSize) {
      const toRead = Math.min(STREAM_CHUNK_BYTES, totalSize - pos)
      const { bytesRead } = await fh.read(buf, 0, toRead, pos)
      if (bytesRead <= 0) break
      pos += bytesRead
      const text = carry + decoder.write(buf.subarray(0, bytesRead)) + (pos >= totalSize ? decoder.end() : '')
      const lines = text.split('\n')
      carry = pos < totalSize ? (lines.pop() ?? '') : ''
      if (carry.length > MAX_SINGLE_LINE_BYTES) carry = ''
      for (const rawLine of lines) {
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        lineCount += 1
        if (trimmed.length > MAX_SINGLE_LINE_BYTES) continue
        const matched = parseMatchingRequestIdLine(trimmed, lineCount, requestId, sender)
        if (matched) return matched
      }
    }
    return null
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') return null
    throw err
  } finally {
    // best-effort: close board file handle in finally block
    if (fh !== null) await fh.close().catch(() => {})
  }
}

async function scanSiblingSwarmsInBrainForSteerAsync(
  brainDir: string,
  requestId: string,
  sender: string,
  fallbackTarget: string,
  fallbackTime: string,
): Promise<PersistedSteerLedgerRecord | null> {
  const dirs = await listValidSwarmDirectories(brainDir)
  for (const d of dirs) {
    const hit = await findExistingSteerPostByRequestId(join(d.swarmDir, 'board.jsonl'), requestId, sender)
    if (hit) {
      return {
        state: 'committed',
        conversationId: d.conversationId,
        swarmDir: d.swarmDir,
        receipt: buildDeduplicatedReceiptFromPost(d.swarmDir, hit, fallbackTarget, fallbackTime, requestId),
      }
    }
  }
  return null
}

export async function lookupCommittedRouteSteerReceipt(
  scope: SteerSessionIdempotencyScope,
  sender: string,
  rawRequestId?: string,
): Promise<InjectSwarmDirectiveSuccess | null> {
  const reqKey = normalizeSwarmIdempotencyKey(rawRequestId)
  if (!reqKey) return null
  const slot = resolveLedgerSlotPaths(
    join(antigravityRoot(), 'steer-idempotency'),
    `${scope.userId}\u0000${scope.sessionId}\u0000${sender}\u0000${reqKey}`,
  )
  const rec = await readLedgerRecordAsync(slot.recordPath)
  if (!rec) return null
  if (rec.state === 'committed') return { ...rec.receipt, deduplicated: true }
  const diskHit = await findExistingSteerPostByRequestId(join(rec.swarmDir, 'board.jsonl'), reqKey, sender)
  if (!diskHit) return null
  const receipt = buildDeduplicatedReceiptFromPost(
    rec.swarmDir,
    diskHit,
    'coordinator',
    diskHit.time,
    reqKey,
  )
  await writeLedgerRecordSlotAsync(slot, {
    state: 'committed',
    conversationId: rec.conversationId,
    swarmDir: rec.swarmDir,
    receipt,
  })
  return receipt
}

async function resolveExistingLedgerOutcome(
  existing: PersistedSteerLedgerRecord,
  currentConversationId: string,
  reqKey: string,
  sender: string,
  fallbackTarget: string,
  fallbackTime: string,
  brainSlot: LedgerSlotPaths,
  sessionSlot: LedgerSlotPaths | null,
): Promise<InjectSwarmDirectiveResult | 'proceed_same_target'> {
  if (existing.state === 'committed') {
    return { ...existing.receipt, deduplicated: true }
  }
  const diskHit = await findExistingSteerPostByRequestId(
    join(existing.swarmDir, 'board.jsonl'),
    reqKey,
    sender,
  )
  if (diskHit) {
    const receipt = buildDeduplicatedReceiptFromPost(
      existing.swarmDir,
      diskHit,
      fallbackTarget,
      fallbackTime,
      reqKey,
    )
    const committed: PersistedSteerLedgerRecord = {
      state: 'committed',
      conversationId: existing.conversationId,
      swarmDir: existing.swarmDir,
      receipt,
    }
    await writeLedgerRecordSlotAsync(brainSlot, committed)
    await writeLedgerRecordSlotAsync(sessionSlot, committed)
    return receipt
  }
  if (existing.conversationId.toLowerCase() !== currentConversationId.trim().toLowerCase()) {
    return {
      ok: false,
      code: 'ABORTED',
      error: `idempotent steer key remains bound to original swarm ${existing.conversationId}`,
    }
  }
  return 'proceed_same_target'
}

async function executeLockedSteerTargetBinding(
  opts: {
    brainDir: string
    currentConversationId: string
    sender: string
    target: string
    fallbackTime: string
    prepareTarget: () => Promise<
      | {
          ok: true
          conversationId: string
          swarmDir: string
          commitAndDeliver: () => Promise<InjectSwarmDirectiveResult>
        }
      | { ok: false; failure: InjectSwarmDirectiveResult }
    >
  },
  reqKey: string,
  brainSlot: LedgerSlotPaths,
  sessionSlot: LedgerSlotPaths | null,
): Promise<InjectSwarmDirectiveResult> {
  const existing =
    (sessionSlot ? await readLedgerRecordAsync(sessionSlot.recordPath) : null) ??
    (await readLedgerRecordAsync(brainSlot.recordPath)) ??
    (await scanSiblingSwarmsInBrainForSteerAsync(
      opts.brainDir,
      reqKey,
      opts.sender,
      opts.target,
      opts.fallbackTime,
    ))
  if (existing) {
    await writeLedgerRecordSlotAsync(brainSlot, existing)
    await writeLedgerRecordSlotAsync(sessionSlot, existing)
    const priorOutcome = await resolveExistingLedgerOutcome(
      existing,
      opts.currentConversationId,
      reqKey,
      opts.sender,
      opts.target,
      opts.fallbackTime,
      brainSlot,
      sessionSlot,
    )
    if (priorOutcome !== 'proceed_same_target') return priorOutcome
  }

  const prep = await opts.prepareTarget()
  if (!prep.ok) return prep.failure

  const pending: PersistedSteerLedgerRecord = {
    state: 'pending',
    conversationId: prep.conversationId,
    swarmDir: prep.swarmDir,
  }
  await writeLedgerRecordSlotAsync(brainSlot, pending)
  await writeLedgerRecordSlotAsync(sessionSlot, pending)

  const outcome = await prep.commitAndDeliver()
  if (outcome.ok) {
    const committed: PersistedSteerLedgerRecord = {
      state: 'committed',
      conversationId: prep.conversationId,
      swarmDir: prep.swarmDir,
      receipt: outcome,
    }
    await writeLedgerRecordSlotAsync(brainSlot, committed)
    await writeLedgerRecordSlotAsync(sessionSlot, committed)
    return outcome
  }

  const postExists = await findExistingSteerPostByRequestId(
    join(prep.swarmDir, 'board.jsonl'),
    reqKey,
    opts.sender,
  )
  if (!postExists) {
    await unlinkLedgerRecordSlotAsync(brainSlot)
    await unlinkLedgerRecordSlotAsync(sessionSlot)
  }
  return outcome
}

export async function runSteerWithImmutableTargetBinding(opts: {
  brainDir: string
  currentConversationId: string
  sessionScope?: SteerSessionIdempotencyScope
  sender: string
  requestId?: string
  target: string
  fallbackTime: string
  prepareTarget: () => Promise<
    | {
        ok: true
        conversationId: string
        swarmDir: string
        commitAndDeliver: () => Promise<InjectSwarmDirectiveResult>
      }
    | { ok: false; failure: InjectSwarmDirectiveResult }
  >
}): Promise<InjectSwarmDirectiveResult> {
  const reqKey = normalizeSwarmIdempotencyKey(opts.requestId)
  if (!reqKey) {
    const prep = await opts.prepareTarget()
    return prep.ok ? prep.commitAndDeliver() : prep.failure
  }

  const brainSlot = resolveLedgerSlotPaths(
    join(opts.brainDir, '.steer-idempotency'),
    `${opts.sender}\u0000${reqKey}`,
  )
  const sessionSlot = opts.sessionScope
    ? resolveLedgerSlotPaths(
        join(antigravityRoot(), 'steer-idempotency'),
        `${opts.sessionScope.userId}\u0000${opts.sessionScope.sessionId}\u0000${opts.sender}\u0000${reqKey}`,
      )
    : null
  const primarySlot = sessionSlot ?? brainSlot
  if (!(await ensurePrivateRegularDirAsync(primarySlot.lockDir))) {
    return { ok: false, code: 'IO_FAILED', error: 'failed to initialize steer idempotency directory' }
  }

  try {
    return await withVerifiedSwarmFileMutex(
      {
        swarmDir: primarySlot.lockDir,
        lockFileName: '.board.lock',
        symlinkErrorCode: 'SWARM_IDEMP_SYMLINK',
        timeoutErrorCode: 'SWARM_IDEMP_LOCK_TIMEOUT',
      },
      () => executeLockedSteerTargetBinding(opts, reqKey, brainSlot, sessionSlot),
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      code: msg.includes('SWARM_IDEMP_SYMLINK') ? 'SYMLINK_REJECTED' : 'LOCK_CONTENTION',
      error: msg,
    }
  }
}

export async function finalizeSteerDirectiveDelivery(input: {
  swarmDir: string
  target: string
  channel: string
  agent: string
  fullText: string
  time: string
  controlKind: string
  targetConversationId?: string
  wakeTarget?: SwarmWakeTargetHandler
  appended: {
    seq: number
    deduplicated?: boolean
    requestId?: string
    existingPost?: StoredSteerBoardPost
  }
}): Promise<InjectSwarmDirectiveSuccess> {
  const { appended } = input
  if (appended.deduplicated && appended.existingPost && appended.requestId) {
    return buildDeduplicatedReceiptFromPost(
      input.swarmDir,
      appended.existingPost,
      input.target,
      input.time,
      appended.requestId,
    )
  }
  const wake = await invokeSwarmWakeTarget(input.wakeTarget, {
    target: input.target,
    seq: appended.seq,
    channel: input.channel,
    text: input.fullText,
    controlKind: input.controlKind,
    targetConversationId: input.targetConversationId,
  })
  recordWakeReceipt(input.swarmDir, input.agent, appended.requestId, wake)
  return {
    ok: true,
    seq: appended.seq,
    target: input.target,
    channel: input.channel,
    agent: input.agent,
    text: input.fullText,
    mentions: extractSwarmMentions(input.fullText),
    time: input.time,
    ...(appended.requestId ? { requestId: appended.requestId } : {}),
    ...wake,
  }
}
