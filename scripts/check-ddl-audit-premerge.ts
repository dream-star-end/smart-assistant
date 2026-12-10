#!/usr/bin/env tsx
/**
 * Pre-Merge DDL Automatic Audit Gate (`OCV5-1193`).
 *
 * Shifts non-whitelist / destructive PostgreSQL `migrations/*.sql` automatic audit
 * BEFORE merging into the single trunk (`feat/v5-aurora-rewrite`), wired into:
 *   1. `npm run check:governance:fast` (`RAW_CORE_GATES` in `scripts/run-governance-fast.ts`)
 *   2. `.githooks/pre-push`
 *   3. `npm run check:v5:fast` (`scripts/select-gates.ts`)
 *
 * Fast path (<30ms):
 *   - When neither committed `<base>...<head>` diff nor working-tree/index status (when `--head`
 *     is default `HEAD`) touches any auto-executed `migrations/*.sql`, exits `0` immediately
 *     and silently with zero external process overhead.
 *
 * Host Governor & CI / Offline Compatibility:
 *   - Resolves `govBin = OC_V5_GOVERNOR_BIN || "${OC_GOVERNOR_ROOT || '/opt/openclaude/harness-gate'}/bin/oc-governor"`.
 *   - When `govBin` is absent/non-executable:
 *       * Fails closed (exit `1`) if `OC_V5_PREMERGE_DDL_AUDIT_ENFORCE=1` or custom
 *         `OC_V5_GOVERNOR_BIN` / `OC_GOVERNOR_ROOT` was explicitly configured.
 *       * Otherwise (e.g. GitHub Actions `ubuntu-latest` runner), logs a single informational
 *         skip line and exits `0` (static `check-pg-migration-safety` remains active).
 *   - Blocks uncommitted non-whitelist `migrations/*.sql` edits (must commit first so content-bound
 *     `fileDigests` blast vouchers can be minted), and delegates committed changes to
 *     `oc-governor premerge-ddl-audit` (1+1 bounded convergence + content-digest voucher reuse).
 */
import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_TARGET_BRANCH = 'feat/v5-aurora-rewrite'
const DEFAULT_GOVERNOR_ROOT = '/opt/openclaude/harness-gate'
const SHA40_RE = /^[0-9a-f]{40}$/i

const AUTO_MIGRATION_DIR_RE = /(?:^|\/)migrations\//i
const NON_AUTO_SQL_DIR_RE = /(?:^|\/)(?:rollbacks|manual|compensations|deferred|__tests__)\//i
const SQL_TEST_FILE_RE = /(?:\.test|\.spec)\./i

export interface DdlAuditPremergeCliOptions {
  base?: string
  head: string
  explicitNonHead: boolean
  root: string
  branch?: string
  targetBranch: string
  ticket?: string
  convergenceKey?: string
  help?: boolean
}

export interface DdlAuditBlocker {
  id?: string
  file?: string
  issue?: string
  fix?: string
  summary?: string
  remediation?: string
}

export interface PremergeGovernorPayload {
  ok?: boolean
  status?: string
  code?: string
  branch?: string
  targetBranch?: string
  sha?: string
  baseSha?: string
  approvalId?: string
  voucherId?: string
  voucherAutoDiscovered?: boolean
  auditRound?: number
  maxAuditRounds?: number
  cachedRound1?: boolean
  convergenceId?: string
  model?: string
  summary?: string
  reason?: string
  message?: string
  semanticReason?: string
  blockers?: DdlAuditBlocker[]
  ddlFiles?: string[]
}

export interface DdlAuditPremergeResult {
  exitCode: number
  fastSkipped: boolean
  governorSkipped?: boolean
  committedDdlFiles: string[]
  dirtyDdlFiles: string[]
  headSha?: string
  resolvedBase?: string
  payload?: PremergeGovernorPayload
}

export function normalizeRelPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').trim()
}

