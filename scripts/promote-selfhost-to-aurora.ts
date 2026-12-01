#!/usr/bin/env tsx
/**
 * promote-selfhost-to-aurora.ts — 单一开发主干 → 商业主干安全自动晋级脚手架 (OCV5-964 / F5 / F7 / W-A)。
 *
 * 安全不变量(B4–B6 / F5 / F7 / W-A / W3):
 *   1. B4 + F5 商业侧严格业务白名单 + 动态融合目标分支 `.github/CODEOWNERS` 与 `arch/a0-protected-paths.json`:
 *      默认拒绝一切控制面/治理/脚本/工作流/文档/根配置;对允许的业务包内也显式排除治理豁免/基线/契约快照
 *      (`design-tokens-exempt.json`、`budgets.json`、`*-baseline.json`、`vite.config.ts`、`browser-tests/**`、
 *      `rest-contract-snapshot.json`、`tutorial-sync*.json*`、`flavor-rules.json`、冻结 4 位迁移/回滚、包配置)
 *      以及目标商业分支 CODEOWNERS 与 A0/A1 受保护清单中的每一条路径。
 *   2. B5 + W3 + W-A 真实三方 `(type, mode, oid)` 比对 + 严格 UTF-8 + 迁移不可变性:
 *      用 NUL 分隔 `git ls-tree -r -z` + `TextDecoder('utf-8', { fatal: true })` 严格解析(遇非 UTF-8 原始路径
 *      立即 fail-closed 拒绝),精确比对 `merge-base`、`from`、`to` 的 `(type, mode, oid)`。
 *   3. B6 + F7 严格目标绑定 + 排他新建 + 新 inode 原子替换:
 *      写盘前完成根/HEAD/仓库身份/干净态/防 symlink 全量预检;
 *      - `A`(新增):预检必须 `ENOENT`,写盘用 `O_CREAT | O_EXCL | O_NOFOLLOW` 排他新建(绝不截断 Git ignored 同名本地文件);
 *      - `M`(修改):预检校验现存文件 Git blob SHA-1 与 `toCommit` OID 严格一致,写同目录临时新文件
 *        (`O_CREAT | O_EXCL | O_NOFOLLOW` + `fchmod`)并原子 `rename()` 替换新 inode(绝不污染同 inode 硬链接)。
 *
 * 用法:
 *   npx tsx scripts/promote-selfhost-to-aurora.ts --from <ref> --to <ref> --plan [--json]
 *   npx tsx scripts/promote-selfhost-to-aurora.ts --from <ref> --to <ref> --apply --target-dir <dir> [--json]
 */

import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  extractMigrationPrefix,
  isLegacyMigrationVersion,
  isTimestampMigrationVersion,
} from '../packages/commercial/src/db/migrationOrder.js'

const SCRIPT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MIGRATIONS_PREFIX = 'packages/commercial/src/db/migrations/'
const ROLLBACKS_PREFIX = 'packages/commercial/src/db/rollbacks/'
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

export interface PathPolicyRule {
  pattern: string
  reason: string
}

/**
 * B4: 商业侧显式业务允许清单(默认拒绝一切不在清单内的控制面/治理/脚本/文档/根配置)。
 */
export const COMMERCIAL_PROMOTION_ALLOWLIST: readonly string[] = [
  'packages/protocol/**',
  'packages/kernel/**',
  'packages/storage/**',
  'packages/plugin-sdk/**',
  'packages/gateway/**',
  'packages/mcp-memory/**',
  'packages/web/**',
  'packages/web-react/**',
  'packages/cli/**',
  'packages/commercial/**',
  'packages/channels/**',
] as const

/**
 * B4 + F5: 允许业务包内必须显式排除的受控/治理豁免/基线/构建配置/历史冻结路径
 * (动态融合目标分支 `.github/CODEOWNERS` 与 `arch/a0-protected-paths.json` 之前即已硬拦)。
 */
export const COMMERCIAL_PROMOTION_DENYLIST: readonly PathPolicyRule[] = [
  {
    pattern: 'packages/web-react/tutorial-sync*.json*',
    reason: 'flavor-specific: tutorial sync snapshot must not be overwritten across flavors',
  },
  {
    pattern: 'packages/web-react/design-tokens-exempt.json',
    reason: 'commercial governance: design-tokens exemption list is protected',
  },
  {
    pattern: 'packages/web-react/budgets.json',
    reason: 'commercial governance: frontend bundle/UX budgets baseline is protected',
  },
  {
    pattern: 'packages/web-react/*-baseline.json',
    reason: 'commercial governance: frontend monotonic baseline file is protected',
  },
  {
    pattern: 'packages/web-react/design-tokens-counts.json',
    reason: 'commercial governance: frontend count ratchet baseline is protected',
  },
  {
    pattern: 'packages/web-react/vite.config.ts',
    reason: 'commercial governance: frontend build config is protected',
  },
  {
    pattern: 'packages/web-react/browser-tests/**',
    reason: 'commercial governance: frontend layout/VLM gate tests are protected',
  },
  {
    pattern: 'packages/protocol/rest-contract-snapshot.json',
    reason: 'commercial governance: REST contract snapshot is protected',
  },
  {
    pattern: 'packages/commercial/src/flavor/flavor-rules.json',
    reason: 'commercial redline: flavor identity rules are protected',
  },
  {
    pattern: 'packages/commercial/src/db/migrations/0*',
    reason: 'frozen legacy migration (0001..0399): must never be promoted from selfhost',
  },
  {
    pattern: 'packages/commercial/src/db/rollbacks/0*',
    reason: 'frozen legacy rollback (0001..0399): must never be promoted from selfhost',
  },
  {
    pattern: 'packages/*/package.json',
    reason: 'commercial governance: package manifest/scripts require manual commercial review',
  },
  {
    pattern: 'packages/*/tsconfig*.json',
    reason: 'commercial governance: package TypeScript config requires manual commercial review',
  },
] as const

