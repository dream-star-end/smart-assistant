/**
 * Native Architecture Steward 1+1 Round Ledger & Prior-Receipt Incremental Scope Freeze (OCV5-949).
 *
 * Responsibilities:
 *   - Deterministic branch/worktree-scoped chain identity (zero collision across parallel PRs sharing baseSha)
 *   - Atomic lockfile-protected round reservation, commit, abort & dead-PID stale-lock reclamation
 *   - Enforces the 1+1 round cap (default maxRounds=2) before spending LLM tokens unless an audited
 *     `--allow-extra-round-reason` (>= 12 chars) is explicitly provided
 *   - Verifies prior veto receipts fail-closed (trust boundary, non-symlink, mode, owner, digest/HMAC,
 *     exact baseSha match, verdict === 'veto') and generates the incremental scope-freeze prompt block
 *     with an explicit non-weakening exemption for all P0, security, billing/accounting, and main-path failures.
 */
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { runGit } from './archStewardGitDiff.js'
import { resolveStewardHmacKeyState, verifyArchStewardReceipt } from './archStewardReceipt.js'
import {
  ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
  type ArchStewardReceipt,
  DEFAULT_STEWARD_HMAC_KEY_ENV,
  SHA40_RE,
} from './archStewardTypes.js'

export const DEFAULT_MAX_STEWARD_ROUNDS = 2
export const MIN_EXTRA_ROUND_REASON_LEN = 12
const STALE_LOCK_MS = 120_000
const STALE_IN_PROGRESS_MS = 30 * 60_000
const LOCK_WAIT_MS = 10_000

export interface StewardRoundEntry {
  reservationId: string
  roundIndex: number
  headSha: string
  status: 'in_progress' | 'approve' | 'veto' | 'aborted'
  pid: number
  startedAt: string
  finishedAt?: string
  receiptPath?: string
  priorHeadSha?: string
  extraRoundReason?: string
  abortReason?: string
}

export interface StewardChainLedger {
  schemaVersion: 1
  chainKey: string
  chainLabel: string
  baseSha: string
  lastVetoReceiptPath?: string
  rounds: StewardRoundEntry[]
}

export interface VerifiedPriorReceipt {
  path: string
  receipt: ArchStewardReceipt
}

export interface PrepareStewardRoundOptions {
  root: string
  baseSha: string
  headSha: string
  outPath: string
  govRoot: string
  priorReceiptMode: string
  maxRounds: number
  allowExtraRoundReason?: string
  chainId?: string
  roundLedgerDir?: string
  hmacKeyFile?: string
  hmacKeyEnv?: string
  requireRootOwner: boolean
  readOnly: boolean
  pid?: number
  nowMs?: number
  env?: NodeJS.ProcessEnv
}

export interface PrepareStewardRoundResult {
  chainKey: string
  chainLabel: string
  ledgerPath: string
  reservationId?: string
  roundIndex: number
  completedRounds: number
  maxRounds: number
  extraRoundAuthorized: boolean
  priorReceiptPath?: string
  priorHeadSha?: string
  incrementalPromptSection: string
}

function canonPath(p: string): string {
  try {
    return realpathSync(p)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return path.resolve(p)
    throw err
  }
}

function isInsideDir(candidate: string, dir: string): boolean {
  const rel = path.relative(canonPath(dir), canonPath(candidate))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, ms)
}

export function resolveStewardChainIdentity(opts: {
  root: string
  baseSha: string
  chainId?: string
}): { chainKey: string; chainLabel: string } {
  const base = opts.baseSha.trim().toLowerCase()
  const explicit = opts.chainId?.trim()
  if (explicit) {
    const safe = explicit.replace(/[^A-Za-z0-9._:/-]/g, '_')
    const key = createHash('sha256').update(`explicit\0${safe}\0${base}`).digest('hex').slice(0, 32)
    return { chainKey: key, chainLabel: `explicit:${safe}@${base.slice(0, 12)}` }
  }
  const canonRoot = canonPath(opts.root)
  let commonDir = canonRoot
  let branch = ''
  try {
    const rawCommon = runGit(opts.root, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]).trim()
    if (rawCommon) commonDir = canonPath(rawCommon)
  } catch {
    commonDir = canonRoot
  }
  try {
    branch = runGit(opts.root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim()
  } catch {
    branch = ''
  }
  if (branch) {
    const key = createHash('sha256')
      .update(`branch\0${commonDir}\0${branch}\0${base}`)
      .digest('hex')
      .slice(0, 32)
    return { chainKey: key, chainLabel: `branch:${branch}@${base.slice(0, 12)}` }
  }
  const key = createHash('sha256')
    .update(`detached\0${canonRoot}\0${base}`)
    .digest('hex')
    .slice(0, 32)
  return { chainKey: key, chainLabel: `detached:${path.basename(canonRoot)}@${base.slice(0, 12)}` }
}