/**
 * Exact parity with `packages/commercial/src/db/migrate.ts` and
 * `is_auto_executed_sql_migration` in `scripts/harness-gate/oc-governor.sh`.
 */
export function isAutoExecutedSqlMigration(filePath: string): boolean {
  const s = normalizeRelPath(filePath)
  if (!s) return false
  if (NON_AUTO_SQL_DIR_RE.test(s) || SQL_TEST_FILE_RE.test(s)) return false
  return AUTO_MIGRATION_DIR_RE.test(s) && s.toLowerCase().endsWith('.sql')
}

export function parseDdlAuditPremergeArgs(
  argv: readonly string[],
  defaultRoot = REPO_ROOT,
): DdlAuditPremergeCliOptions {
  let base: string | undefined
  let head = 'HEAD'
  let explicitNonHead = false
  let root = defaultRoot
  let branch: string | undefined
  let targetBranch = DEFAULT_TARGET_BRANCH
  let ticket: string | undefined
  let convergenceKey: string | undefined
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--base') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--base requires a git ref')
      base = v.trim()
    } else if (arg === '--head') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--head requires a git ref')
      head = v.trim()
      explicitNonHead = head !== 'HEAD'
    } else if (arg === '--root') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--root requires a repository directory')
      root = path.resolve(v.trim())
    } else if (arg === '--branch') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--branch requires a branch name')
      branch = v.trim()
    } else if (arg === '--target-branch') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--target-branch requires a trunk branch name')
      targetBranch = v.trim()
    } else if (arg === '--ticket') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--ticket requires a ticket ID')
      ticket = v.trim()
    } else if (arg === '--convergence-key') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--convergence-key requires a key value')
      convergenceKey = v.trim()
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  return {
    base,
    head,
    explicitNonHead,
    root,
    branch,
    targetBranch,
    ticket,
    convergenceKey,
    help,
  }
}

export function parseGitNameStatusZ(raw: string): string[] {
  const tokens = raw.split('\0')
  const paths: string[] = []
  let i = 0
  while (i < tokens.length) {
    const status = tokens[i++] ?? ''
    if (!status) continue
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i++] ?? ''
      const newPath = tokens[i++] ?? ''
      if (oldPath) paths.push(oldPath)
      if (newPath) paths.push(newPath)
    } else {
      const filePath = tokens[i++] ?? ''
      if (filePath) paths.push(filePath)
    }
  }
  return paths
}

export function parseGitStatusPorcelainZ(raw: string): string[] {
  const parts = raw.split('\0')
  const paths: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i]
    if (!rec || rec.length < 4) continue
    const x = rec[0]!
    const y = rec[1]!
    const primary = rec.slice(3)
    if (primary) paths.push(primary)
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const orig = parts[++i]
      if (orig) paths.push(orig)
    }
  }
  return paths
}

function runGitSync(root: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  return spawnSync('git', ['-C', root, '-c', 'safe.directory=*', ...args], {
    encoding: 'utf8',
    env,
    maxBuffer: 16 * 1024 * 1024,
  })
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false
    const st = statSync(filePath)
    if (!st.isFile()) return false
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function parseLastJsonObjectLine(raw: string): PremergeGovernorPayload | undefined {
  if (!raw || !raw.trim()) return undefined
  const lines = raw.trim().split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as PremergeGovernorPayload
      }
    } catch {
      // ignore non-JSON line
    }
  }
  return undefined
}