export interface GitTreeEntry {
  mode: string
  type: string
  oid: string
}

export interface ThreeWayEntry {
  path: string
  base: GitTreeEntry | null
  from: GitTreeEntry | null
  to: GitTreeEntry | null
}

export interface PromotableEntry {
  status: 'A' | 'M' | 'D'
  path: string
  mode: '100644' | '100755' | null
  oid: string | null
  /** F7: 目标分支原有 blob OID(`A` 为 null,`M`/`D` 写删前须实测磁盘内容匹配此 OID)。 */
  expectedToOid: string | null
}

export interface PromotableMigrationEntry extends PromotableEntry {
  status: 'A'
  mode: '100644' | '100755'
  oid: string
  expectedToOid: null
  version: string
}

export interface ExcludedEntry {
  status: 'A' | 'M' | 'D'
  path: string
  pattern: string
  reason: string
}

export interface ConflictEntry {
  path: string
  code:
    | 'THREE_WAY_CONFLICT'
    | 'MIGRATION_IMMUTABLE_CONFLICT'
    | 'MIGRATION_DELETE_FORBIDDEN'
    | 'MIGRATION_PREFIX_COLLISION'
    | 'UNSUPPORTED_GIT_MODE'
    | 'INVALID_PATH'
    | 'CASE_COLLISION'
  reason: string
  base: GitTreeEntry | null
  from: GitTreeEntry | null
  to: GitTreeEntry | null
}

export interface PromotionPlan {
  fromRef: string
  toRef: string
  fromCommit: string
  toCommit: string
  mergeBase: string
  promotableBusinessFiles: PromotableEntry[]
  promotableMigrations: PromotableMigrationEntry[]
  excludedFiles: ExcludedEntry[]
  conflicts: ConflictEntry[]
  requiredMigrationsToAdd: string[]
}

export interface ApplyPromotionResult {
  targetDir: string
  plan: PromotionPlan
  appliedBusinessFiles: string[]
  appliedMigrations: string[]
  deletedFiles: string[]
  requiredMigrationsToAdd: string[]
}

export class PromotionSafetyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PromotionSafetyError'
  }
}

export class PromotionConflictError extends PromotionSafetyError {
  readonly conflicts: ConflictEntry[]
  constructor(conflicts: ConflictEntry[]) {
    super(
      `promotion aborted due to ${conflicts.length} conflict/immutability violation(s):\n  - ${conflicts.map((c) => `[${c.code}] ${c.path}: ${c.reason}`).join('\n  - ')}`,
    )
    this.name = 'PromotionConflictError'
    this.conflicts = conflicts
  }
}

/**
 * 将路径 glob 转为精确正则。支持 `**`(跨段)、`*`(单段)、`?`(单字符)与 `[...]` 字符类。
 */
