#!/usr/bin/env tsx
/**
 * Pre-Merge Mechanical Destructive-DDL Check (`OCV5-1193` -> `OCV5-1194` pure mechanical mode).
 *
 * Delegates PostgreSQL `migrations/*.sql` checks to host `oc-governor premerge-ddl-audit`,
 * which by default runs a 100% deterministic destructive-DDL blacklist (ZERO LLM calls!).
 * Legacy LLM auto-audit is removed from default blocking paths and only runs if explicitly
 * opted in via `OC_V5_ENABLE_LLM_DDL_AUDIT=1`.
 *
 * Fast path (<30ms):
 *   - When neither committed `<base>...<head>` diff nor working-tree/index status (when `--head`
 *     is default `HEAD`) touches any auto-executed `migrations/*.sql`, exits `0` immediately
 *     and silently with zero external process overhead.
 *
 * Host Governor & CI / Offline Compatibility:
 *   - Resolves `govBin = OC_V5_GOVERNOR_BIN || "${OC_GOVERNOR_ROOT || '/opt/openclaude/harness-gate'}/bin/oc-governor"`.
 *   - When `govBin` is absent/non-executable:
 *       * Fails closed (exit `1`) if `OC_V5_PREMERGE_DDL_AUDIT_ENFORCE=1`, if custom
 *         `OC_V5_GOVERNOR_BIN` / `OC_GOVERNOR_ROOT` was configured, if `govRoot` directory
 *         already exists on disk (broken control-plane installation), or if running on a
 *         known governed host (`v3-dev-sg`, `kl-mirror`, `ser135234097086`).
 *       * Only skips (exit `0`) on external CI/offline runners where `govRoot` is completely
 *         uninstalled (static `check-pg-migration-safety` remains active).
 *   - Inspects BOTH working-tree disk bytes AND Git staging index (`:path`) for uncommitted
 *     `migrations/*.sql`, blocking any destructive DDL or uncommitted rewrite/deletion of
 *     already-committed migrations.
 *   - Never degrades missing trunk comparison base to `HEAD^` on multi-commit repositories.
 */
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  existsSync,
  constants as fsConstants,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_TARGET_BRANCH = 'feat/v5-aurora-rewrite'
const DEFAULT_GOVERNOR_ROOT = '/opt/openclaude/harness-gate'
const GOVERNED_HOSTNAMES = new Set(['v3-dev-sg', 'kl-mirror', 'ser135234097086'])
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

