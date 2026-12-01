/**
 * Native Architecture Steward 1+1 Hard Cap, Review-Chain Persistence & Same-Session Resume (OCV5-949).
 * Protected as Class A0 (`monotonic-baseline-checkers`) & CODEOWNERS alongside `archStewardReceipt.ts`.
 */
import * as fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  CHAIN_REQUIRED_ERR,
  type ChainIdResolution,
  type ChainScanCtx,
  type ChainVerifyCtx,
  assertChainIdentityConsistent,
  computeLockPaths,
  expandChainIds,
  findOpenAncestorVetos,
  findOpenChainVetos,
  mergeUniqueVetos,
  priorCoversBase,
  resolveReviewChainId,
  resolveReviewChainIds,
  tryGitTrim,
  uniqueStrings,
  writeSingleChainIndex,
} from './archStewardChain.js'
import {
  PLACEHOLDER_ID_RE,
  findStewardReceiptForCommit,
  resolveStewardHmacKeyState,
  verifyArchStewardReceipt,
} from './archStewardReceipt.js'
import {
  ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
  type ArchStewardReceipt,
  DEFAULT_HOST_STEWARD_RECEIPT_DIR,
  DEFAULT_STEWARD_HMAC_KEY_ENV,
  type ExistingApproveInfo,
  type ExistingVetoInfo,
  type PrepareStewardIncrementalOptions,
  type PrepareStewardIncrementalResult,
  type ReviewChainEntry,
  SHA40_RE,
  type StructuralRiskTriggerCode,
  type VerifiedPriorReceipt,
} from './archStewardTypes.js'
import { isAncestorOf } from './lineage.js'
import { normalizeModelSlug } from './modelFamilyClassifier.js'