export function globToRegExp(glob: string): RegExp {
  let out = ''
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!
    if (ch === '*' && glob[i + 1] === '*') {
      out += '.*'
      i += 1
      if (glob[i + 1] === '/') i += 1
    } else if (ch === '*') {
      out += '[^/]*'
    } else if (ch === '?') {
      out += '[^/]'
    } else if (ch === '[') {
      const close = glob.indexOf(']', i + 1)
      if (close !== -1) {
        out += glob.slice(i, close + 1)
        i = close
      } else {
        out += '\\['
      }
    } else {
      out += ch.replace(/[.+^${}()|\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${out}$`)
}

const COMPILED_ALLOWLIST = COMMERCIAL_PROMOTION_ALLOWLIST.map((pattern) => ({
  pattern,
  regex: globToRegExp(pattern),
}))

const COMPILED_STATIC_DENYLIST = COMMERCIAL_PROMOTION_DENYLIST.map((rule) => ({
  ...rule,
  regex: globToRegExp(rule.pattern),
}))

/**
 * F5: 解析目标商业分支 `.github/CODEOWNERS` 生成动态受保护路径规则。
 */
export function parseCodeownersProtectedRules(text: string): PathPolicyRule[] {
  const rules: PathPolicyRule[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    let pattern = parts[0]!.replace(/^\/+/, '')
    if (!pattern) continue
    if (pattern === '*') continue // 通配根兜底规则由业务白名单承载,不屏蔽所有文件
    if (pattern.endsWith('/')) {
      pattern = `${pattern}**`
    }
    rules.push({
      pattern,
      reason: `target commercial .github/CODEOWNERS protected path (${pattern})`,
    })
  }
  return rules
}

/**
 * F5: 解析目标商业分支 `arch/a0-protected-paths.json` 中全部 A0/A1 受保护路径与基线文件。
 */
export function parseA0ProtectedRules(raw: unknown): PathPolicyRule[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const doc = raw as {
    a0Categories?: Array<{ id?: string; paths?: unknown; gateGlobs?: unknown }>
    a1MonotonicSurfaces?: Record<string, unknown>
  }
  const rules: PathPolicyRule[] = []
  const pushPattern = (pat: unknown, source: string): void => {
    if (typeof pat !== 'string' || !pat.trim()) return
    const normalized = pat.trim().replace(/^\/+/, '')
    rules.push({
      pattern: normalized.endsWith('/') ? `${normalized}**` : normalized,
      reason: `target commercial arch/a0-protected-paths.json protected path (${source})`,
    })
  }

  if (Array.isArray(doc.a0Categories)) {
    for (const cat of doc.a0Categories) {
      const label = `a0:${cat.id ?? 'unknown'}`
      if (Array.isArray(cat.paths)) {
        for (const p of cat.paths) pushPattern(p, label)
      }
      if (Array.isArray(cat.gateGlobs)) {
        for (const g of cat.gateGlobs) pushPattern(g, label)
      }
    }
  }

  if (doc.a1MonotonicSurfaces && typeof doc.a1MonotonicSurfaces === 'object') {
    for (const [key, val] of Object.entries(doc.a1MonotonicSurfaces)) {
      if (typeof val === 'string') {
        pushPattern(val, `a1:${key}`)
      } else if (Array.isArray(val)) {
        for (const item of val) pushPattern(item, `a1:${key}`)
      }
    }
  }

  return rules
}

export function isCanonicalRelPath(filePath: string): boolean {
  if (!filePath || filePath.includes('\0') || filePath.includes('\\')) return false
  if (filePath.startsWith('/') || filePath.endsWith('/')) return false
  const parts = filePath.split('/')
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
}

export function isRegularGitMode(entry: GitTreeEntry | null): entry is GitTreeEntry & {
  mode: '100644' | '100755'
} {
  if (entry === null) return false
  return entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755')
}

export function sameTreeEntry(a: GitTreeEntry | null, b: GitTreeEntry | null): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return a.type === b.type && a.mode === b.mode && a.oid === b.oid
}

export function computeGitBlobSha1(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')
}

/**
 * B4 + F5 白名单 + 静态/动态受保护排除检查:
 *   - 命中静态 `COMMERCIAL_PROMOTION_DENYLIST` 或目标分支动态 CODEOWNERS/A0/A1 规则 → 拒绝
 *   - 不命中 `COMMERCIAL_PROMOTION_ALLOWLIST` → 默认拒绝并转人工审阅
 */
export function evaluatePromotionPolicy(
  filePath: string,
  extraDenylist: ReadonlyArray<PathPolicyRule> = [],
): PathPolicyRule | null {
  for (const rule of COMPILED_STATIC_DENYLIST) {
    if (rule.regex.test(filePath)) {
      return { pattern: rule.pattern, reason: rule.reason }
    }
  }
  for (const rule of extraDenylist) {
    if (globToRegExp(rule.pattern).test(filePath)) {
      return { pattern: rule.pattern, reason: rule.reason }
    }
  }
  const allowed = COMPILED_ALLOWLIST.some((rule) => rule.regex.test(filePath))
  if (!allowed) {
    return {
      pattern: '!<COMMERCIAL_PROMOTION_ALLOWLIST>',
      reason:
        'default-denied (outside commercial business allowlist): control-plane, CI, scripts, deploy, docs & governance files require manual commercial review',
    }
  }
  return null
}

function deriveStatus(base: GitTreeEntry | null, from: GitTreeEntry | null): 'A' | 'M' | 'D' {
  if (base === null && from !== null) return 'A'
  if (base !== null && from === null) return 'D'
  return 'M'
}

/**
 * 纯三方分类器(B4 + B5 + F5 + W3):
 */
export function classifyThreeWayEntries(
  entries: ReadonlyArray<ThreeWayEntry>,
  existingToTreePaths: ReadonlySet<string> = new Set(),
  extraDenylist: ReadonlyArray<PathPolicyRule> = [],
): {
  promotableBusinessFiles: PromotableEntry[]
  promotableMigrations: PromotableMigrationEntry[]
  excludedFiles: ExcludedEntry[]
  conflicts: ConflictEntry[]
  requiredMigrationsToAdd: string[]
} {
  const promotableBusinessFiles: PromotableEntry[] = []
  const promotableMigrations: PromotableMigrationEntry[] = []
  const excludedFiles: ExcludedEntry[] = []
  const conflicts: ConflictEntry[] = []

  const existingMigrationPrefixes = new Map<string, string>()
  for (const p of existingToTreePaths) {
    if (p.startsWith(MIGRATIONS_PREFIX) && p.endsWith('.sql')) {
      const version = path.posix.basename(p, '.sql')
      if (isTimestampMigrationVersion(version)) {
        existingMigrationPrefixes.set(extractMigrationPrefix(version), version)
      }
    }
  }

  const lowerToCanonical = new Map<string, string>()
  for (const p of existingToTreePaths) {
    lowerToCanonical.set(p.toLowerCase(), p)
  }

  for (const entry of entries) {
    const filePath = entry.path
    const status = deriveStatus(entry.base, entry.from)

    if (!isCanonicalRelPath(filePath)) {
      conflicts.push({
        path: filePath,
        code: 'INVALID_PATH',
        reason: `non-canonical or unsafe relative path: ${JSON.stringify(filePath)}`,
        base: entry.base,
        from: entry.from,
        to: entry.to,
      })
      continue
    }

    if (sameTreeEntry(entry.from, entry.to)) continue

    // B4 + F5: 白名单准入 + 静态与目标商业动态受控排除
    const denied = evaluatePromotionPolicy(filePath, extraDenylist)
    if (denied) {
      excludedFiles.push({
        status,
        path: filePath,
        pattern: denied.pattern,
        reason: denied.reason,
      })
      continue
    }

    const lower = filePath.toLowerCase()
    const existingCase = lowerToCanonical.get(lower)
    if (existingCase !== undefined && existingCase !== filePath) {
      conflicts.push({
        path: filePath,
        code: 'CASE_COLLISION',
        reason: `case-insensitive path collision with existing path ${existingCase}`,
        base: entry.base,
        from: entry.from,
        to: entry.to,
      })
      continue
    }
    lowerToCanonical.set(lower, filePath)

    // W3: 仅接受正规文件 100644/100755,硬拒绝 symlink(120000)、submodule(160000)等
    for (const [side, item] of [
      ['base', entry.base],
      ['from', entry.from],
      ['to', entry.to],
    ] as const) {
      if (item !== null && !isRegularGitMode(item)) {
        conflicts.push({
          path: filePath,
          code: 'UNSUPPORTED_GIT_MODE',
          reason: `unsupported git object on ${side}: mode=${item.mode} type=${item.type} (only regular blobs 100644/100755 are allowed)`,
          base: entry.base,
          from: entry.from,
          to: entry.to,
        })
        break
      }
    }
    if (conflicts.length > 0 && conflicts[conflicts.length - 1]!.path === filePath) {
      continue
    }

    // B5: 迁移文件仅允许目标不存在的全新 14 位时间戳正规文件
    if (filePath.startsWith(MIGRATIONS_PREFIX) && filePath.endsWith('.sql')) {
      const version = path.posix.basename(filePath, '.sql')
      if (isLegacyMigrationVersion(version)) {
        excludedFiles.push({
          status,
          path: filePath,
          pattern: `${MIGRATIONS_PREFIX}[0-9]{4}_*.sql`,
          reason: 'frozen legacy 4-digit migration: only new 14-digit UTC timestamp migrations may be promoted',
        })
        continue
      }
      if (!isTimestampMigrationVersion(version)) {
        excludedFiles.push({
          status,
          path: filePath,
          pattern: `${MIGRATIONS_PREFIX}*.sql`,
          reason: `invalid migration filename \`${version}.sql\` (expected 20YYYYMMDDHHMMSS_<slug>.sql)`,
        })
        continue
      }
      if (entry.from === null) {
        conflicts.push({
          path: filePath,
          code: 'MIGRATION_DELETE_FORBIDDEN',
          reason: 'deleting a migration file during promotion is forbidden',
          base: entry.base,
          from: entry.from,
          to: entry.to,
        })
        continue
      }
      if (entry.to !== null || entry.base !== null) {
        conflicts.push({
          path: filePath,
          code: 'MIGRATION_IMMUTABLE_CONFLICT',
          reason:
            'published migration cannot be overwritten or modified across branches; create a new 14-digit timestamp migration instead',
          base: entry.base,
          from: entry.from,
          to: entry.to,
        })
        continue
      }
      const prefix = extractMigrationPrefix(version)
      const prevWithPrefix = existingMigrationPrefixes.get(prefix)
      if (prevWithPrefix !== undefined && prevWithPrefix !== version) {
        conflicts.push({
          path: filePath,
          code: 'MIGRATION_PREFIX_COLLISION',
          reason: `timestamp prefix ${prefix} collides with ${prevWithPrefix}`,
          base: entry.base,
          from: entry.from,
          to: entry.to,
        })
        continue
      }
      existingMigrationPrefixes.set(prefix, version)
      promotableMigrations.push({
        status: 'A',
        path: filePath,
        mode: entry.from.mode as '100644' | '100755',
        oid: entry.from.oid,
        expectedToOid: null,
        version,
      })
      continue
    }

    if (filePath.startsWith(ROLLBACKS_PREFIX) && filePath.endsWith('.sql')) {
      const base = path.posix.basename(filePath, '.sql')
      if (/^\d{4}_/.test(base)) {
        excludedFiles.push({
          status,
          path: filePath,
          pattern: `${ROLLBACKS_PREFIX}[0-9]{4}_*.sql`,
          reason: 'frozen legacy 4-digit rollback: must never be promoted from selfhost',
        })
        continue
      }
    }

    // B5: 真实三方分歧检测
    if (!sameTreeEntry(entry.base, entry.to)) {
      conflicts.push({
        path: filePath,
        code: 'THREE_WAY_CONFLICT',
        reason: `both branches diverged on ${filePath} since merge-base (base=${entry.base?.oid.slice(0, 9) ?? 'absent'}/${entry.base?.mode ?? '-'}, from=${entry.from?.oid.slice(0, 9) ?? 'absent'}/${entry.from?.mode ?? '-'}, to=${entry.to?.oid.slice(0, 9) ?? 'absent'}/${entry.to?.mode ?? '-'})`,
        base: entry.base,
        from: entry.from,
        to: entry.to,
      })
      continue
    }

    promotableBusinessFiles.push({
      status,
      path: filePath,
      mode: entry.from ? (entry.from.mode as '100644' | '100755') : null,
      oid: entry.from ? entry.from.oid : null,
      expectedToOid: entry.to ? entry.to.oid : null,
    })
  }

  promotableBusinessFiles.sort((a, b) => a.path.localeCompare(b.path))
  promotableMigrations.sort((a, b) => a.version.localeCompare(b.version))
  excludedFiles.sort((a, b) => a.path.localeCompare(b.path))
  conflicts.sort((a, b) => a.path.localeCompare(b.path))

  const requiredMigrationsToAdd = promotableMigrations.map((m) => m.version).sort()

  return {
    promotableBusinessFiles,
    promotableMigrations,
    excludedFiles,
    conflicts,
    requiredMigrationsToAdd,
  }
}