export function resolveRoundLedgerDir(opts: {
  outPath: string
  govRoot: string
  explicitLedgerDir?: string
  env?: NodeJS.ProcessEnv
}): string {
  const env = opts.env ?? process.env
  const explicit = opts.explicitLedgerDir?.trim() || env.OC_STEWARD_ROUND_LEDGER_DIR?.trim()
  if (explicit) return path.resolve(explicit)
  const outDir = path.dirname(path.resolve(opts.outPath))
  if (isInsideDir(outDir, opts.govRoot)) {
    return path.join(canonPath(opts.govRoot), 'steward-rounds')
  }
  return path.join(outDir, '.steward-rounds')
}

function readLockOwner(
  lockPath: string,
): { pid?: number; createdAtMs?: number; token?: string } | null {
  try {
    return JSON.parse(readFileSync(lockPath, 'utf8')) as {
      pid?: number
      createdAtMs?: number
      token?: string
    }
  } catch {
    return null
  }
}

export function withChainLock<T>(lockPath: string, nowMs: number, fn: () => T): T {
  mkdirSync(path.dirname(lockPath), { recursive: true })
  const token = `${process.pid}-${nowMs}-${Math.random().toString(16).slice(2, 10)}`
  const deadline = Date.now() + LOCK_WAIT_MS
  let acquired = false
  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), token }),
          'utf8',
        )
      } finally {
        closeSync(fd)
      }
      acquired = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      const owner = readLockOwner(lockPath)
      const age = owner?.createdAtMs ? Date.now() - owner.createdAtMs : STALE_LOCK_MS + 1
      const stale = age > STALE_LOCK_MS || (owner?.pid !== undefined && !isPidAlive(owner.pid))
      if (stale) {
        try {
          unlinkSync(lockPath)
        } catch (uErr) {
          if ((uErr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw uErr
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out acquiring steward round ledger lock: ${lockPath}`)
      }
      sleepSync(25)
    }
  }
  try {
    return fn()
  } finally {
    const cur = readLockOwner(lockPath)
    if (!cur || cur.token === token) {
      try {
        unlinkSync(lockPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.error(
            `[arch-steward-incremental] lock cleanup warning: ${(err as Error).message}`,
          )
        }
      }
    }
  }
}

function loadLedger(
  ledgerPath: string,
  chainKey: string,
  chainLabel: string,
  baseSha: string,
): StewardChainLedger {
  if (!existsSync(ledgerPath)) {
    return { schemaVersion: 1, chainKey, chainLabel, baseSha, rounds: [] }
  }
  const st = lstatSync(ledgerPath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`steward round ledger must be a regular file (no symlinks): ${ledgerPath}`)
  }
  const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Partial<StewardChainLedger>
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.rounds)) {
    throw new Error(`corrupted steward round ledger: ${ledgerPath}`)
  }
  return {
    schemaVersion: 1,
    chainKey: parsed.chainKey || chainKey,
    chainLabel: parsed.chainLabel || chainLabel,
    baseSha: parsed.baseSha || baseSha,
    lastVetoReceiptPath: parsed.lastVetoReceiptPath,
    rounds: parsed.rounds,
  }
}

function saveLedgerAtomic(ledgerPath: string, ledger: StewardChainLedger): void {
  mkdirSync(path.dirname(ledgerPath), { recursive: true })
  const tmp = `${ledgerPath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 })
  renameSync(tmp, ledgerPath)
}

export function verifyTrustedPriorVetoReceipt(opts: {
  filePath: string
  root: string
  expectedBaseSha: string
  currentHeadSha: string
  hmacKey?: string
  requireHmac: boolean
  requireRootOwner: boolean
}): VerifiedPriorReceipt {
  const abs = path.resolve(opts.filePath)
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(abs)
  } catch (err) {
    throw new Error(`prior receipt unreadable (${abs}): ${(err as Error).message}`)
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`prior receipt must be a regular file (no symlinks): ${abs}`)
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error(`prior receipt must not be group/world writable: ${abs}`)
  }
  if (isInsideDir(abs, opts.root) && !opts.hmacKey) {
    throw new Error(`unsigned in-repository prior receipt is forbidden: ${abs}`)
  }
  if (opts.requireRootOwner && st.uid !== 0) {
    throw new Error(`prior receipt must be owned by root (uid=0, got uid=${st.uid}): ${abs}`)
  }

  const raw = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>
  if (raw.schemaVersion !== ARCH_STEWARD_RECEIPT_SCHEMA_VERSION || raw.dryRun === true) {
    throw new Error(`prior receipt must be a production receipt: ${abs}`)
  }
  const priorHead = typeof raw.headSha === 'string' ? raw.headSha.trim().toLowerCase() : ''
  const priorBase = typeof raw.baseSha === 'string' ? raw.baseSha.trim().toLowerCase() : ''
  if (!SHA40_RE.test(priorHead) || !SHA40_RE.test(priorBase)) {
    throw new Error(`prior receipt has invalid headSha/baseSha: ${abs}`)
  }
  if (priorBase !== opts.expectedBaseSha.toLowerCase()) {
    throw new Error(
      `prior receipt baseSha=${priorBase} does not match expected baseSha=${opts.expectedBaseSha}`,
    )
  }
  if (priorHead === opts.currentHeadSha.toLowerCase()) {
    throw new Error(
      `prior receipt headSha=${priorHead} matches current headSha (fix must be in a new commit)`,
    )
  }
  if (raw.verdict !== 'veto') {
    throw new Error(
      `prior receipt must have verdict="veto" (got ${JSON.stringify(raw.verdict)}): ${abs}`,
    )
  }
  if (!Array.isArray(raw.blockers) || raw.blockers.length === 0) {
    throw new Error(`prior veto receipt must contain at least one blocker: ${abs}`)
  }

  const ver = verifyArchStewardReceipt(raw, {
    headSha: priorHead,
    baseSha: priorBase,
    hmacKey: opts.hmacKey,
    requireHmac: opts.requireHmac,
    rootFileIntegrity: st.uid === 0,
  })
  const nonVetoViolations = ver.violations.filter((v) => v.code !== 'STEWARD-HARD-VETO')
  if (nonVetoViolations.length > 0) {
    throw new Error(
      `prior receipt failed integrity verification (${abs}): ${nonVetoViolations.map((v) => `${v.code}: ${v.message}`).join('; ')}`,
    )
  }
  return { path: abs, receipt: raw as unknown as ArchStewardReceipt }
}

