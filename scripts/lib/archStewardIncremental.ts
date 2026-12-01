/**
 * Native Architecture Steward 1+1 Hard Cap, Review-Chain Persistence & Same-Session Resume (OCV5-949).
 * Protected as Class A0 (`monotonic-baseline-checkers`) & CODEOWNERS alongside `archStewardReceipt.ts`.
 */
import { createHash, createHmac } from 'node:crypto'
import * as fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { runGit } from './archStewardGitDiff.js'
import {
  PLACEHOLDER_ID_RE,
  findStewardReceiptForCommit,
  resolveStewardHmacKeyState,
  safeEqualStrings,
  verifyArchStewardReceipt,
} from './archStewardReceipt.js'
import {
  ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
  type ArchStewardReceipt,
  DEFAULT_HOST_STEWARD_RECEIPT_DIR,
  DEFAULT_STEWARD_HMAC_KEY_ENV,
  type ExistingVetoInfo,
  type PrepareStewardIncrementalOptions,
  type PrepareStewardIncrementalResult,
  type ReviewChainEntry,
  SHA40_RE,
  type VerifiedPriorReceipt,
} from './archStewardTypes.js'
import { isAncestorOf } from './lineage.js'
import { normalizeModelSlug } from './modelFamilyClassifier.js'

export type {
  ExistingVetoInfo,
  PrepareStewardIncrementalOptions,
  PrepareStewardIncrementalResult,
  ReviewChainEntry,
  VerifiedPriorReceipt,
}
export const DEFAULT_MAX_STEWARD_ROUNDS = 2
const CHAIN_INDEX_SCHEMA_VERSION = 1
const MAINLINE_BRANCHES = new Set(['main', 'master', 'feat/v5-selfhost', 'feat/v5-aurora-rewrite'])
const SHA_JSON_RE = /^([0-9a-f]{40})\.json$/i
const GH_PULL_REF_RE = /^refs\/pull\/(\d+)\/(?:merge|head)$/
const CHAIN_REQUIRED_ERR =
  'STEWARD-REVIEW-CHAIN-REQUIRED: unable to determine a stable reviewChainId (detached HEAD or mainline branch); pass --review-chain <id> or run on a named PR branch'
type ReviewChainIndexDoc = {
  schemaVersion: number
  chainId: string
  entries: ReviewChainEntry[]
  indexDigest: string
}
type VerifyCtx = { root: string; hmacKey?: string; requireHmac: boolean; requireRootOwner: boolean }
type ScanCtx = VerifyCtx & { baseSha: string; headSha: string; receiptDir: string }

function tryGitTrim(root: string, args: string[]): string {
  try {
    return runGit(root, args).trim()
  } catch {
    return ''
  }
}

export function priorCoversBase(
  root: string,
  priorBaseSha: string,
  currentBaseSha: string,
): boolean {
  const p = priorBaseSha.trim().toLowerCase()
  const c = currentBaseSha.trim().toLowerCase()
  return SHA40_RE.test(p) && SHA40_RE.test(c) && (p === c || isAncestorOf(root, p, c))
}