export function collectChangedDdlMigrations(
  opts: Pick<DdlAuditPremergeCliOptions, 'root' | 'base' | 'head' | 'explicitNonHead' | 'targetBranch'>,
  env: NodeJS.ProcessEnv = process.env,
): {
  headSha: string
  resolvedBase: string
  committedDdlFiles: string[]
  dirtyDdlFiles: string[]
} {
  const headRes = runGitSync(opts.root, ['rev-parse', '--verify', `${opts.head}^{commit}`], env)
  const headSha = headRes.status === 0 ? headRes.stdout.trim() : ''
  if (!SHA40_RE.test(headSha)) {
    throw new Error(`unable to resolve --head commit '${opts.head}' in ${opts.root}`)
  }

  let resolvedBase = ''
  if (opts.base) {
    const baseRes = runGitSync(opts.root, ['rev-parse', '--verify', `${opts.base}^{commit}`], env)
    const baseSha = baseRes.status === 0 ? baseRes.stdout.trim() : ''
    if (!SHA40_RE.test(baseSha)) {
      throw new Error(`unable to resolve --base commit '${opts.base}' in ${opts.root}`)
    }
    if (opts.base === 'HEAD' && baseSha === headSha) {
      const parentProbe = runGitSync(
        opts.root,
        ['rev-parse', '--verify', '--quiet', `${headSha}^^{commit}`],
        env,
      )
      resolvedBase = parentProbe.status === 0 ? baseSha : ''
    } else {
      resolvedBase = baseSha
    }
  } else {
    const originTarget = `origin/${opts.targetBranch.replace(/^(?:refs\/heads\/|origin\/)/, '')}`
    const originProbe = runGitSync(
      opts.root,
      ['rev-parse', '--verify', '--quiet', `${originTarget}^{commit}`],
      env,
    )
    if (originProbe.status === 0) {
      const mbRes = runGitSync(opts.root, ['merge-base', originTarget, headSha], env)
      const mbSha = mbRes.status === 0 ? mbRes.stdout.trim() : ''
      if (SHA40_RE.test(mbSha) && mbSha !== headSha) {
        resolvedBase = mbSha
      }
    }
    if (!resolvedBase) {
      const parentRes = runGitSync(
        opts.root,
        ['rev-parse', '--verify', '--quiet', `${headSha}^^{commit}`],
        env,
      )
      const parentSha = parentRes.status === 0 ? parentRes.stdout.trim() : ''
      if (SHA40_RE.test(parentSha)) {
        resolvedBase = parentSha
      }
    }
  }

  const diffArgs = resolvedBase
    ? ['diff', '-z', '--name-status', `${resolvedBase}...${headSha}`]
    : ['diff-tree', '--no-commit-id', '--root', '-r', '-z', '--name-status', headSha]
  const diffRes = runGitSync(opts.root, diffArgs, env)
  if (diffRes.status !== 0) {
    throw new Error(
      `git ${diffArgs[0]} failed in ${opts.root}: ${(diffRes.stderr || '').trim() || `exit ${diffRes.status}`}`,
    )
  }

  const committedAll = parseGitNameStatusZ(diffRes.stdout)
  const committedDdlFiles = [
    ...new Set(committedAll.map(normalizeRelPath).filter(isAutoExecutedSqlMigration)),
  ].sort()

  let dirtyDdlFiles: string[] = []
  if (!opts.explicitNonHead) {
    const statusRes = runGitSync(
      opts.root,
      ['--no-optional-locks', 'status', '-z', '--porcelain', '-uall'],
      env,
    )
    if (statusRes.status !== 0) {
      throw new Error(
        `git status failed in ${opts.root}: ${(statusRes.stderr || '').trim() || `exit ${statusRes.status}`}`,
      )
    }
    const dirtyAll = parseGitStatusPorcelainZ(statusRes.stdout)
    dirtyDdlFiles = [
      ...new Set(dirtyAll.map(normalizeRelPath).filter(isAutoExecutedSqlMigration)),
    ].sort()
  }

  return {
    headSha,
    resolvedBase,
    committedDdlFiles,
    dirtyDdlFiles,
  }
}