function isGitAncestor(root: string, ancestorSha: string, descendantSha: string): boolean {
  try {
    runGit(root, ['merge-base', '--is-ancestor', ancestorSha, descendantSha])
    return true
  } catch {
    return false
  }
}

function discoverAutoPriorVetoReceipt(opts: {
  root: string
  baseSha: string
  headSha: string
  receiptDir: string
  ledgerLastVetoPath?: string
  hmacKey?: string
  requireHmac: boolean
  requireRootOwner: boolean
}): VerifiedPriorReceipt | undefined {
  if (opts.ledgerLastVetoPath) {
    let stLast: ReturnType<typeof lstatSync> | null = null
    try {
      stLast = lstatSync(opts.ledgerLastVetoPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    if (stLast) {
      if (stLast.isSymbolicLink() || !stLast.isFile()) {
        throw new Error(
          `prior receipt must be a regular file (no symlinks): ${opts.ledgerLastVetoPath}`,
        )
      }
      const rawCheck = JSON.parse(readFileSync(opts.ledgerLastVetoPath, 'utf8')) as Record<
        string,
        unknown
      >
      const recHead =
        typeof rawCheck.headSha === 'string' ? rawCheck.headSha.trim().toLowerCase() : ''
      if (recHead !== opts.headSha.toLowerCase()) {
        return verifyTrustedPriorVetoReceipt({
          filePath: opts.ledgerLastVetoPath,
          root: opts.root,
          expectedBaseSha: opts.baseSha,
          currentHeadSha: opts.headSha,
          hmacKey: opts.hmacKey,
          requireHmac: opts.requireHmac,
          requireRootOwner: opts.requireRootOwner,
        })
      }
    }
  }

  if (!existsSync(opts.receiptDir)) return undefined
  let best: { verified: VerifiedPriorReceipt; ts: number } | undefined
  for (const name of readdirSync(opts.receiptDir)) {
    if (!/^[0-9a-f]{40}\.json$/i.test(name)) continue
    const shaFromName = name.slice(0, 40).toLowerCase()
    if (shaFromName === opts.headSha.toLowerCase()) continue
    const full = path.join(opts.receiptDir, name)
    let raw: Record<string, unknown>
    try {
      const st = lstatSync(full)
      if (st.isSymbolicLink() || !st.isFile()) continue
      raw = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    const priorBase = typeof raw.baseSha === 'string' ? raw.baseSha.trim().toLowerCase() : ''
    const priorHead = typeof raw.headSha === 'string' ? raw.headSha.trim().toLowerCase() : ''
    if (priorBase !== opts.baseSha.toLowerCase() || raw.verdict !== 'veto') continue
    if (!SHA40_RE.test(priorHead) || !isGitAncestor(opts.root, priorHead, opts.headSha)) continue

    const verified = verifyTrustedPriorVetoReceipt({
      filePath: full,
      root: opts.root,
      expectedBaseSha: opts.baseSha,
      currentHeadSha: opts.headSha,
      hmacKey: opts.hmacKey,
      requireHmac: opts.requireHmac,
      requireRootOwner: opts.requireRootOwner,
    })
    const ts = Date.parse(verified.receipt.usageEvidence.timestamp) || 0
    if (!best || ts > best.ts) best = { verified, ts }
  }
  return best?.verified
}

export function buildIncrementalPromptSection(opts: {
  root: string
  baseSha: string
  headSha: string
  roundIndex: number
  maxRounds: number
  prior: VerifiedPriorReceipt
  extraRoundReason?: string
}): string {
  const { receipt } = opts.prior
  const priorHead = receipt.headSha
  let incrFilesText = '- (上轮提交已不在本地对象库中，请对照 base..head 逐项核销下述上轮阻断清单)'
  let incrStat = 'unavailable'
  try {
    runGit(opts.root, ['cat-file', '-e', `${priorHead}^{commit}`])
    const names = runGit(opts.root, [
      'diff',
      '--name-status',
      `${priorHead}..${opts.headSha}`,
    ]).trim()
    const stat = runGit(opts.root, ['diff', '--shortstat', `${priorHead}..${opts.headSha}`]).trim()
    incrStat = stat || '0 files changed'
    incrFilesText = names
      ? names
          .split('\n')
          .slice(0, 60)
          .map((l) => `- ${l}`)
          .join('\n')
      : '- (本轮相对上轮无文件差异)'
  } catch {
    // priorHead amended/GC'd — fallback note above applies
  }

  const blockerLines = receipt.blockers.map((b, idx) => {
    const rem = b.remediation ? ` | 修复建议：${b.remediation}` : ''
    return `- B${idx + 1} [${b.severity}][${b.dimension}] \`${b.location}\`: ${b.reason}${rem}`
  })
  const extraNote = opts.extraRoundReason ? `\n- 额外复核授权原因：${opts.extraRoundReason}` : ''

  return [
    '',
    `## 1+1 增量复核与范围冻结约束（Round ${opts.roundIndex} / 上限 ${opts.maxRounds}）`,
    `- 已校验上轮否决回执：\`priorHeadSha=${priorHead}\`（\`verdict=veto\`，时间 \`${receipt.usageEvidence.timestamp}\`）`,
    `- 本轮增量提交范围：\`git diff ${priorHead}..${opts.headSha}\`（${incrStat}）${extraNote}`,
    '- 上轮待核销阻断清单：',
    ...blockerLines,
    '- 本轮增量改动文件：',
    incrFilesText,
    '',
    '增量复核裁决纪律（严格遵守）：',
    '1. 优先逐条核验上轮阻断清单 `B1..Bk` 是否已彻底关闭，并审阅上述增量改动文件及直接受影响的调用方是否引入新问题。',
    '2. **冻结范围**：对于 `baseSha..priorHeadSha` 中本轮未触碰的文件与未改动逻辑，禁止反复构造新的纯理论极端边角或过度防御类 `P1` 挑刺；非阻断建议请记入对应维度 `concern` notes，勿升级为 `veto`。',
    '3. **不可削弱硬豁免（NEVER FROZEN）**：任何 **P0 阻断项**、**安全漏洞/越权/凭据泄露**、**计费/账务/配额/迁移数据完整性缺陷**、或**真实主路径运行时故障/死锁/数据丢失**，无论位于增量文件还是既有 diff 中，一律不受范围冻结限制，发现必须直接 `veto`！',
  ].join('\n')
}

function reconcileStaleInProgress(ledger: StewardChainLedger, nowMs: number): void {
  for (const r of ledger.rounds) {
    if (r.status !== 'in_progress') continue
    const startedMs = Date.parse(r.startedAt) || 0
    const age = nowMs - startedMs
    if (age > STALE_IN_PROGRESS_MS || !isPidAlive(r.pid)) {
      r.status = 'aborted'
      r.finishedAt = new Date(nowMs).toISOString()
      r.abortReason = age > STALE_IN_PROGRESS_MS ? 'stale-timeout-reclaimed' : 'dead-pid-reclaimed'
    }
  }
}

export function prepareStewardRound(opts: PrepareStewardRoundOptions): PrepareStewardRoundResult {
  const nowMs = opts.nowMs ?? Date.now()
  const env = opts.env ?? process.env
  const maxRounds = opts.maxRounds
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > DEFAULT_MAX_STEWARD_ROUNDS) {
    throw new Error(
      `--max-rounds must be an integer between 1 and ${DEFAULT_MAX_STEWARD_ROUNDS} (got ${maxRounds}); use --allow-extra-round-reason to authorize rounds beyond 1+1`,
    )
  }

  const { chainKey, chainLabel } = resolveStewardChainIdentity({
    root: opts.root,
    baseSha: opts.baseSha,
    chainId: opts.chainId,
  })
  const ledgerDir = resolveRoundLedgerDir({
    outPath: opts.outPath,
    govRoot: opts.govRoot,
    explicitLedgerDir: opts.roundLedgerDir,
    env,
  })
  const ledgerPath = path.join(ledgerDir, `${chainKey}.json`)
  const lockPath = `${ledgerPath}.lock`
  const receiptDir = path.dirname(path.resolve(opts.outPath))

  const hmacState = resolveStewardHmacKeyState({
    hmacKeyEnv: opts.hmacKeyEnv ?? DEFAULT_STEWARD_HMAC_KEY_ENV,
    hmacKeyFile: opts.hmacKeyFile,
    requireRootOwner: opts.requireRootOwner,
    allowHostDefault: true,
    root: opts.root,
    explicitReceiptPath: opts.outPath,
    env,
  })
  const requireHmac = hmacState.requireHmac || env.OC_STEWARD_REQUIRE_HMAC === '1'

  const resolvePrior = (ledgerLastVetoPath?: string): VerifiedPriorReceipt | undefined => {
    const mode = opts.priorReceiptMode.trim()
    if (!mode || mode === 'none') return undefined
    if (mode === 'auto') {
      return discoverAutoPriorVetoReceipt({
        root: opts.root,
        baseSha: opts.baseSha,
        headSha: opts.headSha,
        receiptDir,
        ledgerLastVetoPath,
        hmacKey: hmacState.hmacKey,
        requireHmac,
        requireRootOwner: opts.requireRootOwner,
      })
    }
    return verifyTrustedPriorVetoReceipt({
      filePath: mode,
      root: opts.root,
      expectedBaseSha: opts.baseSha,
      currentHeadSha: opts.headSha,
      hmacKey: hmacState.hmacKey,
      requireHmac,
      requireRootOwner: opts.requireRootOwner,
    })
  }

  if (opts.readOnly) {
    const ledger = loadLedger(ledgerPath, chainKey, chainLabel, opts.baseSha)
    const completedRounds = ledger.rounds.filter(
      (r) => r.status === 'approve' || r.status === 'veto',
    ).length
    const roundIndex = completedRounds + 1
    const prior = resolvePrior(ledger.lastVetoReceiptPath)
    const incrementalPromptSection = prior
      ? buildIncrementalPromptSection({
          root: opts.root,
          baseSha: opts.baseSha,
          headSha: opts.headSha,
          roundIndex,
          maxRounds,
          prior,
          extraRoundReason: opts.allowExtraRoundReason?.trim() || undefined,
        })
      : ''
    return {
      chainKey,
      chainLabel,
      ledgerPath,
      roundIndex,
      completedRounds,
      maxRounds,
      extraRoundAuthorized: false,
      priorReceiptPath: prior?.path,
      priorHeadSha: prior?.receipt.headSha,
      incrementalPromptSection,
    }
  }

  return withChainLock(lockPath, nowMs, () => {
    const ledger = loadLedger(ledgerPath, chainKey, chainLabel, opts.baseSha)
    reconcileStaleInProgress(ledger, nowMs)

    const liveInFlight = ledger.rounds.find((r) => r.status === 'in_progress')
    if (liveInFlight) {
      throw new Error(
        `STEWARD-ROUND-CONCURRENT: another review is already in progress on chain ${chainLabel} (pid=${liveInFlight.pid}, head=${liveInFlight.headSha.slice(0, 12)}, reservation=${liveInFlight.reservationId})`,
      )
    }

    const completedRounds = ledger.rounds.filter(
      (r) => r.status === 'approve' || r.status === 'veto',
    ).length
    const roundIndex = completedRounds + 1
    const reason = opts.allowExtraRoundReason?.trim() || ''
    let extraRoundAuthorized = false
    if (roundIndex > maxRounds) {
      if (reason.length < MIN_EXTRA_ROUND_REASON_LEN) {
        const recent = ledger.rounds
          .filter((r) => r.status === 'approve' || r.status === 'veto')
          .map((r) => `R${r.roundIndex}:${r.headSha.slice(0, 12)}(${r.status})`)
          .join(', ')
        throw new Error(
          `STEWARD-ROUND-LIMIT-EXCEEDED: chain ${chainLabel} already completed ${completedRounds}/${maxRounds} rounds [${recent}]. 1+1 cap halts endless edge-case drift; split PR or escalate to main/human, or pass --allow-extra-round-reason "<reason >= ${MIN_EXTRA_ROUND_REASON_LEN} chars>".`,
        )
      }
      extraRoundAuthorized = true
    }

    const prior = resolvePrior(ledger.lastVetoReceiptPath)
    const incrementalPromptSection = prior
      ? buildIncrementalPromptSection({
          root: opts.root,
          baseSha: opts.baseSha,
          headSha: opts.headSha,
          roundIndex,
          maxRounds,
          prior,
          extraRoundReason: extraRoundAuthorized ? reason : undefined,
        })
      : ''

    const reservationId = `res-${opts.headSha.slice(0, 12)}-${nowMs}-${process.pid}`
    ledger.rounds.push({
      reservationId,
      roundIndex,
      headSha: opts.headSha.toLowerCase(),
      status: 'in_progress',
      pid: opts.pid ?? process.pid,
      startedAt: new Date(nowMs).toISOString(),
      ...(prior ? { priorHeadSha: prior.receipt.headSha } : {}),
      ...(extraRoundAuthorized ? { extraRoundReason: reason } : {}),
    })
    saveLedgerAtomic(ledgerPath, ledger)

    return {
      chainKey,
      chainLabel,
      ledgerPath,
      reservationId,
      roundIndex,
      completedRounds,
      maxRounds,
      extraRoundAuthorized,
      priorReceiptPath: prior?.path,
      priorHeadSha: prior?.receipt.headSha,
      incrementalPromptSection,
    }
  })
}

export function finalizeStewardRound(opts: {
  ledgerPath: string
  reservationId: string
  outcome: 'approve' | 'veto' | 'aborted'
  receiptPath?: string
  abortReason?: string
  nowMs?: number
}): void {
  const nowMs = opts.nowMs ?? Date.now()
  if (!opts.ledgerPath || !opts.reservationId) return
  withChainLock(`${opts.ledgerPath}.lock`, nowMs, () => {
    if (!existsSync(opts.ledgerPath)) return
    const parsed = JSON.parse(readFileSync(opts.ledgerPath, 'utf8')) as StewardChainLedger
    const entry = parsed.rounds.find((r) => r.reservationId === opts.reservationId)
    if (!entry || entry.status !== 'in_progress') return
    entry.status = opts.outcome
    entry.finishedAt = new Date(nowMs).toISOString()
    if (opts.receiptPath) entry.receiptPath = path.resolve(opts.receiptPath)
    if (opts.abortReason) entry.abortReason = opts.abortReason
    if (opts.outcome === 'veto' && opts.receiptPath) {
      parsed.lastVetoReceiptPath = path.resolve(opts.receiptPath)
    }
    saveLedgerAtomic(opts.ledgerPath, parsed)
  })
}

const BOOLEAN_FLAGS = new Set(['read-only', 'unsafe-test-skip-owner'])

function parseCliFlags(argv: readonly string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true
      continue
    }
    const next = argv[i + 1]
    if (next === undefined) {
      throw new Error(`flag --${key} requires a value`)
    }
    flags[key] = next
    i += 1
  }
  return flags
}

