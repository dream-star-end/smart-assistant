/**
 * Native Architecture Steward 1+1 Hard Cap & `--prior-receipt` Incremental Scope Freeze (OCV5-949).
 * Stateless, git-ancestry + signed-receipt driven (zero mutable sidecar ledger state).
 * Protected as Class A0 (`monotonic-baseline-checkers`) & CODEOWNERS alongside `archStewardReceipt.ts`.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { runGit } from './archStewardGitDiff.js'
import {
  findStewardReceiptForCommit,
  resolveStewardHmacKeyState,
  verifyArchStewardReceipt,
} from './archStewardReceipt.js'
import {
  ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
  type ArchStewardReceipt,
  DEFAULT_STEWARD_HMAC_KEY_ENV,
  SHA40_RE,
} from './archStewardTypes.js'

export const DEFAULT_MAX_STEWARD_ROUNDS = 2
const MAX_ANCESTOR_SCAN_COMMITS = 100

export interface VerifiedPriorReceipt {
  path: string
  receipt: ArchStewardReceipt
}

export interface PrepareStewardIncrementalOptions {
  root: string
  baseSha: string
  headSha: string
  outPath: string
  priorReceiptMode: string
  maxRounds: number
  hmacKeyFile?: string
  requireRootOwner: boolean
  readOnly: boolean
  env?: NodeJS.ProcessEnv
}

export interface PrepareStewardIncrementalResult {
  roundIndex: number
  completedVetos: number
  maxRounds: number
  priorReceiptPath?: string
  priorHeadSha?: string
  incrementalPromptSection: string
}

function tryGitTrim(root: string, args: string[]): string {
  try {
    return runGit(root, args).trim()
  } catch {
    return ''
  }
}

export function isGitAncestor(root: string, ancestorSha: string, descendantSha: string): boolean {
  try {
    runGit(root, ['merge-base', '--is-ancestor', ancestorSha, descendantSha])
    return true
  } catch {
    return false
  }
}

export function priorCoversBase(
  root: string,
  priorBaseSha: string,
  currentBaseSha: string,
): boolean {
  const p = priorBaseSha.trim().toLowerCase()
  const c = currentBaseSha.trim().toLowerCase()
  return SHA40_RE.test(p) && SHA40_RE.test(c) && (p === c || isGitAncestor(root, p, c))
}

function readVerifiedReceiptFile(opts: {
  filePath: string
  root: string
  hmacKey?: string
  requireHmac: boolean
  requireRootOwner: boolean
}): VerifiedPriorReceipt {
  const abs = path.resolve(opts.filePath)
  const lookup = findStewardReceiptForCommit({
    root: opts.root,
    headSha: '0'.repeat(40),
    explicitReceiptPath: abs,
    requireRootOwner: opts.requireRootOwner,
    hmacKey: opts.hmacKey,
    allowUntrustedRepoReceipt: false,
  })
  if (!lookup.found || lookup.error || !lookup.raw || typeof lookup.raw !== 'object') {
    throw new Error(`receipt rejected (${abs}): ${lookup.error ?? 'not found'}`)
  }
  const raw = lookup.raw as Record<string, unknown>
  if (raw.schemaVersion !== ARCH_STEWARD_RECEIPT_SCHEMA_VERSION || raw.dryRun === true) {
    throw new Error(`receipt must be a production receipt: ${abs}`)
  }
  const head = typeof raw.headSha === 'string' ? raw.headSha.trim().toLowerCase() : ''
  const base = typeof raw.baseSha === 'string' ? raw.baseSha.trim().toLowerCase() : ''
  if (!SHA40_RE.test(head) || !SHA40_RE.test(base)) {
    throw new Error(`receipt has invalid headSha/baseSha: ${abs}`)
  }
  const ver = verifyArchStewardReceipt(raw, {
    headSha: head,
    baseSha: base,
    hmacKey: opts.hmacKey,
    requireHmac: opts.requireHmac,
    rootFileIntegrity: Boolean(lookup.rootOwnerVerified),
  })
  const nonVetoViolations =
    raw.verdict === 'veto'
      ? ver.violations.filter((v) => v.code !== 'STEWARD-HARD-VETO')
      : ver.violations
  if (nonVetoViolations.length > 0 || (raw.verdict === 'approve' && !ver.ok)) {
    throw new Error(
      `receipt failed integrity verification (${abs}): ${nonVetoViolations.map((v) => `${v.code}: ${v.message}`).join('; ')}`,
    )
  }
  return { path: abs, receipt: raw as unknown as ArchStewardReceipt }
}

function assertNotAlreadyVetoed(opts: {
  root: string
  headSha: string
  outPath: string
  receiptDir: string
  hmacKey?: string
  requireHmac: boolean
  requireRootOwner: boolean
}): void {
  const headLower = opts.headSha.toLowerCase()
  const candidates = new Set([
    path.resolve(opts.outPath),
    path.join(opts.receiptDir, `${headLower}.json`),
  ])
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    let verified: VerifiedPriorReceipt
    try {
      verified = readVerifiedReceiptFile({
        filePath,
        root: opts.root,
        hmacKey: opts.hmacKey,
        requireHmac: opts.requireHmac,
        requireRootOwner: opts.requireRootOwner,
      })
    } catch (err) {
      if (opts.requireRootOwner) {
        throw new Error(
          `STEWARD-HARD-VETO: existing receipt at ${filePath} failed integrity check (${(err as Error).message})`,
        )
      }
      continue
    }
    if (
      verified.receipt.headSha.toLowerCase() === headLower &&
      verified.receipt.verdict === 'veto'
    ) {
      throw new Error(
        `STEWARD-HARD-VETO: commit ${headLower.slice(0, 12)} already has a verified local veto receipt (${verified.path}); resolve blockers in a new commit`,
      )
    }
  }
}

export function verifyPriorVetoReceipt(opts: {
  filePath: string
  root: string
  expectedBaseSha: string
  currentHeadSha: string
  hmacKey?: string
  requireHmac: boolean
  requireRootOwner: boolean
}): VerifiedPriorReceipt {
  const verified = readVerifiedReceiptFile(opts)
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
  if (
    !isGitAncestor(opts.root, priorHead, currentHead) ||
    isGitAncestor(opts.root, priorHead, opts.expectedBaseSha)
  ) {
    throw new Error(
      `STEWARD-PRIOR-LINEAGE-MISMATCH: prior receipt ${priorHead.slice(0, 12)} is not an unmerged ancestor of ${currentHead.slice(0, 12)} (1+1 incremental freeze requires stacked commits)`,
    )
  }
  return verified
}

function findAncestorVetoReceipts(opts: {
  root: string
  baseSha: string
  headSha: string
  receiptDir: string
  hmacKey?: string
  requireHmac: boolean
  requireRootOwner: boolean
}): VerifiedPriorReceipt[] {
  if (!existsSync(opts.receiptDir)) return []
  const baseLower = opts.baseSha.toLowerCase()
  const headLower = opts.headSha.toLowerCase()
  const revList = tryGitTrim(opts.root, [
    'rev-list',
    `--max-count=${MAX_ANCESTOR_SCAN_COMMITS}`,
    `${baseLower}..${headLower}`,
  ])
  if (!revList) return []

  const vetos: VerifiedPriorReceipt[] = []
  for (const shaRaw of revList.split('\n')) {
    const sha = shaRaw.trim().toLowerCase()
    if (!SHA40_RE.test(sha) || sha === headLower || sha === baseLower) continue
    const filePath = path.join(opts.receiptDir, `${sha}.json`)
    if (!existsSync(filePath)) continue
    try {
      const verified = readVerifiedReceiptFile({
        filePath,
        root: opts.root,
        hmacKey: opts.hmacKey,
        requireHmac: opts.requireHmac,
        requireRootOwner: opts.requireRootOwner,
      })
      if (
        verified.receipt.headSha.toLowerCase() === sha &&
        verified.receipt.verdict === 'veto' &&
        priorCoversBase(opts.root, verified.receipt.baseSha, baseLower)
      ) {
        vetos.push(verified)
      }
    } catch {
      // Skip invalid or unrelated files during ancestor receipt scan
    }
  }
  return vetos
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
  const names = tryGitTrim(opts.root, ['diff', '--name-status', `${priorHead}..${opts.headSha}`])
  const incrStat =
    tryGitTrim(opts.root, ['diff', '--shortstat', `${priorHead}..${opts.headSha}`]) ||
    '0 files changed'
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
  return [
    '',
    `## 1+1 增量复核与范围冻结约束（Round ${opts.roundIndex} / 上限 ${opts.maxRounds}）`,
    `- 已校验上轮否决回执：\`priorHeadSha=${priorHead}\`（\`verdict=veto\`，时间 \`${receipt.usageEvidence.timestamp}\`）`,
    `- 本轮增量提交范围：\`git diff ${priorHead}..${opts.headSha}\`（${incrStat}）`,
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
  const env = opts.env ?? process.env
  const receiptDir = path.dirname(path.resolve(opts.outPath))
  const hmacState = resolveStewardHmacKeyState({
    hmacKeyEnv: DEFAULT_STEWARD_HMAC_KEY_ENV,
    hmacKeyFile: opts.hmacKeyFile,
    requireRootOwner: opts.requireRootOwner,
    allowHostDefault: true,
    root: opts.root,
    explicitReceiptPath: opts.outPath,
    env,
  })
  const requireHmac = hmacState.requireHmac || env.OC_STEWARD_REQUIRE_HMAC === '1'
  if (!opts.readOnly) {
    assertNotAlreadyVetoed({
      root: opts.root,
      headSha: opts.headSha,
      outPath: opts.outPath,
      receiptDir,
      hmacKey: hmacState.hmacKey,
      requireHmac,
      requireRootOwner: opts.requireRootOwner,
    })
  }

  const mode = opts.priorReceiptMode.trim()
  const explicitPrior =
    mode && mode !== 'auto' && mode !== 'none'
      ? verifyPriorVetoReceipt({
          filePath: mode,
          root: opts.root,
          expectedBaseSha: opts.baseSha,
          currentHeadSha: opts.headSha,
          hmacKey: hmacState.hmacKey,
          requireHmac,
          requireRootOwner: opts.requireRootOwner,
        })
      : undefined

  const ancestorVetos = findAncestorVetoReceipts({
    root: opts.root,
    baseSha: opts.baseSha,
    headSha: opts.headSha,
    receiptDir,
    hmacKey: hmacState.hmacKey,
    requireHmac,
    requireRootOwner: opts.requireRootOwner,
  })
  const vetoDigests = new Set<string>(
    ancestorVetos.map((v) => v.receipt.receiptDigest || `sha:${v.receipt.headSha.toLowerCase()}`),
  )
  if (explicitPrior) {
    vetoDigests.add(
      explicitPrior.receipt.receiptDigest || `sha:${explicitPrior.receipt.headSha.toLowerCase()}`,
    )
  }
  const completedVetos = vetoDigests.size
  const roundIndex = completedVetos + 1

  if (!opts.readOnly && roundIndex > opts.maxRounds) {
    throw new Error(
      `STEWARD-ROUND-LIMIT-EXCEEDED: ancestry ${opts.baseSha.slice(0, 12)}..${opts.headSha.slice(0, 12)} already has ${completedVetos}/${opts.maxRounds} veto rounds. Hard 1+1 cap halts endless drift; split PR or escalate for human adjudication.`,
    )
  }

  const detectedPrior = ancestorVetos.find((v) => v.receipt.blockers.length > 0)
  if (mode === 'none' && detectedPrior) {
    throw new Error(
      `STEWARD-PRIOR-REQUIRED: ancestry already has a prior veto receipt (${detectedPrior.receipt.headSha.slice(0, 12)}); --prior-receipt none is forbidden on follow-up rounds`,
    )
  }
  const prior = explicitPrior ?? (mode === 'none' ? undefined : detectedPrior)
  const incrementalPromptSection = prior
    ? buildIncrementalPromptSection({
        root: opts.root,
        baseSha: opts.baseSha,
        headSha: opts.headSha,
        roundIndex,
        maxRounds: opts.maxRounds,
        prior,
      })
    : ''
  return {
    roundIndex,
    completedVetos,
    maxRounds: opts.maxRounds,
    priorReceiptPath: prior?.path,
    priorHeadSha: prior?.receipt.headSha,
    incrementalPromptSection,
  }
}

const BOOL_FLAGS = new Set(['read-only', 'unsafe-test-skip-owner'])

function runCli(argv: string[]): number {
  if (argv[0] !== 'prepare') {
    console.error(`[arch-steward-incremental] unknown subcommand: ${argv[0] ?? '(none)'}`)
    return 2
  }
  const flags: Record<string, string | boolean> = {}
  for (let i = 1; i < argv.length; i++) {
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
  const str = (k: string, fb = '') => (typeof flags[k] === 'string' ? (flags[k] as string) : fb)
  const opt = (k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined)
  const maxRaw = opt('max-rounds')
  const res = prepareStewardIncrementalContext({
    root: str('root'),
    baseSha: str('base-sha'),
    headSha: str('head-sha'),
    outPath: str('out-path'),
    priorReceiptMode: str('prior-receipt', 'auto'),
    maxRounds: maxRaw ? Number.parseInt(maxRaw, 10) : DEFAULT_MAX_STEWARD_ROUNDS,
    hmacKeyFile: opt('hmac-key-file'),
    requireRootOwner: flags['unsafe-test-skip-owner'] !== true,
    readOnly: flags['read-only'] === true,
  })
  process.stdout.write(`${JSON.stringify(res)}\n`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exit(runCli(process.argv.slice(2)))
  } catch (err) {
    const msg = (err as Error).message
    console.error(`[arch-steward-incremental] ${msg}`)
    const isPolicy =
      msg.startsWith('STEWARD-ROUND-LIMIT-EXCEEDED:') || msg.startsWith('STEWARD-HARD-VETO:')
    process.exit(isPolicy ? 1 : 2)
  }
}