function lexists(filePath: string): boolean {
  try {
    lstatSync(filePath)
    return true
  } catch {
    return false
  }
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

function isTrueRootCommitRepo(root: string, headSha: string, env: NodeJS.ProcessEnv): boolean {
  const parentProbe = runGitSync(
    root,
    ['rev-parse', '--verify', '--quiet', `${headSha}^^{commit}`],
    env,
  )
  if (parentProbe.status === 0) return false
  const shallowProbe = runGitSync(root, ['rev-parse', '--is-shallow-repository'], env)
  return shallowProbe.status === 0 && shallowProbe.stdout.trim() === 'false'
}

export function collectChangedDdlMigrations(
  opts: Pick<
    DdlAuditPremergeCliOptions,
    'root' | 'base' | 'head' | 'explicitNonHead' | 'targetBranch'
  >,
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
  const envBaseCandidate = [
    env.OC_V5_GOVERNANCE_BASE_REF?.trim(),
    env.GITHUB_EVENT_BEFORE?.trim(),
  ].find((v): v is string => Boolean(v) && !/^0+$/.test(v))
  const effectiveExplicitBase = opts.base || envBaseCandidate || ''

  if (effectiveExplicitBase) {
    const baseRes = runGitSync(
      opts.root,
      ['rev-parse', '--verify', `${effectiveExplicitBase}^{commit}`],
      env,
    )
    const baseSha = baseRes.status === 0 ? baseRes.stdout.trim() : ''
    if (!SHA40_RE.test(baseSha)) {
      throw new Error(`unable to resolve --base commit '${effectiveExplicitBase}' in ${opts.root}`)
    }
    if (
      effectiveExplicitBase === 'HEAD' &&
      baseSha === headSha &&
      isTrueRootCommitRepo(opts.root, headSha, env)
    ) {
      resolvedBase = ''
    } else if (baseSha === headSha) {
      resolvedBase = headSha
    } else {
      const mbRes = runGitSync(opts.root, ['merge-base', baseSha, headSha], env)
      const mbSha = mbRes.status === 0 ? mbRes.stdout.trim() : ''
      if (!SHA40_RE.test(mbSha)) {
        throw new Error(
          `unable to compute merge-base between '${effectiveExplicitBase}' (${baseSha}) and '${headSha}' in ${opts.root}`,
        )
      }
      resolvedBase = mbSha
    }
  } else {
    const cleanTarget = opts.targetBranch.replace(/^(?:refs\/heads\/|origin\/)/, '')
    let foundTrunkRef = ''
    for (const candidate of [`origin/${cleanTarget}`, `refs/heads/${cleanTarget}`]) {
      const probe = runGitSync(
        opts.root,
        ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`],
        env,
      )
      if (probe.status === 0) {
        foundTrunkRef = candidate
        break
      }
    }

    if (foundTrunkRef) {
      const mbRes = runGitSync(opts.root, ['merge-base', foundTrunkRef, headSha], env)
      const mbSha = mbRes.status === 0 ? mbRes.stdout.trim() : ''
      if (!SHA40_RE.test(mbSha)) {
        throw new Error(
          `unable to compute merge-base between '${foundTrunkRef}' and '${headSha}'; run 'git fetch origin ${cleanTarget}' or pass --base <ref>`,
        )
      }
      resolvedBase = mbSha
    } else if (isTrueRootCommitRepo(opts.root, headSha, env)) {
      resolvedBase = ''
    } else {
      throw new Error(
        `unable to resolve target trunk base '${cleanTarget}' (neither 'origin/${cleanTarget}' nor 'refs/heads/${cleanTarget}' exists); run 'git fetch origin ${cleanTarget}' or pass --base <ref>`,
      )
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
    hostname?: string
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

  const govRootAbs = path.resolve(govRoot)
  const govRootInOpt =
    govRoot === '/opt/openclaude' ||
    govRoot.startsWith('/opt/openclaude/') ||
    govRootAbs === '/opt/openclaude' ||
    govRootAbs.startsWith('/opt/openclaude/')
  const testCiHostname =
    !govRootInOpt &&
    Boolean(io.defaultGovernorRoot || env.OC_V5_DEFAULT_GOVERNOR_ROOT_FOR_TEST?.trim())
      ? env.OC_V5_TEST_HOSTNAME_FOR_CI_SKIP?.trim()
      : undefined
  const effHostname = (io.hostname?.trim() || testCiHostname || os.hostname()).trim()

  if (!isExecutableFile(govBin)) {
    const govRootExists = lexists(govRoot)
    const isGovernedHost = GOVERNED_HOSTNAMES.has(effHostname)
    if (strictEnforce || govRootExists || isGovernedHost) {
      const why = govRootExists
        ? `control-plane root exists (${govRoot}) but governor binary is missing or not executable: ${govBin}`
        : isGovernedHost
          ? `governed host '${effHostname}' requires harness-gate governor binary, which is missing or not executable: ${govBin}`
          : `host harness-gate governor binary is missing or not executable: ${govBin}`
      error(`✗ [ddl-audit-premerge] FAIL-CLOSED: ${why}`)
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
      '[ddl-audit-premerge] host harness-gate governor not installed here; skipping host mechanical DDL check (static check-pg-migration-safety remains active)',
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

  // Anti-bypass guard for uncommitted dirty migrations/*.sql: checks BOTH working-tree disk AND Git staging index (:path).
  if (dirtyDdlFiles.length > 0) {
    const failDirty = (
      detail: string,
      rc = 1,
      payload?: PremergeGovernorPayload,
    ): DdlAuditPremergeResult => {
      error(
        '✗ [ddl-audit-premerge] 检测到未提交的非白名单 migrations/*.sql 变更，请先 git commit 固化迁移提交后再执行合前 DDL 自动审计（以便签发绑定精确内容摘要的放行凭证）',
      )
      error(`  Dirty DDL Files: ${dirtyDdlFiles.join(', ')}`)
      if (detail) error(`  Detail         : ${detail}`)
      return {
        exitCode: rc === 21 ? 21 : 1,
        fastSkipped: false,
        committedDdlFiles,
        dirtyDdlFiles,
        headSha,
        resolvedBase,
        payload,
      }
    }

    const unmergedRes = runGitSync(
      opts.root,
      ['ls-files', '-u', '--', ...dirtyDdlFiles],
      env,
    )
    if (unmergedRes.status !== 0 || unmergedRes.stdout.trim() !== '') {
      return failDirty('检测到存在未解决合并冲突的 migrations/*.sql 索引条目')
    }

    for (const df of dirtyDdlFiles) {
      const existedInHead =
        runGitSync(opts.root, ['cat-file', '-e', `HEAD:${df}`], env).status === 0
      if (existedInHead) {
        return failDirty(
          `已提交迁移文件 ${df} 存在未固化的修改/删除/重命名，请先 git commit 后再执行基线前像审计`,
        )
      }
      const absDf = path.join(opts.root, df)
      if (!existsSync(absDf) || !statSync(absDf).isFile()) {
        return failDirty(`未提交的迁移文件缺失或已被删除/重命名: ${df}`)
      }
    }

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
      return failDirty(detail, dirtyRc, dirtyDoc)
    }

    // Also inspect staged Git index (:path) so a staged destructive SQL masked by a safe working-tree edit can never slip through!
    for (const df of dirtyDdlFiles) {
      const inIndexRes = runGitSync(opts.root, ['ls-files', '--error-unmatch', '--', df], env)
      const isInIndex = inIndexRes.status === 0
      if (inIndexRes.error) {
        return failDirty(`无法读取 Git 暂存区索引元数据 (${df}): ${inIndexRes.error.message}`)
      }
      if (isInIndex) {
        const idxShow = runGitSync(opts.root, ['show', `:${df}`], env)
        if (idxShow.status !== 0 || idxShow.error) {
          const errDetail =
            idxShow.error?.message ||
            (idxShow.stderr || '').trim() ||
            `git show :${df} exited with ${idxShow.status}`
          return failDirty(`无法完整读取已暂存的 Git 索引对象 (:${df}): ${errDetail}`)
        }
        const indexSql = idxShow.stdout
        const idxRes = spawnSync(
          govBin,
          [
            'check-blast-radius',
            '--branch',
            branch,
            '--repo-root',
            opts.root,
            '--sql',
            indexSql.trim() ? indexSql : '-- empty\n',
          ],
          {
            cwd: opts.root,
            env: childEnv,
            encoding: 'utf8',
            maxBuffer: 16 * 1024 * 1024,
          },
        )
        const idxDoc =
          parseLastJsonObjectLine(idxRes.stdout || '') ??
          parseLastJsonObjectLine(idxRes.stderr || '')
        const idxRc = idxRes.status ?? 1
        if (idxRc !== 0 || (idxDoc && idxDoc.ok === false)) {
          const detail =
            idxDoc?.semanticReason ||
            idxDoc?.message ||
            idxDoc?.reason ||
            `Git 暂存区索引 (:${df}) 包含非白名单 DDL`
          return failDirty(`Git 暂存区索引 (:${df}): ${detail}`, idxRc, idxDoc)
        }
        const diskSql = readFileSync(path.join(opts.root, df), 'utf8')
        if (indexSql !== diskSql) {
          log(
            `⚠ [ddl-audit-premerge] partial staging detected on ${df} (both index :${df} and working tree verified against safe additive whitelist)`,
          )
        }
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
        `✓ [ddl-audit-premerge] auto_pass (${headSha.slice(0, 12)} on ${branch}): all migrations/*.sql passed deterministic destructive-DDL check`,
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