function main(argv: string[]): number {
  const cmd = argv[0]
  const flags = parseCliFlags(argv.slice(1))
  try {
    if (cmd === 'prepare') {
      const maxRoundsRaw =
        typeof flags['max-rounds'] === 'string'
          ? Number.parseInt(flags['max-rounds'], 10)
          : DEFAULT_MAX_STEWARD_ROUNDS
      const pidRaw = typeof flags.pid === 'string' ? Number.parseInt(flags.pid, 10) : process.ppid
      const res = prepareStewardRound({
        root: String(flags.root || ''),
        baseSha: String(flags['base-sha'] || ''),
        headSha: String(flags['head-sha'] || ''),
        outPath: String(flags['out-path'] || ''),
        govRoot: String(flags['gov-root'] || '/opt/openclaude/harness-gate'),
        priorReceiptMode:
          typeof flags['prior-receipt'] === 'string' ? flags['prior-receipt'] : 'auto',
        maxRounds: maxRoundsRaw,
        allowExtraRoundReason:
          typeof flags['allow-extra-round-reason'] === 'string'
            ? flags['allow-extra-round-reason']
            : undefined,
        chainId: typeof flags['chain-id'] === 'string' ? flags['chain-id'] : undefined,
        roundLedgerDir:
          typeof flags['round-ledger-dir'] === 'string' ? flags['round-ledger-dir'] : undefined,
        hmacKeyFile:
          typeof flags['hmac-key-file'] === 'string' ? flags['hmac-key-file'] : undefined,
        requireRootOwner: flags['unsafe-test-skip-owner'] !== true,
        readOnly: flags['read-only'] === true,
        pid: pidRaw,
      })
      process.stdout.write(`${JSON.stringify(res)}\n`)
      return 0
    }
    if (cmd === 'commit' || cmd === 'abort') {
      const outcome = cmd === 'abort' ? 'aborted' : flags.verdict === 'approve' ? 'approve' : 'veto'
      finalizeStewardRound({
        ledgerPath: String(flags['ledger-path'] || ''),
        reservationId: String(flags['reservation-id'] || ''),
        outcome,
        receiptPath: typeof flags['receipt-path'] === 'string' ? flags['receipt-path'] : undefined,
        abortReason: typeof flags.reason === 'string' ? flags.reason : undefined,
      })
      return 0
    }
    console.error(`[arch-steward-incremental] unknown subcommand: ${cmd ?? '(none)'}`)
    return 2
  } catch (err) {
    const msg = (err as Error).message
    console.error(`[arch-steward-incremental] ${msg}`)
    return msg.startsWith('STEWARD-ROUND-LIMIT-EXCEEDED:') ? 1 : 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)))
}