export function formatPremergeAuditFailure(params: {
  headSha: string
  branch: string
  targetBranch: string
  exitCode: number
  payload?: PremergeGovernorPayload
  rawStderr?: string
  rawStdout?: string
}): string {
  const { headSha, branch, targetBranch, exitCode, payload, rawStderr, rawStdout } = params
  const status = payload?.status || 'failed'
  const code = payload?.code || `EXIT_${exitCode}`
  const lines: string[] = [
    `✗ [ddl-audit-premerge] Pre-merge DDL automatic audit BLOCKED (status=${status}, code=${code}, sha=${headSha.slice(0, 12)}, branch=${branch} -> ${targetBranch})`,
  ]
  if (payload?.auditRound !== undefined || payload?.maxAuditRounds !== undefined) {
    const cachedNote = payload?.cachedRound1 ? ' (cached round 1 — SQL digests unchanged)' : ''
    lines.push(
      `  Audit Round   : ${payload?.auditRound ?? '?'}/${payload?.maxAuditRounds ?? 2}${cachedNote}`,
    )
  }
  if (payload?.convergenceId) {
    lines.push(`  Convergence ID: ${payload.convergenceId}`)
  }
  if (Array.isArray(payload?.ddlFiles) && payload.ddlFiles.length > 0) {
    lines.push(`  DDL Files     : ${payload.ddlFiles.join(', ')}`)
  }
  if (payload?.summary) {
    lines.push(`  Summary       : ${payload.summary}`)
  }
  const reasonText = payload?.reason || payload?.message || payload?.semanticReason
  if (reasonText) {
    lines.push(`  Reason        : ${reasonText}`)
  }
  if (Array.isArray(payload?.blockers) && payload.blockers.length > 0) {
    lines.push(`  Blockers (${payload.blockers.length}):`)
    for (let i = 0; i < payload.blockers.length; i++) {
      const b = payload.blockers[i] ?? {}
      const bid = typeof b.id === 'string' && b.id.trim() ? b.id.trim() : `B${i + 1}`
      const bfile = typeof b.file === 'string' && b.file.trim() ? b.file.trim() : '<migration.sql>'
      const bissue =
        typeof b.issue === 'string' && b.issue.trim()
          ? b.issue.trim()
          : typeof b.summary === 'string' && b.summary.trim()
            ? b.summary.trim()
            : 'unspecified DDL blocker'
      const bfix =
        typeof b.fix === 'string' && b.fix.trim()
          ? b.fix.trim()
          : typeof b.remediation === 'string' && b.remediation.trim()
            ? b.remediation.trim()
            : 'rewrite as Expand-Contract safe additive SQL or resolve reported risk'
      lines.push(`    [${bid}] ${bfile}: ${bissue} -> 修复要求: ${bfix}`)
    }
  } else if (!payload) {
    const fallback = (rawStderr || rawStdout || '').trim()
    if (fallback) {
      lines.push(`  Governor Output: ${fallback.split(/\r?\n/).slice(-8).join(' | ')}`)
    }
  }
  return lines.join('\n')
}