export function resolveReviewChainId(opts: {
  root: string
  headSha: string
  headRef?: string
  explicitChainId?: string
  env?: NodeJS.ProcessEnv
}): string | undefined {
  const env = opts.env ?? process.env
  const explicit = opts.explicitChainId?.trim() || env.OC_STEWARD_REVIEW_CHAIN?.trim()
  if (explicit) return explicit
  const repo = env.GITHUB_REPOSITORY?.trim() || ''
  const prMatch = GH_PULL_REF_RE.exec(env.GITHUB_REF?.trim() || '')
  if (prMatch) return repo ? `pr:${repo}#${prMatch[1]}` : `pr:#${prMatch[1]}`
  const prNum = env.OC_STEWARD_PR_NUMBER?.trim() || ''
  if (/^\d+$/.test(prNum)) return repo ? `pr:${repo}#${prNum}` : `pr:#${prNum}`
  const ghHeadRef = env.GITHUB_HEAD_REF?.trim() || ''
  if (ghHeadRef && !MAINLINE_BRANCHES.has(ghHeadRef)) return `branch:${ghHeadRef}`
  const headLower = opts.headSha.trim().toLowerCase()
  const ref = opts.headRef?.trim()
  if (ref && ref !== 'HEAD' && !SHA40_RE.test(ref)) {
    const clean = ref.replace(/^refs\/heads\//, '')
    if (clean && !MAINLINE_BRANCHES.has(clean)) {
      const refSha = tryGitTrim(opts.root, [
        'rev-parse',
        '--verify',
        `refs/heads/${clean}^{commit}`,
      ])
      if (refSha.toLowerCase() === headLower) return `branch:${clean}`
    }
  }
  const currentHead = tryGitTrim(opts.root, [
    'rev-parse',
    '--verify',
    'HEAD^{commit}',
  ]).toLowerCase()
  if (currentHead === headLower) {
    const branch = tryGitTrim(opts.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    if (branch && !MAINLINE_BRANCHES.has(branch)) return `branch:${branch}`
  }
  return undefined
}

function chainHash(chainId: string): string {
  return createHash('sha256').update(chainId).digest('hex').slice(0, 32)
}

export function computeLockPaths(receiptDir: string, headSha: string, reviewChainId?: string) {
  const locksDir = path.join(path.resolve(receiptDir), '.locks')
  const shaLockFile = path.join(locksDir, `sha-${headSha.trim().toLowerCase()}.lock`)
  const chainLockFile = reviewChainId
    ? path.join(locksDir, `chain-${chainHash(reviewChainId)}.lock`)
    : undefined
  return { locksDir, shaLockFile, chainLockFile }
}

function chainIndexPath(receiptDir: string, chainId: string): string {
  return path.join(path.resolve(receiptDir), '.chains', `${chainHash(chainId)}.json`)
}

function computeChainIndexDigest(
  payload: Omit<ReviewChainIndexDoc, 'indexDigest'>,
  hmacKey?: string,
): string {
  const body = `oc.v5.arch-steward-chain/1\n${JSON.stringify(payload)}`
  return hmacKey
    ? `hmac-sha256:${createHmac('sha256', hmacKey).update(body).digest('hex')}`
    : `sha256:${createHash('sha256').update(body).digest('hex')}`
}

function isReceiptShape(
  raw: Record<string, unknown>,
): raw is Record<string, unknown> & ArchStewardReceipt {
  return (
    raw.schemaVersion === ARCH_STEWARD_RECEIPT_SCHEMA_VERSION &&
    typeof raw.headSha === 'string' &&
    typeof raw.baseSha === 'string' &&
    (raw.verdict === 'approve' || raw.verdict === 'veto') &&
    Array.isArray(raw.blockers) &&
    typeof raw.usageEvidence === 'object' &&
    raw.usageEvidence !== null
  )
}

function resolveVerifyCtx(opts: {
  root: string
  receiptDir: string
  hmacKeyFile?: string
  requireRootOwner: boolean
  env?: NodeJS.ProcessEnv
}): VerifyCtx {
  const env = opts.env ?? process.env
  const hmacState = resolveStewardHmacKeyState({
    hmacKeyEnv: DEFAULT_STEWARD_HMAC_KEY_ENV,
    hmacKeyFile: opts.hmacKeyFile,
    requireRootOwner: opts.requireRootOwner,
    allowHostDefault: true,
    root: opts.root,
    receiptDirs: [path.resolve(opts.receiptDir)],
    env,
  })
  return {
    root: opts.root,
    hmacKey: hmacState.hmacKey,
    requireHmac: hmacState.requireHmac || env.OC_STEWARD_REQUIRE_HMAC === '1',
    requireRootOwner: opts.requireRootOwner,
  }
}

function readVerifiedReceiptFile(filePath: string, ctx: VerifyCtx): VerifiedPriorReceipt {
  const abs = path.resolve(filePath)
  const lookup = findStewardReceiptForCommit({
    root: ctx.root,
    headSha: '0'.repeat(40),
    explicitReceiptPath: abs,
    requireRootOwner: ctx.requireRootOwner,
    hmacKey: ctx.hmacKey,
    allowUntrustedRepoReceipt: false,
  })
  if (!lookup.found || lookup.error || !lookup.raw || typeof lookup.raw !== 'object') {
    throw new Error(`receipt rejected (${abs}): ${lookup.error ?? 'not found'}`)
  }
  const raw = lookup.raw as Record<string, unknown>
  if (!isReceiptShape(raw) || raw.dryRun === true) {
    throw new Error(`receipt must be a production receipt: ${abs}`)
  }
  const head = raw.headSha.trim().toLowerCase()
  const base = raw.baseSha.trim().toLowerCase()
  if (!SHA40_RE.test(head) || !SHA40_RE.test(base)) {
    throw new Error(`receipt has invalid headSha/baseSha: ${abs}`)
  }
  const ver = verifyArchStewardReceipt(raw, {
    headSha: head,
    baseSha: base,
    hmacKey: ctx.hmacKey,
    requireHmac: ctx.requireHmac,
    rootFileIntegrity: Boolean(lookup.rootOwnerVerified),
  })
  const nonVeto =
    raw.verdict === 'veto'
      ? ver.violations.filter((v) => v.code !== 'STEWARD-HARD-VETO')
      : ver.violations
  if (nonVeto.length > 0 || (raw.verdict === 'approve' && !ver.ok)) {
    throw new Error(
      `receipt failed integrity verification (${abs}): ${nonVeto.map((v) => `${v.code}: ${v.message}`).join('; ')}`,
    )
  }
  return { path: abs, receipt: raw }
}

function failChain(msg: string): never {
  throw new Error(`STEWARD-UNVERIFIABLE-PRIOR-RECEIPT: ${msg}`)
}

function readTrustedChainIndexFile(
  filePath: string,
  chainId: string,
  ctx: VerifyCtx,
): ReviewChainIndexDoc | null {
  let st: fs.Stats
  try {
    st = fs.lstatSync(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    failChain(`cannot stat chain index ${filePath}: ${(err as Error).message}`)
  }
  if (
    st.isSymbolicLink() ||
    !st.isFile() ||
    (st.mode & 0o022) !== 0 ||
    (ctx.requireRootOwner && st.uid !== 0)
  ) {
    failChain(`untrusted chain index file ${filePath}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (err) {
    failChain(`invalid chain index JSON ${filePath}: ${(err as Error).message}`)
  }
  const doc = parsed as Partial<ReviewChainIndexDoc>
  if (
    !doc ||
    doc.schemaVersion !== CHAIN_INDEX_SCHEMA_VERSION ||
    doc.chainId !== chainId ||
    !Array.isArray(doc.entries) ||
    typeof doc.indexDigest !== 'string'
  ) {
    failChain(`malformed chain index ${filePath}`)
  }
  if (ctx.requireHmac && !ctx.hmacKey) failChain('HMAC key required to verify chain index')
  const expected = computeChainIndexDigest(
    { schemaVersion: doc.schemaVersion, chainId: doc.chainId, entries: doc.entries },
    ctx.hmacKey,
  )
  if (!safeEqualStrings(doc.indexDigest, expected))
    failChain(`chain index digest mismatch (${filePath})`)
  return doc as ReviewChainIndexDoc
}

export function recordReviewChainEntry(opts: {
  root: string
  receiptDir: string
  chainId: string
  receiptPath: string
  hmacKeyFile?: string
  requireRootOwner: boolean
  env?: NodeJS.ProcessEnv
}): void {
  const ctx = resolveVerifyCtx(opts)
  const verified = readVerifiedReceiptFile(opts.receiptPath, ctx)
  const filePath = chainIndexPath(opts.receiptDir, opts.chainId)
  const existing = readTrustedChainIndexFile(filePath, opts.chainId, ctx)
  const entries: ReviewChainEntry[] = existing ? [...existing.entries] : []
  const headLower = verified.receipt.headSha.toLowerCase()
  const nextEntry: ReviewChainEntry = {
    headSha: headLower,
    verdict: verified.receipt.verdict,
    baseSha: verified.receipt.baseSha.toLowerCase(),
    recordedAt: verified.receipt.usageEvidence.timestamp,
  }
  if (!entries.some((e) => e.headSha === headLower && e.verdict === nextEntry.verdict))
    entries.push(nextEntry)
  const unsigned = { schemaVersion: CHAIN_INDEX_SCHEMA_VERSION, chainId: opts.chainId, entries }
  const doc: ReviewChainIndexDoc = {
    ...unsigned,
    indexDigest: computeChainIndexDigest(unsigned, ctx.hmacKey),
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpFile = `${filePath}.tmp.${process.pid}`
  fs.writeFileSync(tmpFile, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  fs.chmodSync(tmpFile, 0o644)
  fs.renameSync(tmpFile, filePath)
}

export function findExistingSameShaVeto(
  ctx: VerifyCtx & { headSha: string; receiptDir: string; outPath?: string },
): ExistingVetoInfo | undefined {
  const headLower = ctx.headSha.toLowerCase()
  const candidates = new Set<string>([path.join(path.resolve(ctx.receiptDir), `${headLower}.json`)])
  if (ctx.outPath?.trim()) candidates.add(path.resolve(ctx.outPath))
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue
    let verified: VerifiedPriorReceipt
    try {
      verified = readVerifiedReceiptFile(filePath, ctx)
    } catch (err) {
      throw new Error(
        `STEWARD-HARD-VETO: existing receipt at ${filePath} failed integrity check (${(err as Error).message})`,
      )
    }
    if (
      verified.receipt.headSha.toLowerCase() === headLower &&
      verified.receipt.verdict === 'veto'
    ) {
      return {
        receiptPath: verified.path,
        receiptDigest: verified.receipt.receiptDigest,
        authorFamily: verified.receipt.authorFamily,
        stewardFamily: verified.receipt.stewardFamily,
        ...(verified.receipt.reviewChainId
          ? { reviewChainId: verified.receipt.reviewChainId }
          : {}),
      }
    }
  }
  return undefined
}

export function verifyPriorVetoReceipt(
  opts: VerifyCtx & {
    filePath: string
    expectedBaseSha: string
    currentHeadSha: string
    reviewChainId?: string
  },
): VerifiedPriorReceipt {
  const verified = readVerifiedReceiptFile(opts.filePath, opts)
  const { receipt } = verified
  const priorHead = receipt.headSha.toLowerCase()
  const currentHead = opts.currentHeadSha.toLowerCase()
  if (priorHead === currentHead) {
    throw new Error('prior receipt headSha matches current headSha (fix must be in a new commit)')
  }
  if (receipt.verdict !== 'veto' || receipt.blockers.length === 0) {
    throw new Error(
      `prior receipt must have verdict="veto" and non-empty blockers: ${verified.path}`,
    )
  }
  if (!priorCoversBase(opts.root, receipt.baseSha, opts.expectedBaseSha)) {
    throw new Error(
      `STEWARD-PRIOR-BASE-COVERAGE-MISMATCH: prior base ${receipt.baseSha.slice(0, 12)} does not cover ${opts.expectedBaseSha.slice(0, 12)}`,
    )
  }
  const sameChain = Boolean(opts.reviewChainId && receipt.reviewChainId === opts.reviewChainId)
  const validLineage =
    isAncestorOf(opts.root, priorHead, currentHead) &&
    !isAncestorOf(opts.root, priorHead, opts.expectedBaseSha)
  if (!validLineage && !sameChain) {
    throw new Error(
      `STEWARD-PRIOR-LINEAGE-MISMATCH: prior receipt ${priorHead.slice(0, 12)} is not an unmerged ancestor of ${currentHead.slice(0, 12)} and does not match active reviewChainId`,
    )
  }
  return verified
}

function parseRevListParents(
  root: string,
  baseLower: string,
  headLower: string,
): Map<string, string[]> {
  let revOutput: string
  try {
    revOutput = runGit(root, ['rev-list', '--parents', `${baseLower}..${headLower}`]).trim()
  } catch (err) {
    throw new Error(
      `STEWARD-HISTORY-INCOMPLETE: failed to inspect complete ancestry ${baseLower.slice(0, 12)}..${headLower.slice(0, 12)}: ${(err as Error).message.split('\n')[0]}`,
    )
  }
  const parentMap = new Map<string, string[]>()
  if (!revOutput) return parentMap
  for (const line of revOutput.split('\n')) {
    const parts = line.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (parts.length > 0 && SHA40_RE.test(parts[0]!)) parentMap.set(parts[0]!, parts.slice(1))
  }
  return parentMap
}

function findOpenAncestorVetos(ctx: ScanCtx): VerifiedPriorReceipt[] {
  const baseLower = ctx.baseSha.toLowerCase()
  const headLower = ctx.headSha.toLowerCase()
  const parentMap = parseRevListParents(ctx.root, baseLower, headLower)
  if (parentMap.size === 0 || !fs.existsSync(ctx.receiptDir)) return []

  const queue: string[] = [...(parentMap.get(headLower) ?? [])]
  const visited = new Set<string>([headLower, baseLower])
  const openVetos: VerifiedPriorReceipt[] = []
  while (queue.length > 0) {
    const sha = queue.shift()!
    if (visited.has(sha) || !parentMap.has(sha)) continue
    visited.add(sha)
    const filePath = path.join(ctx.receiptDir, `${sha}.json`)
    if (!fs.existsSync(filePath)) {
      queue.push(...(parentMap.get(sha) ?? []))
      continue
    }
    let verified: VerifiedPriorReceipt
    try {
      verified = readVerifiedReceiptFile(filePath, ctx)
    } catch (err) {
      throw new Error(
        `STEWARD-UNVERIFIABLE-PRIOR-RECEIPT: ancestor ${sha.slice(0, 12)} receipt failed verification (${(err as Error).message})`,
      )
    }
    if (verified.receipt.headSha.toLowerCase() !== sha) {
      throw new Error(
        `STEWARD-UNVERIFIABLE-PRIOR-RECEIPT: receipt filename ${sha.slice(0, 12)}.json mismatches embedded headSha`,
      )
    }
    if (priorCoversBase(ctx.root, verified.receipt.baseSha, baseLower)) {
      if (verified.receipt.verdict === 'approve') continue
      openVetos.push(verified)
    }
    queue.push(...(parentMap.get(sha) ?? []))
  }
  return openVetos
}

function collectChainReceiptsInOrder(ctx: ScanCtx, chainId: string): VerifiedPriorReceipt[] {
  const indexDoc = readTrustedChainIndexFile(chainIndexPath(ctx.receiptDir, chainId), chainId, ctx)
  const indexed: VerifiedPriorReceipt[] = []
  const seenShas = new Set<string>()
  if (indexDoc) {
    for (const entry of indexDoc.entries) {
      const sha = entry.headSha.toLowerCase()
      const filePath = path.join(ctx.receiptDir, `${sha}.json`)
      if (!fs.existsSync(filePath)) {
        failChain(`chain ${chainId} references missing receipt ${filePath}`)
      }
      indexed.push(readVerifiedReceiptFile(filePath, ctx))
      seenShas.add(sha)
    }
  }
  if (!fs.existsSync(ctx.receiptDir)) return indexed
  const extras: VerifiedPriorReceipt[] = []
  for (const name of fs.readdirSync(ctx.receiptDir)) {
    const m = SHA_JSON_RE.exec(name)
    if (!m || seenShas.has(m[1]!.toLowerCase())) continue
    const filePath = path.join(ctx.receiptDir, name)
    let rawText: string
    try {
      rawText = fs.readFileSync(filePath, 'utf8')
    } catch {
      continue
    }
    if (!rawText.includes(chainId)) continue
    const verified = readVerifiedReceiptFile(filePath, ctx)
    if (verified.receipt.reviewChainId === chainId) extras.push(verified)
  }
  extras.sort((a, b) => {
    if (isAncestorOf(ctx.root, a.receipt.headSha, b.receipt.headSha)) return -1
    if (isAncestorOf(ctx.root, b.receipt.headSha, a.receipt.headSha)) return 1
    return a.receipt.usageEvidence.timestamp.localeCompare(b.receipt.usageEvidence.timestamp)
  })
  return [...indexed, ...extras]
}

function findOpenChainVetos(ctx: ScanCtx, chainId?: string): VerifiedPriorReceipt[] {
  if (!chainId) return []
  const headLower = ctx.headSha.toLowerCase()
  const ordered = collectChainReceiptsInOrder(ctx, chainId)
  let open: VerifiedPriorReceipt[] = []
  for (const item of ordered) {
    if (item.receipt.headSha.toLowerCase() === headLower) continue
    if (
      item.receipt.verdict === 'approve' &&
      priorCoversBase(ctx.root, item.receipt.baseSha, ctx.baseSha)
    ) {
      open = []
    } else if (item.receipt.verdict === 'veto') {
      open.push(item)
    }
  }
  return open.reverse()
}

function mergeUniqueVetos(groups: VerifiedPriorReceipt[][]): VerifiedPriorReceipt[] {
  const merged: VerifiedPriorReceipt[] = []
  const seen = new Set<string>()
  for (const list of groups) {
    for (const item of list) {
      const key = item.receipt.receiptDigest || `sha:${item.receipt.headSha.toLowerCase()}`
      if (!seen.has(key)) {
        seen.add(key)
        merged.push(item)
      }
    }
  }
  return merged
}

function verifyResumablePriorSession(opts: {
  prior: VerifiedPriorReceipt
  stewardModel?: string
  stewardFamily?: string
  channel?: string
  readOnly: boolean
}): string | undefined {
  const { receipt } = opts.prior
  const rawSid = receipt.usageEvidence.resumableSessionId?.trim() || ''
  const validSid = rawSid.length > 0 && !PLACEHOLDER_ID_RE.test(rawSid)
  if (opts.readOnly) return validSid ? rawSid : undefined
  const failId = (field: string, cur: string, prev: string): never => {
    throw new Error(
      `STEWARD-SESSION-IDENTITY-MISMATCH: Round 2 ${field} ${cur} !== Round 1 ${prev}`,
    )
  }
  if (
    opts.stewardModel &&
    normalizeModelSlug(receipt.stewardModel) !== normalizeModelSlug(opts.stewardModel)
  ) {
    failId('stewardModel', opts.stewardModel, receipt.stewardModel)
  }
  if (opts.stewardFamily && receipt.stewardFamily !== opts.stewardFamily) {
    failId('stewardFamily', opts.stewardFamily, receipt.stewardFamily)
  }
  if (
    opts.channel &&
    receipt.usageEvidence.provider &&
    receipt.usageEvidence.provider !== opts.channel
  ) {
    failId('channel', opts.channel, receipt.usageEvidence.provider)
  }
  if (!validSid) {
    throw new Error(
      `STEWARD-SESSION-UNRESUMABLE: prior receipt (${receipt.headSha.slice(0, 12)}) has no valid resumableSessionId; escalate for human adjudication`,
    )
  }
  return rawSid
}

export function buildIncrementalPromptSection(opts: {
  root: string
  baseSha: string
  headSha: string
  roundIndex: number
  maxRounds: number
  prior: VerifiedPriorReceipt
}): string {
  const { receipt } = opts.prior
  const priorHead = receipt.headSha
  const isLinear = isAncestorOf(opts.root, priorHead, opts.headSha)
  const diffRange = isLinear ? `${priorHead}..${opts.headSha}` : `${opts.baseSha}..${opts.headSha}`
  const names = tryGitTrim(opts.root, ['diff', '--name-status', diffRange])
  const incrStat = tryGitTrim(opts.root, ['diff', '--shortstat', diffRange]) || '0 files changed'
  const incrFilesText = names
    ? names
        .split('\n')
        .slice(0, 60)
        .map((l) => `- ${l}`)
        .join('\n')
    : '- (本轮相对上轮无文件差异)'
  const blockerLines = receipt.blockers.map((b, idx) => {
    const rem = b.remediation ? ` | 修复建议：${b.remediation}` : ''
    return `- B${idx + 1} [${b.severity}][${b.dimension}] \`${b.location}\`: ${b.reason}${rem}`
  })
  const rangeLabel = isLinear
    ? `- 本轮增量提交范围：\`git diff ${priorHead}..${opts.headSha}\`（${incrStat}）`
    : `- 分支已 rebase（原 \`${receipt.baseSha.slice(0, 12)}..${priorHead.slice(0, 12)}\` → 现 \`${opts.baseSha.slice(0, 12)}..${opts.headSha.slice(0, 12)}\`，${incrStat}）`
  return [
    '',
    `## 1+1 同会话增量复核与范围冻结约束（Round ${opts.roundIndex} / 上限 ${opts.maxRounds}）`,
    `- 已校验上轮否决回执：\`priorHeadSha=${priorHead}\`（\`verdict=veto\`，时间 \`${receipt.usageEvidence.timestamp}\`）`,
    rangeLabel,
    '- 上轮待核销阻断清单：',
    ...blockerLines,
    '- 本轮改动文件：',
    incrFilesText,
    '',
    '增量复核裁决纪律（严格遵守）：',
    '1. 优先逐条核验上轮阻断清单 `B1..Bk` 是否已彻底关闭，并审阅上述改动文件及直接受影响的调用方是否引入新问题。',
    '2. **冻结范围**：对于首轮已审且本轮未触碰的文件与未改动逻辑，禁止反复构造新的纯理论极端边角或过度防御类 `P1` 挑刺；非阻断建议请记入对应维度 `concern` notes，勿升级为 `veto`。',
    '3. **不可削弱硬豁免（NEVER FROZEN）**：任何 **P0 阻断项**、**安全漏洞/越权/凭据泄露**、**计费/账务/配额/迁移数据完整性缺陷**、或**真实主路径运行时故障/死锁/数据丢失**，无论位于增量文件还是既有 diff 中，一律不受范围冻结限制，发现必须直接 `veto`！',
  ].join('\n')
}

export function prepareStewardIncrementalContext(
  opts: PrepareStewardIncrementalOptions,
): PrepareStewardIncrementalResult {
  if (
    !Number.isInteger(opts.maxRounds) ||
    opts.maxRounds < 1 ||
    opts.maxRounds > DEFAULT_MAX_STEWARD_ROUNDS
  ) {
    throw new Error(`--max-rounds must be 1..${DEFAULT_MAX_STEWARD_ROUNDS} (got ${opts.maxRounds})`)
  }
  const receiptDir = path.resolve(opts.receiptDir)
  const reviewChainId = resolveReviewChainId({
    root: opts.root,
    headSha: opts.headSha,
    headRef: opts.headRef,
    explicitChainId: opts.reviewChainId,
    env: opts.env,
  })
  const vCtx = resolveVerifyCtx({ ...opts, receiptDir })
  const existingVeto = opts.readOnly
    ? undefined
    : findExistingSameShaVeto({ ...vCtx, headSha: opts.headSha, receiptDir, outPath: opts.outPath })
  if (existingVeto) {
    return {
      roundIndex: 1,
      completedVetos: 1,
      maxRounds: opts.maxRounds,
      reviewChainId: reviewChainId ?? existingVeto.reviewChainId,
      alreadyVetoed: true,
      existingVeto,
      incrementalPromptSection: '',
    }
  }
  if (!opts.readOnly && !reviewChainId) throw new Error(CHAIN_REQUIRED_ERR)
  const mode = opts.priorReceiptMode.trim()
  const explicitPrior =
    mode && mode !== 'auto' && mode !== 'none'
      ? verifyPriorVetoReceipt({
          ...vCtx,
          filePath: mode,
          expectedBaseSha: opts.baseSha,
          currentHeadSha: opts.headSha,
          reviewChainId,
        })
      : undefined
  const scanCtx: ScanCtx = { ...vCtx, baseSha: opts.baseSha, headSha: opts.headSha, receiptDir }
  const mergedVetos = mergeUniqueVetos([
    findOpenChainVetos(scanCtx, reviewChainId),
    findOpenAncestorVetos(scanCtx),
    explicitPrior ? [explicitPrior] : [],
  ])
  const completedVetos = mergedVetos.length
  const roundIndex = completedVetos + 1
  if (!opts.readOnly && roundIndex > opts.maxRounds) {
    throw new Error(
      `STEWARD-ROUND-LIMIT-EXCEEDED: chain ${reviewChainId ?? `${opts.baseSha.slice(0, 12)}..${opts.headSha.slice(0, 12)}`} already has ${completedVetos}/${opts.maxRounds} veto rounds. Hard 1+1 cap halts endless drift; split PR or escalate for human adjudication.`,
    )
  }
  if (mode === 'none' && mergedVetos.length > 0) {
    throw new Error(
      `STEWARD-PRIOR-REQUIRED: review chain already has an open prior veto receipt (${mergedVetos[0]!.receipt.headSha.slice(0, 12)}); --prior-receipt none is forbidden on follow-up rounds`,
    )
  }
  const detectedPrior = mergedVetos.find(
    (v) =>
      v.receipt.blockers.length > 0 && priorCoversBase(opts.root, v.receipt.baseSha, opts.baseSha),
  )
  const prior = explicitPrior ?? (mode === 'none' ? undefined : detectedPrior)
  if (!opts.readOnly && roundIndex > 1 && !prior) {
    throw new Error(
      `STEWARD-PRIOR-UNRESUMABLE: round ${roundIndex} has ${completedVetos} open veto(s) (${mergedVetos[0]?.receipt.headSha.slice(0, 12) ?? 'unknown'}) without an actionable prior receipt (non-empty blockers covering base); retain veto and escalate for human adjudication`,
    )
  }
  const resumeSessionId = prior ? verifyResumablePriorSession({ ...opts, prior }) : undefined
  const incrementalPromptSection = prior
    ? buildIncrementalPromptSection({ ...opts, roundIndex, prior })
    : ''
  return {
    roundIndex,
    completedVetos,
    maxRounds: opts.maxRounds,
    reviewChainId,
    alreadyVetoed: false,
    priorReceiptPath: prior?.path,
    priorHeadSha: prior?.receipt.headSha,
    resumeSessionId,
    incrementalPromptSection,
  }
}

const BOOL_FLAGS = new Set(['read-only', 'unsafe-test-skip-owner', 'require-chain'])

function parseFlags(argv: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) continue
    const k = a.slice(2)
    if (BOOL_FLAGS.has(k)) {
      flags[k] = true
    } else {
      const next = argv[++i]
      if (next === undefined) throw new Error(`flag --${k} requires a value`)
      flags[k] = next
    }
  }
  return flags
}

function runCli(argv: string[]): number {
  const sub = argv[0] ?? ''
  const flags = parseFlags(argv.slice(1))
  const str = (k: string, fb = '') => (typeof flags[k] === 'string' ? (flags[k] as string) : fb)
  const opt = (k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined)
  const requireRootOwner = flags['unsafe-test-skip-owner'] !== true
  const receiptDir =
    opt('receipt-dir') ||
    process.env.OC_STEWARD_RECEIPT_DIR?.trim() ||
    DEFAULT_HOST_STEWARD_RECEIPT_DIR

  const baseOpts = {
    root: str('root'),
    receiptDir,
    hmacKeyFile: opt('hmac-key-file'),
    requireRootOwner,
  }

  if (sub === 'lock-keys') {
    const reviewChainId = resolveReviewChainId({
      root: baseOpts.root,
      headSha: str('head-sha'),
      headRef: opt('head-ref'),
      explicitChainId: opt('review-chain'),
    })
    if (flags['require-chain'] === true && !reviewChainId) throw new Error(CHAIN_REQUIRED_ERR)
    const locks = computeLockPaths(receiptDir, str('head-sha'), reviewChainId)
    process.stdout.write(`${JSON.stringify({ reviewChainId: reviewChainId ?? '', ...locks })}\n`)
    return 0
  }
  if (sub === 'record-chain') {
    const chainId = str('review-chain')
    if (chainId) recordReviewChainEntry({ ...baseOpts, chainId, receiptPath: str('receipt-path') })
    return 0
  }
  if (sub === 'assert-can-install') {
    const vCtx = resolveVerifyCtx(baseOpts)
    const existing = findExistingSameShaVeto({ ...vCtx, headSha: str('head-sha'), receiptDir })
    if (existing && str('new-verdict') !== 'veto') {
      throw new Error(
        `STEWARD-HARD-VETO: refusing to overwrite verified local veto (${existing.receiptPath}) with ${str('new-verdict')}`,
      )
    }
    return 0
  }
  if (sub === 'prepare') {
    const maxRaw = opt('max-rounds')
    const res = prepareStewardIncrementalContext({
      ...baseOpts,
      baseSha: str('base-sha'),
      headSha: str('head-sha'),
      headRef: opt('head-ref'),
      outPath: opt('out-path'),
      reviewChainId: opt('review-chain'),
      priorReceiptMode: str('prior-receipt', 'auto'),
      maxRounds: maxRaw ? Number.parseInt(maxRaw, 10) : DEFAULT_MAX_STEWARD_ROUNDS,
      stewardModel: opt('steward-model'),
      stewardFamily: opt('steward-family'),
      channel: opt('channel'),
      readOnly: flags['read-only'] === true,
    })
    process.stdout.write(`${JSON.stringify(res)}\n`)
    return 0
  }
  console.error(`[arch-steward-incremental] unknown subcommand: ${sub || '(none)'}`)
  return 2
}

const POLICY_ERR_RE =
  /^STEWARD-(?:ROUND-LIMIT-EXCEEDED|HARD-VETO|HISTORY-INCOMPLETE|UNVERIFIABLE-PRIOR-RECEIPT|SESSION-IDENTITY-MISMATCH|SESSION-UNRESUMABLE|REVIEW-CHAIN-REQUIRED|PRIOR-REQUIRED|PRIOR-UNRESUMABLE|PRIOR-BASE-COVERAGE-MISMATCH|PRIOR-LINEAGE-MISMATCH):/

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exit(runCli(process.argv.slice(2)))
  } catch (err) {
    const msg = (err as Error).message
    console.error(`[arch-steward-incremental] ${msg}`)
    process.exit(POLICY_ERR_RE.test(msg) ? 1 : 2)
  }
}