function gitText(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
}

function gitBuffer(cwd: string, args: string[]): Buffer {
  return execFileSync('git', args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  })
}

/**
 * W-A: 严格 UTF-8 解析 NUL 分隔的 `git ls-tree -r -z` 原始字节输出。
 * 遇到非法 UTF-8 字节序列直接抛 `PromotionSafetyError`(绝不静默转成 U+FFFD)。
 */
export function parseLsTreeNullSeparated(buf: Buffer): Map<string, GitTreeEntry> {
  const out = new Map<string, GitTreeEntry>()
  let offset = 0
  while (offset < buf.length) {
    const nul = buf.indexOf(0, offset)
    if (nul === -1) break
    const rawRecord = buf.subarray(offset, nul)
    offset = nul + 1
    if (rawRecord.length === 0) continue

    const tab = rawRecord.indexOf(0x09)
    if (tab === -1) {
      throw new PromotionSafetyError('malformed git ls-tree record (missing tab delimiter)')
    }
    const metaStr = rawRecord.subarray(0, tab).toString('ascii')
    const meta = metaStr.split(' ')
    if (meta.length !== 3) {
      throw new PromotionSafetyError(`malformed git ls-tree metadata: ${metaStr}`)
    }

    let filePath: string
    try {
      filePath = STRICT_UTF8_DECODER.decode(rawRecord.subarray(tab + 1))
    } catch {
      throw new PromotionSafetyError(
        'non-UTF-8 raw git path detected in ls-tree output; refusing lossy decoding',
      )
    }

    out.set(filePath, {
      mode: meta[0]!,
      type: meta[1]!,
      oid: meta[2]!,
    })
  }
  return out
}

