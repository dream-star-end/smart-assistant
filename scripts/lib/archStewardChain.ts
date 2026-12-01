/**
 * Review-chain identity resolution, persistent PR<->branch alias binding,
 * tamper-evident `.chains/` index persistence, and lock-key computation (OCV5-949).
 * Protected as Class A0 (`monotonic-baseline-checkers`) & CODEOWNERS.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import path from 'node:path'

import { runGit } from './archStewardGitDiff.js'
import { safeEqualStrings } from './archStewardReceipt.js'
import { type ReviewChainEntry, SHA40_RE, type VerifiedPriorReceipt } from './archStewardTypes.js'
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
export type ChainIdResolution = { primary?: string; aliases: string[] }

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
      const refSha = tryGitTrim(opts.root, ['rev-parse', '--verify', `refs/heads/${clean}^{commit}`])
      if (refSha.toLowerCase() === headLower) return `branch:${clean}`
    }
  }
  const currentHead = tryGitTrim(opts.root, ['rev-parse', '--verify', 'HEAD^{commit}']).toLowerCase()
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
  const explicit = opts.explicitChainId?.trim() || env.OC_STEWARD_REVIEW_CHAIN?.trim()
  const prId = resolvePrChainId(env)
  const branchId = resolveBranchChainId({ ...opts, env })
  if (explicit) {
    const aliases = explicit.startsWith('pr:') && branchId && branchId !== explicit ? [branchId] : []
    return { primary: explicit, aliases }
  }
  if (prId) return { primary: prId, aliases: branchId ? [branchId] : [] }
  if (branchId) return { primary: branchId, aliases: [] }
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
  const chainLockFiles = ids
    .map((id) => path.join(locksDir, `chain-${chainHash(id)}.lock`))
    .sort()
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
    if (!fs.existsSync(filePath)) failChain(`chain ${chainId} references missing receipt ${filePath}`)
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

export function assertChainIdentityConsistent(
  allChainIds: readonly string[],
  openVetos: readonly VerifiedPriorReceipt[],
): void {
  const prIds = allChainIds.filter((id) => id.startsWith('pr:'))
  const branchIds = allChainIds.filter((id) => id.startsWith('branch:'))
  if (branchIds.length > 1) {
    throw new Error(
      `STEWARD-REVIEW-CHAIN-CONFLICT: conflicting branch bindings for review chain (${allChainIds.join(', ')}); escalate for human adjudication`,
    )
  }
  if (prIds.length > 1 && openVetos.length > 0) {
    throw new Error(
      `STEWARD-REVIEW-CHAIN-CONFLICT: branch has unclosed veto under another PR (${allChainIds.join(', ')}); escalate for human adjudication`,
    )
  }
}