export function runDdlAuditPremerge(
  opts: DdlAuditPremergeCliOptions,
  io: {
    env?: NodeJS.ProcessEnv
    defaultGovernorRoot?: string
    log?: (line: string) => void
    error?: (line: string) => void
  } = {},
): DdlAuditPremergeResult {
  const env = io.env ?? process.env
  const log = io.log ?? ((line: string) => console.log(line))
  const error = io.error ?? ((line: string) => console.error(line))

  if (opts.help) {
    log(
      'Usage: tsx scripts/check-ddl-audit-premerge.ts [--base <git-ref>] [--head <git-ref, default HEAD>] [--root <repo-dir>] [--branch <branch>] [--target-branch <trunk, default feat/v5-aurora-rewrite>] [--ticket <OCV5-xxx>] [--convergence-key <key>]',
    )
    return {
      exitCode: 0,
      fastSkipped: true,
      committedDdlFiles: [],
      dirtyDdlFiles: [],
    }
  }

  const { headSha, resolvedBase, committedDdlFiles, dirtyDdlFiles } = collectChangedDdlMigrations(
    opts,
    env,
  )

  // Fast path (<30ms): 99% of daily changes touch no auto-executed migrations/*.sql.
  if (committedDdlFiles.length === 0 && dirtyDdlFiles.length === 0) {
    return {
      exitCode: 0,
      fastSkipped: true,
      committedDdlFiles,
      dirtyDdlFiles,
      headSha,
      resolvedBase,
    }
  }

  const rawGovRoot = env.OC_GOVERNOR_ROOT?.trim() || ''
  const rawGovBin = env.OC_V5_GOVERNOR_BIN?.trim() || ''
  const fallbackGovRoot =
    io.defaultGovernorRoot ||
    env.OC_V5_DEFAULT_GOVERNOR_ROOT_FOR_TEST?.trim() ||
    DEFAULT_GOVERNOR_ROOT
  const govRoot = rawGovRoot || fallbackGovRoot
  const govBin = rawGovBin || path.join(govRoot, 'bin/oc-governor')
  const strictEnforce =
    env.OC_V5_PREMERGE_DDL_AUDIT_ENFORCE === '1' || Boolean(rawGovBin) || Boolean(rawGovRoot)

  if (!isExecutableFile(govBin)) {
    if (strictEnforce) {
      error(
        `✗ [ddl-audit-premerge] FAIL-CLOSED: host harness-gate governor binary is missing or not executable: ${govBin}`,
      )
      return {
        exitCode: 1,
        fastSkipped: false,
        committedDdlFiles,
        dirtyDdlFiles,
        headSha,
        resolvedBase,
      }
    }
    log(
      '[ddl-audit-premerge] host harness-gate governor not installed here; skipping host LLM DDL audit (static check-pg-migration-safety remains active)',
    )
    return {
      exitCode: 0,
      fastSkipped: false,
      governorSkipped: true,
      committedDdlFiles,
      dirtyDdlFiles,
      headSha,
      resolvedBase,
    }
  }

  let branch = opts.branch?.trim() || ''
  if (!branch) {
    const sym = runGitSync(opts.root, ['symbolic-ref', '-q', '--short', 'HEAD'], env)
    branch = sym.status === 0 && sym.stdout.trim() ? sym.stdout.trim() : 'HEAD'
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    OC_GOVERNOR_ROOT: govRoot,
  }

  // Anti-bypass guard for uncommitted dirty migrations/*.sql in working tree / staging index.
  if (dirtyDdlFiles.length > 0) {
    const dirtyRes = spawnSync(
      govBin,
      ['check-blast-radius', '--branch', branch, '--repo-root', opts.root, '--files', ...dirtyDdlFiles],
      {
        cwd: opts.root,
        env: childEnv,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      },
    )
    const dirtyDoc =
      parseLastJsonObjectLine(dirtyRes.stdout || '') ??
      parseLastJsonObjectLine(dirtyRes.stderr || '')
    const dirtyRc = dirtyRes.status ?? 1
    if (dirtyRc !== 0 || (dirtyDoc && dirtyDoc.ok === false)) {
      const detail = dirtyDoc?.semanticReason || dirtyDoc?.message || dirtyDoc?.reason || ''
      error(
        '✗ [ddl-audit-premerge] 检测到未提交的非白名单 migrations/*.sql 变更，请先 git commit 固化迁移提交后再执行合前 DDL 自动审计（以便签发绑定精确内容摘要的放行凭证）',
      )
      error(`  Dirty DDL Files: ${dirtyDdlFiles.join(', ')}`)
      if (detail) error(`  Detail         : ${detail}`)
      return {
        exitCode: dirtyRc === 21 ? 21 : 1,
        fastSkipped: false,
        committedDdlFiles,
        dirtyDdlFiles,
        headSha,
        resolvedBase,
        payload: dirtyDoc,
      }
    }
    if (committedDdlFiles.length === 0) {
      log(
        `✓ [ddl-audit-premerge] auto_pass (uncommitted safe additive migrations on ${branch}): ${dirtyDdlFiles.join(', ')}`,
      )
      return {
        exitCode: 0,
        fastSkipped: false,
        committedDdlFiles,
        dirtyDdlFiles,
        headSha,
        resolvedBase,
        payload: dirtyDoc ?? { ok: true, status: 'auto_pass' },
      }
    }
  }

  const govArgs: string[] = [
    'premerge-ddl-audit',
    '--branch',
    branch,
    '--target-branch',
    opts.targetBranch,
    '--sha',
    headSha,
    ...(resolvedBase ? ['--base-ref', resolvedBase] : []),
    '--repo-root',
    opts.root,
    ...(opts.ticket ? ['--ticket', opts.ticket] : []),
    ...(opts.convergenceKey ? ['--convergence-key', opts.convergenceKey] : []),
  ]

  const auditRes = spawnSync(govBin, govArgs, {
    cwd: opts.root,
    env: childEnv,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const auditRc = auditRes.status ?? 1
  const stdoutPayload = parseLastJsonObjectLine(auditRes.stdout || '')
  const fallbackPayload = stdoutPayload ?? parseLastJsonObjectLine(auditRes.stderr || '')

  if (auditRc === 0 && stdoutPayload && stdoutPayload.ok === true) {
    const status = stdoutPayload.status || 'approved'
    if (status === 'auto_pass') {
      log(
        `✓ [ddl-audit-premerge] auto_pass (${headSha.slice(0, 12)} on ${branch}): all migrations/*.sql match safe additive whitelist`,
      )
    } else if (status === 'voucher_reused') {
      log(
        `✓ [ddl-audit-premerge] voucher_reused (${headSha.slice(0, 12)} on ${branch}): reused signed content voucher ${stdoutPayload.voucherId ?? 'n/a'}`,
      )
    } else {
      const roundLabel =
        stdoutPayload.auditRound !== undefined || stdoutPayload.maxAuditRounds !== undefined
          ? ` round=${stdoutPayload.auditRound ?? 1}/${stdoutPayload.maxAuditRounds ?? 2}`
          : ''
      const convLabel = stdoutPayload.convergenceId
        ? ` convergence=${stdoutPayload.convergenceId}`
        : ''
      const sumLabel = stdoutPayload.summary ? ` — ${stdoutPayload.summary}` : ''
      log(
        `✓ [ddl-audit-premerge] ${status} (${headSha.slice(0, 12)} on ${branch}): voucher=${stdoutPayload.voucherId ?? 'n/a'}${roundLabel}${convLabel}${sumLabel}`,
      )
    }
    return {
      exitCode: 0,
      fastSkipped: false,
      committedDdlFiles,
      dirtyDdlFiles,
      headSha,
      resolvedBase,
      payload: stdoutPayload,
    }
  }

  error(
    formatPremergeAuditFailure({
      headSha,
      branch,
      targetBranch: opts.targetBranch,
      exitCode: auditRc,
      payload: fallbackPayload,
      rawStderr: auditRes.stderr || '',
      rawStdout: auditRes.stdout || '',
    }),
  )
  return {
    exitCode: auditRc === 21 ? 21 : 1,
    fastSkipped: false,
    committedDdlFiles,
    dirtyDdlFiles,
    headSha,
    resolvedBase,
    payload: fallbackPayload,
  }
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false
  const entryPath = existsSync(process.argv[1])
    ? realpathSync(process.argv[1])
    : path.resolve(process.argv[1])
  return import.meta.url === pathToFileURL(entryPath).href
}

if (isDirectEntry()) {
  try {
    const parsed = parseDdlAuditPremergeArgs(process.argv.slice(2))
    const res = runDdlAuditPremerge(parsed)
    process.exit(res.exitCode)
  } catch (err) {
    console.error(`✗ [ddl-audit-premerge] FAIL-CLOSED: ${(err as Error).message}`)
    process.exit(1)
  }
}
