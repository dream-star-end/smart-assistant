/**
 * Review-chain identity resolution, persistent PR<->branch alias binding,
 * tamper-evident `.chains/` index persistence, and lock-key computation (OCV5-949).
 * Protected as Class A0 (`monotonic-baseline-checkers`) & CODEOWNERS.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import path from 'node:path'

import { readCommitMessage, runGit } from './archStewardGitDiff.js'
import {
  findStewardReceiptForCommit,
  safeEqualStrings,
  verifyArchStewardReceipt,
} from './archStewardReceipt.js'
import {
  DEFAULT_HOST_STEWARD_RECEIPT_DIR,
  type ReceiptLookupResult,
  type ReviewChainEntry,
  SHA40_RE,
  type StewardReceiptVerificationResult,
  type StructuralRiskReport,
  type VerifiedPriorReceipt,
} from './archStewardTypes.js'
import { inspectFirstParentRange } from './gitRangeInspect.js'
import {
  type FetchLike,
  type GithubStewardStatusResult,
  verifyGithubStewardStatus,
} from './githubTrustedApproval.js'
import { isAncestorOf } from './lineage.js'

const CHAIN_INDEX_SCHEMA_VERSION = 1
const MAINLINE_BRANCHES = new Set(['main', 'master', 'feat/v5-selfhost', 'feat/v5-aurora-rewrite'])
const SHA_JSON_RE = /^([0-9a-f]{40})\.json$/i
const GH_PULL_REF_RE = /^refs\/pull\/(\d+)\/(?:merge|head)$/

export const CHAIN_REQUIRED_ERR =
  'STEWARD-REVIEW-CHAIN-REQUIRED: unable to determine a stable reviewChainId (detached HEAD or mainline branch); pass --review-chain <id> or run on a named PR branch'

export type ChainVerifyCtx = {
  root: string
  hmacKey?: string
  requireHmac: boolean
  requireRootOwner: boolean
}
export type ChainScanCtx = ChainVerifyCtx & { baseSha: string; headSha: string; receiptDir: string }
export type ChainIdResolution = {
  primary?: string
  aliases: string[]
  prId?: string
  branchId?: string
  explicitId?: string
}

type ReviewChainIndexDoc = {
  schemaVersion: number
  chainId: string
  entries: ReviewChainEntry[]
  aliases?: string[]
  indexDigest: string
}

export function tryGitTrim(root: string, args: string[]): string {
  try {
    return runGit(root, args).trim()
  } catch {
    return ''
  }
}

export function uniqueStrings(items: readonly (string | undefined)[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    const v = raw?.trim()
    if (v && !seen.has(v)) {
      seen.add(v)
      out.push(v)
    }
  }
  return out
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

function resolvePrChainId(env: NodeJS.ProcessEnv): string | undefined {
  const repo = env.GITHUB_REPOSITORY?.trim() || ''
  const prMatch = GH_PULL_REF_RE.exec(env.GITHUB_REF?.trim() || '')
  const prNum = prMatch?.[1] || env.OC_STEWARD_PR_NUMBER?.trim() || ''
  if (!/^\d+$/.test(prNum)) return undefined
  return repo ? `pr:${repo}#${prNum}` : `pr:#${prNum}`
}

function resolveBranchChainId(opts: {
  root: string
  headSha: string
  headRef?: string
  env: NodeJS.ProcessEnv
}): string | undefined {
  const ghHeadRef = opts.env.GITHUB_HEAD_REF?.trim() || ''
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
  if (currentHead !== headLower) return undefined
  const branch = tryGitTrim(opts.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  return branch && !MAINLINE_BRANCHES.has(branch) ? `branch:${branch}` : undefined
}

export function resolveReviewChainIds(opts: {
  root: string
  headSha: string
  headRef?: string
  explicitChainId?: string
  env?: NodeJS.ProcessEnv
}): ChainIdResolution {
  const env = opts.env ?? process.env
  const explicit = opts.explicitChainId?.trim() || env.OC_STEWARD_REVIEW_CHAIN?.trim() || undefined
  const prId = resolvePrChainId(env)
  const branchId = resolveBranchChainId({ ...opts, env })
  if (explicit) {
    if (prId && explicit.startsWith('pr:') && explicit !== prId) {
      throw new Error(
        `STEWARD-REVIEW-CHAIN-CONFLICT: explicit reviewChainId (${explicit}) conflicts with verified PR identity (${prId})`,
      )
    }
    if (branchId && explicit.startsWith('branch:') && explicit !== branchId) {
      throw new Error(
        `STEWARD-REVIEW-CHAIN-CONFLICT: explicit reviewChainId (${explicit}) conflicts with verified branch identity (${branchId})`,
      )
    }
  }
  if (prId) {
    return {
      primary: prId,
      aliases: uniqueStrings([branchId, explicit]).filter((id) => id !== prId),
      prId,
      branchId,
      explicitId: explicit,
    }
  }
  if (branchId) {
    return {
      primary: branchId,
      aliases: uniqueStrings([explicit]).filter((id) => id !== branchId),
      prId: explicit?.startsWith('pr:') ? explicit : undefined,
      branchId,
      explicitId: explicit,
    }
  }
  if (explicit) {
    return {
      primary: explicit,
      aliases: [],
      prId: explicit.startsWith('pr:') ? explicit : undefined,
      explicitId: explicit,
    }
  }
  return { primary: undefined, aliases: [] }
}

export function resolveReviewChainId(opts: {
  root: string
  headSha: string
  headRef?: string
  explicitChainId?: string
  env?: NodeJS.ProcessEnv
}): string | undefined {
  return resolveReviewChainIds(opts).primary
}

function chainHash(chainId: string): string {
  return createHash('sha256').update(chainId).digest('hex').slice(0, 32)
}

export function computeLockPaths(
  receiptDir: string,
  headSha: string,
  reviewChainIds?: string | readonly string[],
) {
  const locksDir = path.join(path.resolve(receiptDir), '.locks')
  const shaLockFile = path.join(locksDir, `sha-${headSha.trim().toLowerCase()}.lock`)
  const ids = uniqueStrings(
    typeof reviewChainIds === 'string' ? [reviewChainIds] : (reviewChainIds ?? []),
  )
  const chainLockFiles = ids.map((id) => path.join(locksDir, `chain-${chainHash(id)}.lock`)).sort()
  return { locksDir, shaLockFile, chainLockFile: chainLockFiles[0], chainLockFiles }
}

function chainIndexPath(receiptDir: string, chainId: string): string {
  return path.join(path.resolve(receiptDir), '.chains', `${chainHash(chainId)}.json`)
}

function computeChainIndexDigest(
  payload: Omit<ReviewChainIndexDoc, 'indexDigest'>,
  hmacKey?: string,
): string {
  const canonical =
    payload.aliases && payload.aliases.length > 0
      ? {
          schemaVersion: payload.schemaVersion,
          chainId: payload.chainId,
          entries: payload.entries,
          aliases: payload.aliases,
        }
      : { schemaVersion: payload.schemaVersion, chainId: payload.chainId, entries: payload.entries }
  const body = `oc.v5.arch-steward-chain/1\n${JSON.stringify(canonical)}`
  return hmacKey
    ? `hmac-sha256:${createHmac('sha256', hmacKey).update(body).digest('hex')}`
    : `sha256:${createHash('sha256').update(body).digest('hex')}`
}

function failChain(msg: string): never {
  throw new Error(`STEWARD-UNVERIFIABLE-PRIOR-RECEIPT: ${msg}`)
}

function assertTrustedChainFileStat(filePath: string, requireRootOwner: boolean): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath)
    if (
      st.isSymbolicLink() ||
      !st.isFile() ||
      (st.mode & 0o022) !== 0 ||
      (requireRootOwner && st.uid !== 0)
    ) {
      failChain(`untrusted chain index file ${filePath}`)
    }
    return st
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    failChain(`cannot stat chain index ${filePath}: ${(err as Error).message}`)
  }
}

function readTrustedChainIndexFile(
  filePath: string,
  chainId: string,
  ctx: ChainVerifyCtx,
): ReviewChainIndexDoc | null {
  if (!assertTrustedChainFileStat(filePath, ctx.requireRootOwner)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (err) {
    failChain(`invalid chain index JSON ${filePath}: ${(err as Error).message}`)
  }
  const doc = parsed as Partial<ReviewChainIndexDoc>
  const badAliases =
    doc?.aliases !== undefined &&
    (!Array.isArray(doc.aliases) || !doc.aliases.every((a) => typeof a === 'string'))
  if (
    !doc ||
    doc.schemaVersion !== CHAIN_INDEX_SCHEMA_VERSION ||
    doc.chainId !== chainId ||
    !Array.isArray(doc.entries) ||
    typeof doc.indexDigest !== 'string' ||
    badAliases
  ) {
    failChain(`malformed chain index ${filePath}`)
  }
  if (ctx.requireHmac && !ctx.hmacKey) failChain('HMAC key required to verify chain index')
  const expected = computeChainIndexDigest(
    {
      schemaVersion: doc.schemaVersion,
      chainId: doc.chainId,
      entries: doc.entries,
      ...(doc.aliases && doc.aliases.length > 0 ? { aliases: doc.aliases } : {}),
    },
    ctx.hmacKey,
  )
  if (!safeEqualStrings(doc.indexDigest, expected)) {
    failChain(`chain index digest mismatch (${filePath})`)
  }
  return doc as ReviewChainIndexDoc
}

export function writeSingleChainIndex(opts: {
  receiptDir: string
  chainId: string
  peerAliases: readonly string[]
  entry: ReviewChainEntry
  ctx: ChainVerifyCtx
}): void {
  const filePath = chainIndexPath(opts.receiptDir, opts.chainId)
  const existing = readTrustedChainIndexFile(filePath, opts.chainId, opts.ctx)
  const entries: ReviewChainEntry[] = existing ? [...existing.entries] : []
  if (!entries.some((e) => e.headSha === opts.entry.headSha && e.verdict === opts.entry.verdict)) {
    entries.push(opts.entry)
  }
  const mergedAliases = uniqueStrings([...(existing?.aliases ?? []), ...opts.peerAliases])
    .filter((id) => id !== opts.chainId)
    .sort()
  const unsigned: Omit<ReviewChainIndexDoc, 'indexDigest'> = {
    schemaVersion: CHAIN_INDEX_SCHEMA_VERSION,
    chainId: opts.chainId,
    entries,
    ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
  }
  const doc: ReviewChainIndexDoc = {
    ...unsigned,
    indexDigest: computeChainIndexDigest(unsigned, opts.ctx.hmacKey),
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpFile = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  const fd = fs.openSync(
    tmpFile,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o644,
  )
  try {
    fs.writeFileSync(fd, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmpFile, filePath)
}

function sortReceiptsChronologically(
  root: string,
  items: VerifiedPriorReceipt[],
): VerifiedPriorReceipt[] {
  return [...items].sort((a, b) => {
    if (isAncestorOf(root, a.receipt.headSha, b.receipt.headSha)) return -1
    if (isAncestorOf(root, b.receipt.headSha, a.receipt.headSha)) return 1
    return a.receipt.usageEvidence.timestamp.localeCompare(b.receipt.usageEvidence.timestamp)
  })
}

export function expandChainIds(ctx: ChainScanCtx, seedIds: readonly string[]): string[] {
  const visited = new Set<string>()
  const queue = uniqueStrings(seedIds)
  while (queue.length > 0) {
    const id = queue.shift()!
    if (visited.has(id)) continue
    visited.add(id)
    const doc = readTrustedChainIndexFile(chainIndexPath(ctx.receiptDir, id), id, ctx)
    for (const peer of doc?.aliases ?? []) {
      if (peer.trim() && !visited.has(peer.trim())) queue.push(peer.trim())
    }
  }
  return [...visited]
}

function collectSingleChainReceipts(
  ctx: ChainScanCtx,
  chainId: string,
  readReceipt: (filePath: string, verifyCtx: ChainVerifyCtx) => VerifiedPriorReceipt,
): VerifiedPriorReceipt[] {
  const indexDoc = readTrustedChainIndexFile(chainIndexPath(ctx.receiptDir, chainId), chainId, ctx)
  const indexed: VerifiedPriorReceipt[] = []
  const seenShas = new Set<string>()
  for (const entry of indexDoc?.entries ?? []) {
    const sha = entry.headSha.toLowerCase()
    const filePath = path.join(ctx.receiptDir, `${sha}.json`)
    if (!fs.existsSync(filePath))
      failChain(`chain ${chainId} references missing receipt ${filePath}`)
    indexed.push(readReceipt(filePath, ctx))
    seenShas.add(sha)
  }
  if (!fs.existsSync(ctx.receiptDir)) return indexed
  const extras: VerifiedPriorReceipt[] = []
  for (const name of fs.readdirSync(ctx.receiptDir)) {
    const m = SHA_JSON_RE.exec(name)
    if (!m || seenShas.has(m[1]!.toLowerCase())) continue
    const filePath = path.join(ctx.receiptDir, name)
    let rawText = ''
    try {
      rawText = fs.readFileSync(filePath, 'utf8')
    } catch {
      continue
    }
    if (!rawText.includes(chainId)) continue
    const verified = readReceipt(filePath, ctx)
    if (verified.receipt.reviewChainId === chainId) extras.push(verified)
  }
  return [...indexed, ...sortReceiptsChronologically(ctx.root, extras)]
}

export function findOpenChainVetos(
  ctx: ChainScanCtx,
  chainIds: readonly string[],
  readReceipt: (filePath: string, verifyCtx: ChainVerifyCtx) => VerifiedPriorReceipt,
): VerifiedPriorReceipt[] {
  if (chainIds.length === 0) return []
  const headLower = ctx.headSha.toLowerCase()
  const uniqueMap = new Map<string, VerifiedPriorReceipt>()
  for (const chainId of chainIds) {
    for (const item of collectSingleChainReceipts(ctx, chainId, readReceipt)) {
      const key = item.receipt.receiptDigest || `sha:${item.receipt.headSha.toLowerCase()}`
      if (!uniqueMap.has(key)) uniqueMap.set(key, item)
    }
  }
  const ordered = sortReceiptsChronologically(ctx.root, [...uniqueMap.values()])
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

function findPrIdsWithOpenVetos(
  ctx: ChainScanCtx,
  prIds: readonly string[],
  openVetos: readonly VerifiedPriorReceipt[],
): string[] {
  const owners = new Set<string>()
  const prIndexEntries = new Map<string, Set<string>>()
  for (const prId of prIds) {
    const doc = readTrustedChainIndexFile(chainIndexPath(ctx.receiptDir, prId), prId, ctx)
    const shas = new Set<string>()
    for (const entry of doc?.entries ?? []) {
      if (entry.verdict === 'veto') shas.add(entry.headSha.toLowerCase())
    }
    prIndexEntries.set(prId, shas)
  }
  for (const v of openVetos) {
    const rc = v.receipt.reviewChainId
    if (rc?.startsWith('pr:')) {
      owners.add(rc)
      continue
    }
    const sha = v.receipt.headSha.toLowerCase()
    for (const [prId, shas] of prIndexEntries.entries()) {
      if (shas.has(sha)) owners.add(prId)
    }
  }
  return [...owners]
}

export function assertChainIdentityConsistent(opts: {
  ctx: ChainScanCtx
  allChainIds: readonly string[]
  openVetos: readonly VerifiedPriorReceipt[]
  currentPrId?: string
  currentBranchId?: string
  explicitId?: string
}): void {
  const { ctx, allChainIds, openVetos, currentPrId, currentBranchId, explicitId } = opts
  const prIds = allChainIds.filter((id) => id.startsWith('pr:'))
  const branchIds = allChainIds.filter((id) => id.startsWith('branch:'))
  if (branchIds.length > 1) {
    throw new Error(
      `STEWARD-REVIEW-CHAIN-CONFLICT: conflicting branch bindings for review chain (${allChainIds.join(', ')}); escalate for human adjudication`,
    )
  }
  if (explicitId && !explicitId.startsWith('pr:') && !explicitId.startsWith('branch:')) {
    const explicitDoc = readTrustedChainIndexFile(
      chainIndexPath(ctx.receiptDir, explicitId),
      explicitId,
      ctx,
    )
    const directAliases = explicitDoc?.aliases ?? []
    const badBranch = currentBranchId
      ? directAliases.find((id) => id.startsWith('branch:') && id !== currentBranchId)
      : undefined
    const badPr = currentPrId
      ? directAliases.find((id) => id.startsWith('pr:') && id !== currentPrId)
      : undefined
    if (badBranch || badPr) {
      throw new Error(
        `STEWARD-REVIEW-CHAIN-CONFLICT: explicit alias (${explicitId}) conflicts with existing binding (${badBranch ?? badPr}); escalate for human adjudication`,
      )
    }
  }
  if (prIds.length > 1 && openVetos.length > 0) {
    const vetoPrIds = findPrIdsWithOpenVetos(ctx, prIds, openVetos)
    const hasForeignPrVeto = currentPrId
      ? vetoPrIds.some((id) => id !== currentPrId)
      : vetoPrIds.length > 1
    if (hasForeignPrVeto) {
      throw new Error(
        `STEWARD-REVIEW-CHAIN-CONFLICT: branch has unclosed veto under another PR (${vetoPrIds.join(', ')}); escalate for human adjudication`,
      )
    }
  }
}

export function findOpenAncestorVetos(
  ctx: ChainScanCtx,
  readReceipt: (filePath: string, verifyCtx: ChainVerifyCtx) => VerifiedPriorReceipt,
): VerifiedPriorReceipt[] {
  const baseLower = ctx.baseSha.toLowerCase()
  const headLower = ctx.headSha.toLowerCase()
  let revOutput: string
  try {
    revOutput = runGit(ctx.root, ['rev-list', '--parents', `${baseLower}..${headLower}`]).trim()
  } catch (err) {
    throw new Error(
      `STEWARD-HISTORY-INCOMPLETE: failed to inspect complete ancestry ${baseLower.slice(0, 12)}..${headLower.slice(0, 12)}: ${(err as Error).message.split('\n')[0]}`,
    )
  }
  const parentMap = new Map<string, string[]>()
  for (const line of revOutput ? revOutput.split('\n') : []) {
    const parts = line.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (parts.length > 0 && SHA40_RE.test(parts[0]!)) parentMap.set(parts[0]!, parts.slice(1))
  }
  if (parentMap.size === 0 || !fs.existsSync(ctx.receiptDir)) return []
  const queue: string[] = [...(parentMap.get(headLower) ?? [])]
  const visited = new Set<string>([headLower, baseLower])
  const openVetos: VerifiedPriorReceipt[] = []
  while (queue.length > 0) {
    const sha = queue.shift()!
    if (visited.has(sha) || !parentMap.has(sha)) continue
    visited.add(sha)
    const filePath = path.join(ctx.receiptDir, `${sha}.json`)
    if (fs.existsSync(filePath)) {
      let verified: VerifiedPriorReceipt
      try {
        verified = readReceipt(filePath, ctx)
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
    }
    queue.push(...(parentMap.get(sha) ?? []))
  }
  return openVetos
}

export function mergeUniqueVetos(groups: VerifiedPriorReceipt[][]): VerifiedPriorReceipt[] {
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

export type LowRiskGateLocalResult = {
  headSha: string
  baseSha: string
  risk: StructuralRiskReport
  receiptLookup?: ReceiptLookupResult
  receiptVerification?: StewardReceiptVerificationResult
  passed: boolean
  hasHardVeto: boolean
  hasSameShaLocalApprove?: boolean
  hasSameShaLocalVeto?: boolean
}

export type LowRiskGithubCfg = {
  repo: string
  token: string
  trustedPublishers?: readonly string[]
  apiBaseUrl?: string
  expectedBaseRef?: string
  fetchImpl?: FetchLike
}

export function checkLowRiskLocalVetos(opts: {
  root: string
  mode: 'enforce-commit' | 'enforce-pr' | 'check-only'
  headRef?: string
  headSha: string
  baseSha: string
  risk: StructuralRiskReport
  gitDir?: string
  explicitReceiptPath?: string
  receiptDirs?: readonly string[]
  hmacKey?: string
  requireHmac?: boolean
  requireRootOwner?: boolean
  allowUntrustedRepoReceipt?: boolean
  skipReceiptCheck?: boolean
  env: Readonly<Record<string, string | undefined>>
  checkOpenPriorVetos: (p: {
    root: string
    baseSha: string
    headSha: string
    headRef?: string
    receiptDirs: readonly string[]
    hmacKey?: string
    requireHmac: boolean
    requireRootOwner: boolean
    env?: NodeJS.ProcessEnv
  }) => { blocked: boolean; vetoed: boolean; vetoReceipt?: VerifiedPriorReceipt; error?: string }
}): LowRiskGateLocalResult {
  const baseOut = { headSha: opts.headSha, baseSha: opts.baseSha, risk: opts.risk }
  if (opts.skipReceiptCheck) return { ...baseOut, passed: true, hasHardVeto: false }
  const requireHmac = opts.requireHmac ?? opts.env.OC_STEWARD_REQUIRE_HMAC === '1'
  const requireRootOwner = opts.requireRootOwner ?? true
  const commitMessage = readCommitMessage(opts.root, opts.headSha, opts.gitDir)
  const receiptLookup = findStewardReceiptForCommit({
    root: opts.root,
    headSha: opts.headSha,
    explicitReceiptPath: opts.explicitReceiptPath,
    receiptDirs: opts.receiptDirs,
    commitMessage,
    requireRootOwner,
    hmacKey: opts.hmacKey,
    allowUntrustedRepoReceipt: opts.allowUntrustedRepoReceipt ?? false,
    env: opts.env,
  })
  if (receiptLookup.found) {
    if (receiptLookup.error) return { ...baseOut, receiptLookup, passed: false, hasHardVeto: false }
    const ver = verifyArchStewardReceipt(receiptLookup.raw, {
      headSha: opts.headSha,
      baseSha: opts.baseSha,
      hmacKey: opts.hmacKey,
      requireHmac,
      rootFileIntegrity: Boolean(receiptLookup.rootOwnerVerified),
    })
    const hasHardVeto = ver.violations.some((v) => v.code === 'STEWARD-HARD-VETO')
    return {
      ...baseOut,
      receiptLookup,
      receiptVerification: ver,
      passed: ver.ok,
      hasHardVeto,
      hasSameShaLocalApprove: ver.ok,
      hasSameShaLocalVeto: hasHardVeto,
    }
  }
  if (opts.mode === 'enforce-pr' || opts.mode === 'check-only') {
    const defaultHostDir = opts.env.OC_GOVERNOR_ROOT?.trim()
      ? path.join(path.resolve(opts.env.OC_GOVERNOR_ROOT.trim()), 'steward-receipts')
      : DEFAULT_HOST_STEWARD_RECEIPT_DIR
    const dirsToScan =
      opts.receiptDirs && opts.receiptDirs.length > 0
        ? opts.receiptDirs
        : [opts.env.OC_STEWARD_RECEIPT_DIR?.trim() || defaultHostDir]
    const priorVeto = opts.checkOpenPriorVetos({
      root: opts.root,
      baseSha: opts.baseSha,
      headSha: opts.headSha,
      headRef: opts.headRef,
      receiptDirs: dirsToScan,
      hmacKey: opts.hmacKey,
      requireHmac,
      requireRootOwner,
      env: opts.env as NodeJS.ProcessEnv,
    })
    if (priorVeto.blocked) {
      return {
        ...baseOut,
        passed: false,
        hasHardVeto: priorVeto.vetoed,
        receiptLookup: {
          found: priorVeto.vetoed,
          channel: 'host-file',
          source: priorVeto.vetoReceipt?.path ?? 'review-chain',
          error: priorVeto.error,
          searchedLocations: [...dirsToScan],
        },
      }
    }
  }
  return { ...baseOut, passed: true, hasHardVeto: false }
}

async function checkLowRiskAncestorGithubVetos(opts: {
  root: string
  baseSha: string
  headSha: string
  gitDir?: string
  github: LowRiskGithubCfg
}): Promise<{ sha: string; status: GithubStewardStatusResult } | null> {
  const range = inspectFirstParentRange(opts.root, opts.baseSha, opts.headSha, opts.gitDir)
  if (range.kind !== 'multi') return null
  for (const ancSha of range.commits.slice(0, -1).reverse()) {
    const ancGh = await verifyGithubStewardStatus({
      ...opts.github,
      headSha: ancSha,
      allowMergedPrCarryOver: false,
    })
    if (ancGh.valid) return null
    if (ancGh.verdict === 'veto' || ancGh.incomplete || ancGh.invalid) {
      return { sha: ancSha, status: ancGh }
    }
  }
  return null
}

export async function resolveLowRiskOnlineAsync(opts: {
  root: string
  mode: 'enforce-commit' | 'enforce-pr' | 'check-only'
  local: LowRiskGateLocalResult
  gitDir?: string
  github: LowRiskGithubCfg
}) {
  const { root, mode, local, gitDir, github } = opts
  const failExit: 0 | 1 = mode === 'check-only' ? 0 : 1
  const out = (
    ok: boolean,
    githubStatus: GithubStewardStatusResult,
    receiptLookup = local.receiptLookup,
  ) => ({
    mode,
    headSha: local.headSha,
    baseSha: local.baseSha,
    risk: local.risk,
    ok,
    exitCode: (ok ? 0 : failExit) as 0 | 1,
    receiptLookup,
    receiptVerification: local.receiptVerification,
    githubStatus,
  })
  const headGh = await verifyGithubStewardStatus({
    ...github,
    headSha: local.headSha,
    allowMergedPrCarryOver: false,
  })
  if (headGh.verdict === 'veto' || headGh.incomplete || headGh.invalid) {
    return out(false, headGh, {
      found: headGh.verdict === 'veto',
      channel: 'github-status' as const,
      source: headGh.source,
      error: headGh.reason,
      searchedLocations: [...(local.receiptLookup?.searchedLocations ?? []), headGh.source],
    })
  }
  if (headGh.valid) return out(true, headGh)
  if (!local.passed) return out(false, headGh)
  if (!local.hasSameShaLocalApprove && mode === 'enforce-pr') {
    const ancHit = await checkLowRiskAncestorGithubVetos({
      root,
      baseSha: local.baseSha,
      headSha: local.headSha,
      gitDir,
      github,
    })
    if (ancHit) {
      return out(false, ancHit.status, {
        found: ancHit.status.verdict === 'veto',
        channel: 'github-status' as const,
        source: ancHit.status.source,
        error: `unclosed prior GitHub veto on ancestor ${ancHit.sha.slice(0, 12)}: ${ancHit.status.reason}`,
        searchedLocations: [ancHit.status.source],
      })
    }
  }
  return out(true, headGh)
}