export { computeLockPaths, priorCoversBase, resolveReviewChainId, resolveReviewChainIds }
export type {
  ExistingApproveInfo,
  ExistingVetoInfo,
  PrepareStewardIncrementalOptions,
  PrepareStewardIncrementalResult,
  ReviewChainEntry,
  VerifiedPriorReceipt,
}
export const DEFAULT_MAX_STEWARD_ROUNDS = 2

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
}): ChainVerifyCtx {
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

function readVerifiedReceiptFile(filePath: string, ctx: ChainVerifyCtx): VerifiedPriorReceipt {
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

export function recordReviewChainEntry(opts: {
  root: string
  receiptDir: string
  chainId: string
  aliases?: readonly string[]
  receiptPath: string
  hmacKeyFile?: string
  requireRootOwner: boolean
  env?: NodeJS.ProcessEnv
}): void {
  const ctx = resolveVerifyCtx(opts)
  const verified = readVerifiedReceiptFile(opts.receiptPath, ctx)
  const entry: ReviewChainEntry = {
    headSha: verified.receipt.headSha.toLowerCase(),
    verdict: verified.receipt.verdict,
    baseSha: verified.receipt.baseSha.toLowerCase(),
    recordedAt: verified.receipt.usageEvidence.timestamp,
  }
  const primaryPrId = opts.chainId.startsWith('pr:') ? opts.chainId : undefined
  const allIds = uniqueStrings([opts.chainId, ...(opts.aliases ?? [])]).filter(
    (id) => !primaryPrId || !id.startsWith('pr:') || id === primaryPrId,
  )
  for (const id of allIds) {
    writeSingleChainIndex({
      receiptDir: opts.receiptDir,
      chainId: id,
      peerAliases: allIds.filter((peer) => peer !== id),
      entry,
      ctx,
    })
  }
}

export function findExistingSameShaVeto(
  ctx: ChainVerifyCtx & { headSha: string; receiptDir: string; outPath?: string },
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

export function findExistingSameShaApprove(
  ctx: ChainVerifyCtx & {
    headSha: string
    baseSha: string
    requiredTriggers?: readonly StructuralRiskTriggerCode[]
    receiptDir: string
  },
): ExistingApproveInfo | undefined {
  const headLower = ctx.headSha.toLowerCase()
  const filePath = path.join(path.resolve(ctx.receiptDir), `${headLower}.json`)
  if (!fs.existsSync(filePath)) return undefined
  const lookup = findStewardReceiptForCommit({
    root: ctx.root,
    headSha: headLower,
    explicitReceiptPath: filePath,
    requireRootOwner: ctx.requireRootOwner,
    hmacKey: ctx.hmacKey,
    allowUntrustedRepoReceipt: false,
  })
  if (!lookup.found || lookup.error || !lookup.raw || typeof lookup.raw !== 'object')
    return undefined
  const raw = lookup.raw as Record<string, unknown>
  if (!isReceiptShape(raw) || raw.dryRun === true || raw.verdict !== 'approve') return undefined
  const ver = verifyArchStewardReceipt(raw, {
    headSha: headLower,
    baseSha: ctx.baseSha,
    requiredTriggers: ctx.requiredTriggers,
    hmacKey: ctx.hmacKey,
    requireHmac: ctx.requireHmac,
    rootFileIntegrity: Boolean(lookup.rootOwnerVerified),
  })
  if (!ver.ok) return undefined
  return {
    receiptPath: path.resolve(filePath),
    receiptDigest: raw.receiptDigest,
    authorFamily: raw.authorFamily,
    stewardFamily: raw.stewardFamily,
    ...(raw.reviewChainId ? { reviewChainId: raw.reviewChainId } : {}),
    ...(typeof raw.roundIndex === 'number' ? { roundIndex: raw.roundIndex } : {}),
  }
}

export function verifyPriorVetoReceipt(
  opts: ChainVerifyCtx & {
    filePath: string
    expectedBaseSha: string
    currentHeadSha: string
    reviewChainId?: string
    activeChainIds?: readonly string[]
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
  const chainSet = new Set(uniqueStrings([opts.reviewChainId, ...(opts.activeChainIds ?? [])]))
  const sameChain = Boolean(receipt.reviewChainId && chainSet.has(receipt.reviewChainId))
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

function checkSameShaShortcut(
  opts: PrepareStewardIncrementalOptions,
  vCtx: ChainVerifyCtx,
  receiptDir: string,
  resolved: ChainIdResolution,
  activeChainIds: readonly string[],
): PrepareStewardIncrementalResult | undefined {
  if (opts.readOnly) return undefined
  const chainLockFiles = computeLockPaths(receiptDir, opts.headSha, activeChainIds).chainLockFiles
  const writeAliases = activeChainIds.filter(
    (id) => id !== resolved.primary && (!id.startsWith('pr:') || id === resolved.prId),
  )
  const existingVeto = findExistingSameShaVeto({
    ...vCtx,
    headSha: opts.headSha,
    receiptDir,
    outPath: opts.outPath,
  })
  if (existingVeto) {
    return {
      roundIndex: 1,
      completedVetos: 1,
      maxRounds: opts.maxRounds,
      reviewChainId: resolved.primary ?? existingVeto.reviewChainId,
      reviewChainAliases: writeAliases,
      chainLockFiles,
      alreadyVetoed: true,
      existingVeto,
      alreadyApproved: false,
      incrementalPromptSection: '',
    }
  }
  const existingApprove = findExistingSameShaApprove({
    ...vCtx,
    headSha: opts.headSha,
    baseSha: opts.baseSha,
    requiredTriggers: opts.requiredTriggers,
    receiptDir,
  })
  if (!existingApprove) return undefined
  return {
    roundIndex: existingApprove.roundIndex ?? 1,
    completedVetos: 0,
    maxRounds: opts.maxRounds,
    reviewChainId: resolved.primary ?? existingApprove.reviewChainId,
    reviewChainAliases: writeAliases,
    chainLockFiles,
    alreadyVetoed: false,
    alreadyApproved: true,
    existingApprove,
    incrementalPromptSection: '',
  }
}

export function checkOpenPriorVetosForLowRisk(opts: {
  root: string
  baseSha: string
  headSha: string
  headRef?: string
  receiptDirs: readonly string[]
  hmacKey?: string
  requireHmac: boolean
  requireRootOwner: boolean
  env?: NodeJS.ProcessEnv
}): {
  blocked: boolean
  vetoed: boolean
  vetoReceipt?: VerifiedPriorReceipt
  error?: string
} {
  for (const rawDir of opts.receiptDirs) {
    const receiptDir = path.resolve(rawDir)
    if (!fs.existsSync(receiptDir)) continue
    const scanCtx: ChainScanCtx = {
      root: opts.root,
      baseSha: opts.baseSha,
      headSha: opts.headSha,
      receiptDir,
      hmacKey: opts.hmacKey,
      requireHmac: opts.requireHmac,
      requireRootOwner: opts.requireRootOwner,
    }
    try {
      const resolved = resolveReviewChainIds({
        root: opts.root,
        headSha: opts.headSha,
        headRef: opts.headRef,
        env: opts.env,
      })
      const seedIds = uniqueStrings([resolved.primary, ...resolved.aliases])
      const activeChainIds = seedIds.length > 0 ? expandChainIds(scanCtx, seedIds) : []
      const chainVetos = findOpenChainVetos(scanCtx, activeChainIds, readVerifiedReceiptFile)
      assertChainIdentityConsistent({
        ctx: scanCtx,
        allChainIds: activeChainIds,
        openVetos: chainVetos,
        currentPrId: resolved.prId,
        currentBranchId: resolved.branchId,
        explicitId: resolved.explicitId,
      })
      const merged = mergeUniqueVetos([
        chainVetos,
        findOpenAncestorVetos(scanCtx, readVerifiedReceiptFile),
      ])
      if (merged.length > 0) {
        const vetoReceipt = merged[0]!
        return {
          blocked: true,
          vetoed: true,
          vetoReceipt,
          error: `STEWARD-HARD-VETO: unclosed prior veto on ${vetoReceipt.receipt.headSha.slice(0, 12)} blocks zero-trigger fast pass; complete follow-up Steward approval`,
        }
      }
    } catch (err) {
      return { blocked: true, vetoed: false, error: (err as Error).message }
    }
  }
  return { blocked: false, vetoed: false }
}

function resolvePriorAndRound(opts: {
  prep: PrepareStewardIncrementalOptions
  scanCtx: ChainScanCtx
  resolved: ChainIdResolution
  activeChainIds: readonly string[]
}): {
  roundIndex: number
  completedVetos: number
  prior?: VerifiedPriorReceipt
  hasExplicitPrior: boolean
} {
  const { prep, scanCtx, resolved, activeChainIds } = opts
  const reviewChainId = resolved.primary
  const mode = prep.priorReceiptMode.trim()
  const explicitPrior =
    mode && mode !== 'auto' && mode !== 'none'
      ? verifyPriorVetoReceipt({
          ...scanCtx,
          filePath: mode,
          expectedBaseSha: prep.baseSha,
          currentHeadSha: prep.headSha,
          reviewChainId,
          activeChainIds,
        })
      : undefined
  const chainVetos = findOpenChainVetos(scanCtx, activeChainIds, readVerifiedReceiptFile)
  assertChainIdentityConsistent({
    ctx: scanCtx,
    allChainIds: activeChainIds,
    openVetos: chainVetos,
    currentPrId: resolved.prId,
    currentBranchId: resolved.branchId,
    explicitId: resolved.explicitId,
  })
  const mergedVetos = mergeUniqueVetos([
    chainVetos,
    findOpenAncestorVetos(scanCtx, readVerifiedReceiptFile),
    explicitPrior ? [explicitPrior] : [],
  ])
  const completedVetos = mergedVetos.length
  const roundIndex = completedVetos + 1
  if (!prep.readOnly && roundIndex > prep.maxRounds) {
    throw new Error(
      `STEWARD-ROUND-LIMIT-EXCEEDED: chain ${reviewChainId ?? `${prep.baseSha.slice(0, 12)}..${prep.headSha.slice(0, 12)}`} already has ${completedVetos}/${prep.maxRounds} veto rounds. Hard 1+1 cap halts endless drift; split PR or escalate for human adjudication.`,
    )
  }
  if (mode === 'none' && mergedVetos.length > 0) {
    throw new Error(
      `STEWARD-PRIOR-REQUIRED: review chain already has an open prior veto receipt (${mergedVetos[0]!.receipt.headSha.slice(0, 12)}); --prior-receipt none is forbidden on follow-up rounds`,
    )
  }
  const detectedPrior = mergedVetos.find(
    (v) =>
      v.receipt.blockers.length > 0 && priorCoversBase(prep.root, v.receipt.baseSha, prep.baseSha),
  )
  const prior = explicitPrior ?? (mode === 'none' ? undefined : detectedPrior)
  if (!prep.readOnly && roundIndex > 1 && !prior) {
    throw new Error(
      `STEWARD-PRIOR-UNRESUMABLE: round ${roundIndex} has ${completedVetos} open veto(s) (${mergedVetos[0]?.receipt.headSha.slice(0, 12) ?? 'unknown'}) without an actionable prior receipt (non-empty blockers covering base); retain veto and escalate for human adjudication`,
    )
  }
  return { roundIndex, completedVetos, prior, hasExplicitPrior: Boolean(explicitPrior) }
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
  const resolved = resolveReviewChainIds({
    root: opts.root,
    headSha: opts.headSha,
    headRef: opts.headRef,
    explicitChainId: opts.reviewChainId,
    env: opts.env,
  })
  const vCtx = resolveVerifyCtx({ ...opts, receiptDir })
  const scanCtx: ChainScanCtx = {
    ...vCtx,
    baseSha: opts.baseSha,
    headSha: opts.headSha,
    receiptDir,
  }
  const seedIds = uniqueStrings([resolved.primary, ...resolved.aliases])
  const activeChainIds = seedIds.length > 0 ? expandChainIds(scanCtx, seedIds) : []
  const shortcut = checkSameShaShortcut(opts, vCtx, receiptDir, resolved, activeChainIds)
  if (shortcut) return shortcut

  const chainLockFiles = computeLockPaths(receiptDir, opts.headSha, activeChainIds).chainLockFiles
  const reviewChainAliases = activeChainIds.filter(
    (id) => id !== resolved.primary && (!id.startsWith('pr:') || id === resolved.prId),
  )
  const { roundIndex, completedVetos, prior, hasExplicitPrior } = resolvePriorAndRound({
    prep: opts,
    scanCtx,
    resolved,
    activeChainIds,
  })
  if (opts.allowNoChainIfClean && !opts.readOnly && completedVetos === 0 && !hasExplicitPrior) {
    return {
      roundIndex: 1,
      completedVetos: 0,
      maxRounds: opts.maxRounds,
      reviewChainId: resolved.primary,
      reviewChainAliases,
      chainLockFiles,
      alreadyVetoed: false,
      alreadyApproved: false,
      fastPass: true,
      effectiveTriggers: [],
      incrementalPromptSection: '',
    }
  }
  if (!opts.readOnly && !resolved.primary) throw new Error(CHAIN_REQUIRED_ERR)

  const resumeSessionId = prior ? verifyResumablePriorSession({ ...opts, prior }) : undefined
  const incrementalPromptSection = prior
    ? buildIncrementalPromptSection({ ...opts, roundIndex, prior })
    : ''
  const effectiveTriggers =
    opts.requiredTriggers && opts.requiredTriggers.length > 0
      ? [...opts.requiredTriggers]
      : prior?.receipt.triggers?.length
        ? [...prior.receipt.triggers]
        : []
  return {
    roundIndex,
    completedVetos,
    maxRounds: opts.maxRounds,
    reviewChainId: resolved.primary,
    reviewChainAliases,
    chainLockFiles,
    alreadyVetoed: false,
    alreadyApproved: false,
    fastPass: false,
    effectiveTriggers,
    priorReceiptPath: prior?.path,
    priorHeadSha: prior?.receipt.headSha,
    resumeSessionId,
    incrementalPromptSection,
  }
}

const BOOL_FLAGS = new Set([
  'read-only',
  'unsafe-test-skip-owner',
  'require-chain',
  'allow-no-chain-if-clean',
])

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

function parseJsonStringArray(raw: string | undefined): string[] {
  if (!raw?.trim()) return []
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === 'string')) {
    throw new Error('expected JSON string array')
  }
  return parsed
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
    const vCtx = resolveVerifyCtx(baseOpts)
    const resolved = resolveReviewChainIds({
      root: baseOpts.root,
      headSha: str('head-sha'),
      headRef: opt('head-ref'),
      explicitChainId: opt('review-chain'),
    })
    if (flags['require-chain'] === true && !resolved.primary) throw new Error(CHAIN_REQUIRED_ERR)
    const seedIds = uniqueStrings([resolved.primary, ...resolved.aliases])
    const expandedIds =
      seedIds.length > 0
        ? expandChainIds(
            { ...vCtx, baseSha: '0'.repeat(40), headSha: str('head-sha'), receiptDir },
            seedIds,
          )
        : []
    const locks = computeLockPaths(receiptDir, str('head-sha'), expandedIds)
    process.stdout.write(
      `${JSON.stringify({
        reviewChainId: resolved.primary ?? '',
        reviewChainAliases: expandedIds.filter((id) => id !== resolved.primary),
        expandedChainIds: expandedIds,
        ...locks,
      })}\n`,
    )
    return 0
  }
  if (sub === 'record-chain') {
    const chainId = str('review-chain')
    const aliases = parseJsonStringArray(opt('alias-chains-json'))
    if (chainId) {
      recordReviewChainEntry({ ...baseOpts, chainId, aliases, receiptPath: str('receipt-path') })
    }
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
    const reqTriggers = parseJsonStringArray(opt('triggers-json')) as StructuralRiskTriggerCode[]
    const res = prepareStewardIncrementalContext({
      ...baseOpts,
      baseSha: str('base-sha'),
      headSha: str('head-sha'),
      headRef: opt('head-ref'),
      outPath: opt('out-path'),
      reviewChainId: opt('review-chain'),
      priorReceiptMode: str('prior-receipt', 'auto'),
      maxRounds: maxRaw ? Number.parseInt(maxRaw, 10) : DEFAULT_MAX_STEWARD_ROUNDS,
      requiredTriggers: reqTriggers.length > 0 ? reqTriggers : undefined,
      stewardModel: opt('steward-model'),
      stewardFamily: opt('steward-family'),
      channel: opt('channel'),
      readOnly: flags['read-only'] === true,
      allowNoChainIfClean: flags['allow-no-chain-if-clean'] === true,
    })
    process.stdout.write(`${JSON.stringify(res)}\n`)
    return 0
  }
  console.error(`[arch-steward-incremental] unknown subcommand: ${sub || '(none)'}`)
  return 2
}

const POLICY_ERR_RE =
  /^STEWARD-(?:ROUND-LIMIT-EXCEEDED|HARD-VETO|HISTORY-INCOMPLETE|UNVERIFIABLE-PRIOR-RECEIPT|SESSION-IDENTITY-MISMATCH|SESSION-UNRESUMABLE|REVIEW-CHAIN-REQUIRED|REVIEW-CHAIN-CONFLICT|PRIOR-REQUIRED|PRIOR-UNRESUMABLE|PRIOR-BASE-COVERAGE-MISMATCH|PRIOR-LINEAGE-MISMATCH):/

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exit(runCli(process.argv.slice(2)))
  } catch (err) {
    const msg = (err as Error).message
    console.error(`[arch-steward-incremental] ${msg}`)
    process.exit(POLICY_ERR_RE.test(msg) ? 1 : 2)
  }
}