export function readCommitTreeMap(cwd: string, commit: string): Map<string, GitTreeEntry> {
  return parseLsTreeNullSeparated(gitBuffer(cwd, ['ls-tree', '-r', '-z', commit]))
}

/**
 * F5: 从目标商业提交 `toCommit` 动态加载 `.github/CODEOWNERS` 与 `arch/a0-protected-paths.json`
 * 生成目标权威保护规则(避免硬编码遗漏包内治理豁免、基线与受保护核心文件)。
 */
function loadTargetGovernanceRules(
  repoDir: string,
  toTree: ReadonlyMap<string, GitTreeEntry>,
): PathPolicyRule[] {
  const rules: PathPolicyRule[] = []
  const codeowners = toTree.get('.github/CODEOWNERS')
  if (codeowners && isRegularGitMode(codeowners)) {
    const content = gitBuffer(repoDir, ['cat-file', 'blob', codeowners.oid]).toString('utf8')
    rules.push(...parseCodeownersProtectedRules(content))
  }
  const a0Manifest = toTree.get('arch/a0-protected-paths.json')
  if (a0Manifest && isRegularGitMode(a0Manifest)) {
    const content = gitBuffer(repoDir, ['cat-file', 'blob', a0Manifest.oid]).toString('utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch (err) {
      throw new PromotionSafetyError(
        `target commercial arch/a0-protected-paths.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    rules.push(...parseA0ProtectedRules(parsed))
  }
  return rules
}

/** 计算从 `fromRef` 晋级到 `toRef` 的只读三方计划。 */
export function buildPromotionPlan(opts: {
  repoDir: string
  fromRef: string
  toRef: string
}): PromotionPlan {
  const { repoDir, fromRef, toRef } = opts
  const fromCommit = gitText(repoDir, ['rev-parse', '--verify', `${fromRef}^{commit}`]).trim()
  const toCommit = gitText(repoDir, ['rev-parse', '--verify', `${toRef}^{commit}`]).trim()
  const mergeBase = gitText(repoDir, ['merge-base', toCommit, fromCommit]).trim()

  const baseTree = readCommitTreeMap(repoDir, mergeBase)
  const fromTree = readCommitTreeMap(repoDir, fromCommit)
  const toTree = readCommitTreeMap(repoDir, toCommit)
  const targetGovernanceRules = loadTargetGovernanceRules(repoDir, toTree)

  const candidatePaths = new Set<string>()
  for (const p of baseTree.keys()) candidatePaths.add(p)
  for (const p of fromTree.keys()) candidatePaths.add(p)

  const changedEntries: ThreeWayEntry[] = []
  for (const p of candidatePaths) {
    const base = baseTree.get(p) ?? null
    const from = fromTree.get(p) ?? null
    if (sameTreeEntry(base, from)) continue
    changedEntries.push({
      path: p,
      base,
      from,
      to: toTree.get(p) ?? null,
    })
  }

  const classified = classifyThreeWayEntries(
    changedEntries,
    new Set(toTree.keys()),
    targetGovernanceRules,
  )
  return {
    fromRef,
    toRef,
    fromCommit,
    toCommit,
    mergeBase,
    ...classified,
  }
}

function readRegularFileNoFollow(filePath: string): Buffer {
  const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  try {
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * B6 + F7: 第一笔写盘前完成全量目标工作树与路径安全预检:
 *   - 根相等、HEAD === toCommit、同仓库根提交、工作树干净;
 *   - 逐级父目录与叶子无符号链接;
 *   - `A`(新增)必须 `ENOENT`(绝不覆盖已存在的 Git ignored 同名文件!);
 *   - `M`/`D` 必须为普通文件且磁盘内容 Git blob SHA-1 严格匹配 `expectedToOid`!
 */
function assertTargetWorktreeAndPathsSafe(
  repoDir: string,
  targetDir: string,
  plan: PromotionPlan,
  allPromotable: ReadonlyArray<PromotableEntry>,
  targetGovernanceRules: ReadonlyArray<PathPolicyRule>,
): string {
  if (!existsSync(targetDir)) {
    throw new PromotionSafetyError(`target directory does not exist: ${targetDir}`)
  }
  const targetStat = lstatSync(targetDir)
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    throw new PromotionSafetyError(`target directory must be a real directory, not a symlink: ${targetDir}`)
  }
  const realTarget = realpathSync(targetDir)

  let toplevelRaw: string
  try {
    toplevelRaw = gitText(realTarget, ['rev-parse', '--show-toplevel']).trim()
  } catch {
    throw new PromotionSafetyError(`target directory is not inside a git worktree: ${realTarget}`)
  }
  const realToplevel = realpathSync(toplevelRaw)
  if (realTarget !== realToplevel) {
    throw new PromotionSafetyError(
      `--target-dir must be the git worktree root (${realToplevel}), refusing subdirectory ${realTarget}`,
    )
  }

  const targetHead = gitText(realTarget, ['rev-parse', '--verify', 'HEAD']).trim()
  if (targetHead !== plan.toCommit) {
    throw new PromotionSafetyError(
      `target worktree HEAD (${targetHead}) does not match planned --to commit (${plan.toCommit}); checkout the exact target commit first`,
    )
  }

  try {
    const baseType = gitText(realTarget, ['cat-file', '-t', plan.mergeBase]).trim()
    if (baseType !== 'commit') {
      throw new Error('mergeBase is not a commit')
    }
  } catch {
    throw new PromotionSafetyError(
      `target worktree does not share merge-base commit ${plan.mergeBase} with source repository ${repoDir}`,
    )
  }
  const srcRoots = gitText(repoDir, ['rev-list', '--max-parents=0', plan.toCommit]).trim()
  const dstRoots = gitText(realTarget, ['rev-list', '--max-parents=0', 'HEAD']).trim()
  if (srcRoots !== dstRoots) {
    throw new PromotionSafetyError(
      `target worktree repository root identity mismatch (expected ${srcRoots}, got ${dstRoots})`,
    )
  }

  const dirty = gitText(realTarget, ['status', '--porcelain', '--untracked-files=all']).trim()
  if (dirty.length > 0) {
    throw new PromotionSafetyError(
      `target worktree is not clean (${realTarget}); commit or stash changes before --apply`,
    )
  }

  for (const entry of allPromotable) {
    if (!isCanonicalRelPath(entry.path)) {
      throw new PromotionSafetyError(`SAFETY ABORT: non-canonical path ${entry.path}`)
    }
    const denied = evaluatePromotionPolicy(entry.path, targetGovernanceRules)
    if (denied) {
      throw new PromotionSafetyError(
        `SAFETY ABORT: disallowed path leaked into apply set: ${entry.path} (${denied.reason})`,
      )
    }
    if (entry.path.startsWith(MIGRATIONS_PREFIX) && entry.path.endsWith('.sql')) {
      const version = path.posix.basename(entry.path, '.sql')
      if (!isTimestampMigrationVersion(version) || entry.status !== 'A') {
        throw new PromotionSafetyError(
          `SAFETY ABORT: forbidden migration op in apply set: ${entry.status} ${entry.path}`,
        )
      }
    }

    const segments = entry.path.split('/')
    let cur = realTarget
    let leafExists = false
    for (let i = 0; i < segments.length; i += 1) {
      cur = path.join(cur, segments[i]!)
      if (!cur.startsWith(`${realTarget}${path.sep}`)) {
        throw new PromotionSafetyError(`SAFETY ABORT: resolved path escapes target root: ${entry.path}`)
      }
      let st: ReturnType<typeof lstatSync>
      try {
        st = lstatSync(cur)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          break
        }
        throw err
      }
      if (st.isSymbolicLink()) {
        throw new PromotionSafetyError(
          `SAFETY ABORT: refusing to traverse or write symlink component ${cur} (for ${entry.path})`,
        )
      }
      const isLeaf = i === segments.length - 1
      if (!isLeaf && !st.isDirectory()) {
        throw new PromotionSafetyError(
          `SAFETY ABORT: parent component is not a directory: ${cur} (for ${entry.path})`,
        )
      }
      if (isLeaf) {
        if (!st.isFile()) {
          throw new PromotionSafetyError(
            `SAFETY ABORT: target leaf is not a regular file: ${cur} (for ${entry.path})`,
          )
        }
        leafExists = true
      }
    }

    const dest = path.join(realTarget, entry.path)
    if (entry.status === 'A') {
      // F7: 新增路径目标必须原本不存在(防止截断 Git ignored 本地同名文件)
      if (leafExists) {
        throw new PromotionSafetyError(
          `SAFETY ABORT: refusing to overwrite pre-existing file at new path ${dest} (possible Git-ignored local file)`,
        )
      }
    } else {
      // F7: 修改/删除前必须校验现存普通文件内容哈希严格匹配 toCommit OID
      if (!leafExists || !entry.expectedToOid) {
        throw new PromotionSafetyError(
          `SAFETY ABORT: expected existing tracked file at ${dest} matching ${entry.expectedToOid ?? '<none>'}`,
        )
      }
      const existingBytes = readRegularFileNoFollow(dest)
      const actualOid = computeGitBlobSha1(existingBytes)
      if (actualOid !== entry.expectedToOid) {
        throw new PromotionSafetyError(
          `SAFETY ABORT: target file ${dest} blob SHA-1 mismatch (expected ${entry.expectedToOid}, got ${actualOid})`,
        )
      }
    }
  }

  return realTarget
}

function ensureRealParentDirs(root: string, relPath: string): void {
  const segments = relPath.split('/').slice(0, -1)
  let cur = root
  for (const seg of segments) {
    cur = path.join(cur, seg)
    try {
      const st = lstatSync(cur)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PromotionSafetyError(`SAFETY ABORT: parent is not a real directory: ${cur}`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        mkdirSync(cur, { mode: 0o755 })
      } else {
        throw err
      }
    }
  }
}

/** F7: 新增文件(`A`)强制排他新建(`O_CREAT | O_EXCL | O_NOFOLLOW`),绝不截断已有文件。 */
function createExclusiveFileNoFollow(
  dest: string,
  content: Buffer,
  gitMode: '100644' | '100755',
): void {
  const perm = gitMode === '100755' ? 0o755 : 0o644
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0)
  const fd = openSync(dest, flags, perm)
  try {
    writeFileSync(fd, content)
    fchmodSync(fd, perm)
  } finally {
    closeSync(fd)
  }
}

/**
 * F7: 修改文件(`M`)写入同目录全新临时文件(`O_CREAT | O_EXCL | O_NOFOLLOW` + `fchmod`)并原子
 * `rename()` 替换新 inode,绝不原地改写旧 inode(确保同一 inode 的外部硬链接内容与权限丝毫不受影响)。
 */
function atomicReplaceFileNewInode(
  dest: string,
  content: Buffer,
  gitMode: '100644' | '100755',
): void {
  const perm = gitMode === '100755' ? 0o755 : 0o644
  const parent = path.dirname(dest)
  const tmpName = `.oc-promote-tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const tmpPath = path.join(parent, tmpName)
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0)
  let fd: number | null = null
  try {
    fd = openSync(tmpPath, flags, perm)
    writeFileSync(fd, content)
    fchmodSync(fd, perm)
    closeSync(fd)
    fd = null
    renameSync(tmpPath, dest)
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore close error
      }
    }
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

/**
 * 将 `--plan` 允许集合安全应用到 `--target-dir` 商业晋级工作树。
 * 任何冲突、迁移不可变违例、目标绑定违例、符号链接或 ignored 碰撞均在第一笔写入前硬中止(零字节改动)。
 */
export function applyPromotionPlan(opts: {
  repoDir: string
  targetDir: string
  fromRef: string
  toRef: string
}): ApplyPromotionResult {
  const { repoDir, targetDir, fromRef, toRef } = opts
  const plan = buildPromotionPlan({ repoDir, fromRef, toRef })

  if (plan.conflicts.length > 0) {
    throw new PromotionConflictError(plan.conflicts)
  }

  const toTree = readCommitTreeMap(repoDir, plan.toCommit)
  const targetGovernanceRules = loadTargetGovernanceRules(repoDir, toTree)

  const allPromotable: PromotableEntry[] = [
    ...plan.promotableBusinessFiles,
    ...plan.promotableMigrations,
  ]

  const realTarget = assertTargetWorktreeAndPathsSafe(
    repoDir,
    targetDir,
    plan,
    allPromotable,
    targetGovernanceRules,
  )

  const appliedBusinessFiles: string[] = []
  const appliedMigrations: string[] = []
  const deletedFiles: string[] = []

  const applyOne = (entry: PromotableEntry, isMigration: boolean): void => {
    const dest = path.join(realTarget, entry.path)
    if (entry.status === 'D') {
      const st = lstatSync(dest)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new PromotionSafetyError(`SAFETY ABORT: refusing to delete non-regular file ${dest}`)
      }
      unlinkSync(dest)
      deletedFiles.push(entry.path)
      return
    }

    if (!entry.oid || !entry.mode) {
      throw new PromotionSafetyError(`SAFETY ABORT: missing oid/mode for ${entry.path}`)
    }
    const content = gitBuffer(repoDir, ['cat-file', 'blob', entry.oid])
    ensureRealParentDirs(realTarget, entry.path)
    if (entry.status === 'A') {
      createExclusiveFileNoFollow(dest, content, entry.mode)
    } else {
      atomicReplaceFileNewInode(dest, content, entry.mode)
    }
    if (isMigration) {
      appliedMigrations.push(entry.path)
    } else {
      appliedBusinessFiles.push(entry.path)
    }
  }

  for (const entry of plan.promotableBusinessFiles) applyOne(entry, false)
  for (const entry of plan.promotableMigrations) applyOne(entry, true)

  return {
    targetDir: realTarget,
    plan,
    appliedBusinessFiles,
    appliedMigrations,
    deletedFiles,
    requiredMigrationsToAdd: plan.requiredMigrationsToAdd,
  }
}

function formatPlanText(plan: PromotionPlan): string {
  const lines: string[] = [
    `Promotion plan: ${plan.fromRef} (${plan.fromCommit.slice(0, 9)}) -> ${plan.toRef} (${plan.toCommit.slice(0, 9)}) [merge-base ${plan.mergeBase.slice(0, 9)}]`,
    '',
    `Promotable business files (${plan.promotableBusinessFiles.length}):`,
    ...(plan.promotableBusinessFiles.length > 0
      ? plan.promotableBusinessFiles.map((e) => `  [${e.status}] ${e.path} (${e.mode ?? 'deleted'})`)
      : ['  (none)']),
    '',
    `Promotable timestamp migrations (${plan.promotableMigrations.length}):`,
    ...(plan.promotableMigrations.length > 0
      ? plan.promotableMigrations.map((e) => `  [${e.status}] ${e.path} (${e.version})`)
      : ['  (none)']),
    '',
    `Conflicts / hard blocks (${plan.conflicts.length}):`,
    ...(plan.conflicts.length > 0
      ? plan.conflicts.map((c) => `  [${c.code}] ${c.path}  <- ${c.reason}`)
      : ['  (none)']),
    '',
    `Excluded / default-denied files (${plan.excludedFiles.length}):`,
    ...(plan.excludedFiles.length > 0
      ? plan.excludedFiles.map((e) => `  [${e.status}] ${e.path}  <- ${e.reason}`)
      : ['  (none)']),
  ]
  if (plan.requiredMigrationsToAdd.length > 0) {
    lines.push(
      '',
      'Next step after apply — register in deploy/v5/release-metadata.json.requiredMigrations:',
      ...plan.requiredMigrationsToAdd.map((v) => `  + ${v}`),
    )
  }
  return lines.join('\n')
}

function formatApplyText(result: ApplyPromotionResult): string {
  const lines: string[] = [
    `Applied promotion to ${result.targetDir}:`,
    `  business files written: ${result.appliedBusinessFiles.length}`,
    `  timestamp migrations written: ${result.appliedMigrations.length}`,
    `  business files deleted: ${result.deletedFiles.length}`,
    `  default-denied/excluded files blocked: ${result.plan.excludedFiles.length}`,
  ]
  if (result.requiredMigrationsToAdd.length > 0) {
    lines.push(
      '',
      'ACTION REQUIRED: add the following promoted timestamp migration(s) to deploy/v5/release-metadata.json.requiredMigrations and run `npm run lint:migration-order`:',
      ...result.requiredMigrationsToAdd.map((v) => `  + ${v}`),
    )
  }
  return lines.join('\n')
}

export function main(argv: string[]): number {
  let repoDir = SCRIPT_REPO_ROOT
  let fromRef = 'HEAD'
  let toRef = 'origin/feat/v5-aurora-rewrite'
  let mode: 'plan' | 'apply' | null = null
  let targetDir = ''
  let asJson = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--repo') {
      repoDir = path.resolve(argv[++i] ?? '')
    } else if (arg === '--from') {
      fromRef = argv[++i] ?? ''
    } else if (arg === '--to') {
      toRef = argv[++i] ?? ''
    } else if (arg === '--plan') {
      if (mode === 'apply') {
        console.error('cannot pass both --plan and --apply')
        return 2
      }
      mode = 'plan'
    } else if (arg === '--apply') {
      if (mode === 'plan') {
        console.error('cannot pass both --plan and --apply')
        return 2
      }
      mode = 'apply'
    } else if (arg === '--target-dir') {
      targetDir = argv[++i] ?? ''
    } else if (arg === '--json') {
      asJson = true
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: promote-selfhost-to-aurora.ts --from <ref> --to <ref> (--plan | --apply --target-dir <dir>) [--repo <dir>] [--json]',
      )
      return 0
    } else {
      console.error(`unknown argument: ${arg}`)
      return 2
    }
  }

  if (!mode) {
    console.error('must specify --plan or --apply')
    return 2
  }
  if (!fromRef || !toRef) {
    console.error('--from and --to must be non-empty refs')
    return 2
  }
  if (mode === 'apply' && !targetDir) {
    console.error('--apply requires --target-dir <dir>')
    return 2
  }

  if (mode === 'plan') {
    const plan = buildPromotionPlan({ repoDir, fromRef, toRef })
    console.log(asJson ? JSON.stringify(plan, null, 2) : formatPlanText(plan))
    return 0
  }

  const result = applyPromotionPlan({ repoDir, targetDir, fromRef, toRef })
  console.log(asJson ? JSON.stringify(result, null, 2) : formatApplyText(result))
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (err) {
    console.error(`[promote-selfhost-to-aurora] ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}
