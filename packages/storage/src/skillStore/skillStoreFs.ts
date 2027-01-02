import { randomUUID } from 'node:crypto'
import { type Dirent, existsSync, lstatSync, renameSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { IdentityAssetsError, isIdentityAssetsError } from '../identityCompatAssets.js'
import { paths } from '../paths.js'
import { forgetDeletedSkill } from '../skillLearningLedger.js'
import { loadProjectSkillFileMap } from '../projectSkillLedger.js'
import { readReviewedCases, reviewBase, writeReviewedSkill } from '../skillReviewBundle.js'
import { copyPreservedSkillAssets, withSkillSaveLock } from '../skillAssetPreservation.js'
import {
  bumpPatch,
  compareSemver,
  formatFrontmatter,
  isValidVersion,
  parseFrontmatter,
  validateSkillName,
} from './frontmatterCodec.js'
import { validateSkillAgentScope } from './skillScope.js'
import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_HISTORY_VERSIONS,
  SKILL_AGENT_SCOPE_FILE,
  type SkillContent,
  type SkillFrontmatter,
  type SkillSaveOptions,
  type SkillStoreCompatOptions,
  type SkillStoreOptions,
  VALID_AGENT_ID_RE,
} from './types.js'
import { SkillStoreReader } from './skillStoreReader.js'
import { currentSkillManuals } from './skillManualSnapshot.js'

type ManagedCommit = NonNullable<SkillSaveOptions['commitManaged']>
type ManagedHistory = { staged: string; live: string; snapshot: string }

// Pin the actual files through the last, synchronous rename. A hand edit
// outside the store's cooperative lock must not be lost during preparation.
function managedStamp(dir: string) {
  const mark = (path: string) => {
    const st = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    return st && [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join(':')
  }
  const root = mark(dir)
  return root && [root, mark(join(dir, 'SKILL.md')), mark(join(dir, SKILL_AGENT_SCOPE_FILE)), mark(join(dir, 'history'))].join('|')
}

function publishManaged(
  commit: ManagedCommit, raw: string, dir: string, staged: string,
  stamp: string | undefined, backup?: ManagedHistory,
) {
  const target = backup ? join(dir, 'SKILL.md') : dir
  const source = backup ? join(staged, 'SKILL.md') : staged
  let open = true
  let installed: string | undefined
  let accepted = false
  try {
    const ok = commit(raw, () => {
      if (!open || managedStamp(dir) !== stamp) throw new Error('技能内容或权限已变化')
      open = false
      if (backup) renameSync(backup.staged, backup.live)
      try {
        renameSync(source, target)
      } catch (error) {
        if (backup) renameSync(backup.live, backup.staged)
        throw error
      }
      installed = managedStamp(dir)
    })
    accepted = ok === true && !!installed
    return accepted
  } finally {
    open = false
    // The ledger can still fail to commit after invoking publish. Only
    // compensate our own, unchanged install, never a subsequent user edit.
    if (!accepted && installed && managedStamp(dir) === installed) {
      if (backup) {
        renameSync(backup.live, backup.staged)
        renameSync(backup.snapshot, target)
      } else renameSync(target, source)
    }
  }
}

export class SkillStore extends SkillStoreReader {
  private readonly managedStage?: (sharedDir: string) => SkillStore

  constructor(agentId: string, opts: SkillStoreOptions = {}) {
    super(agentId, opts)
    if (agentId === 'main' && this.writesToShared && !opts.projectDir && !opts.compat) {
      const { authorityPaths } = opts
      this.managedStage = sharedDir => new SkillStore('main', { sharedDir, authorityPaths })
    }
  }

  private async agentSeedOwner(name: string): Promise<string | undefined> {
    if (!validateSkillName(name).ok) return undefined
    const agentsDir = this.storagePaths.agentsDir
    if (!existsSync(agentsDir)) return undefined
    let entries: Dirent[]
    try {
      entries = await readdir(agentsDir, { withFileTypes: true })
    } catch {
      return undefined
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!VALID_AGENT_ID_RE.test(entry.name)) continue
      if (await this.rootHas(this.storagePaths.agentSeedSkillsDir(entry.name), name)) return entry.name
    }
    return undefined
  }

  private async ensureWriteRoot(): Promise<{ ok: boolean; error?: string }> {
    await mkdir(this.writeRoot, { recursive: true })
    const realWrite = await realpath(this.writeRoot)
    const realHome = await realpath(this.storagePaths.home)
    if (realWrite !== realHome && !realWrite.startsWith(realHome + sep)) {
      return { ok: false, error: 'write root resolves outside home' }
    }
    if (!this.writesToShared) {
      const expected = join(realHome, relative(this.storagePaths.home, this.writeRoot))
      if (realWrite !== expected) {
        return { ok: false, error: 'per-agent skills root must not traverse a symlink' }
      }
    }
    return { ok: true }
  }

  private async writeAgentScope(
    rootDir: string,
    name: string,
    agentIds: readonly string[],
  ): Promise<{ ok: boolean; error?: string }> {
    const scopeCheck = validateSkillAgentScope(agentIds)
    if (!scopeCheck.ok || !scopeCheck.agentIds) return { ok: false, error: scopeCheck.error }
    const skillDir = join(rootDir, name)
    if (!existsSync(join(skillDir, 'SKILL.md'))) {
      return { ok: false, error: 'skill not found' }
    }
    const realRoot = await realpath(rootDir)
    const realSkillDir = await realpath(skillDir)
    if (!realSkillDir.startsWith(realRoot + sep)) {
      return { ok: false, error: 'skill directory resolves outside skills root' }
    }
    const target = join(realSkillDir, SKILL_AGENT_SCOPE_FILE)
    if (existsSync(target)) {
      const st = await lstat(target)
      if (st.isSymbolicLink()) return { ok: false, error: 'scope sidecar is a symlink' }
    }
    const tmp = join(realSkillDir, `.${SKILL_AGENT_SCOPE_FILE}.tmp-${randomUUID()}`)
    try {
      await writeFile(
        tmp,
        `${JSON.stringify({ agentIds: scopeCheck.agentIds }, null, 2)}\n`,
        'utf8',
      )
      await rename(tmp, target)
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {
        /* best-effort */
      })
      throw err
    }
    return { ok: true }
  }

  private async matchesExpected(name: string, expected: SkillContent | null) {
    const row = await this.view(name)
    const dir = join(this.writeRoot, name)
    if (expected === null) {
      // A missing runtime row may mean hidden by scope, not available to overwrite.
      if (row !== null || existsSync(dir) || await this.rootHas(this.sharedRoot, name)) return false
      if (this.writesToShared) {
        for (const legacy of await this.legacyRoots()) {
          if (await this.rootHas(legacy.root, name)) return false
        }
      }
      return true
    }
    if (!row || typeof row === 'string' || !row.writable || row.source !== 'user') return false
    return row.name === name && expected.name === name && expected.writable && row.layer === expected.layer &&
      row.path === dir && expected.path === dir && row.rawContent === expected.rawContent &&
      JSON.stringify(row.agentIds) === JSON.stringify(expected.agentIds) && await realpath(dir) === dir
  }

  private async mutateSkill<T>(name: string, write: () => Promise<T>, expected?: SkillContent | null) {
    const valid = validateSkillName(name)
    if (!valid.ok) return { ok: false, error: valid.error }
    const ensured = await this.ensureWriteRoot()
    if (!ensured.ok) return ensured
    return withSkillSaveLock(this.writeRoot, name, async () => {
      if (expected !== undefined && !await this.matchesExpected(name, expected)) {
        return { ok: false, error: '技能内容、来源或权限已变化，请刷新后重试' }
      }
      return write()
    })
  }

  async setAgentScope(
    name: string,
    agentIds: readonly string[],
  ): Promise<{ ok: boolean; error?: string }> {
    const v = validateSkillName(name)
    if (!v.ok) return { ok: false, error: v.error }
    const scopeCheck = validateSkillAgentScope(agentIds)
    if (!scopeCheck.ok || !scopeCheck.agentIds) return { ok: false, error: scopeCheck.error }
    if (!this.writesToShared || !this.sharedRoot) {
      return { ok: false, error: 'skill scope can only be edited for writable shared skills' }
    }
    if (!(await this.rootHas(this.sharedRoot, name))) {
      return { ok: false, error: 'skill not found in writable shared library' }
    }
    return this.mutateSkill(name, () => this.writeAgentScope(this.writeRoot, name, scopeCheck.agentIds!))
  }

  /** Under the same per-name lock as manual saves. Reuse the normal writer
   * in a hidden staging root so a new guide and its scope appear together. */
  private async saveManaged(
    meta: SkillFrontmatter, body: string, options: SkillSaveOptions, commit: ManagedCommit,
  ) {
    const current = options.expectedBase
    const onlyMain = (ids?: readonly string[]) => Array.isArray(ids) && ids.length === 1 && ids[0] === 'main'
    if (!this.managedStage || current === undefined || !onlyMain(options.agentIds ?? current?.agentIds) ||
        (current && (current.layer !== 'shared' || !onlyMain(current.agentIds))) || meta.version !== undefined) {
      return { ok: false, error: '自动维护仅适用于已核对版本、主助手独占的个人技能' }
    }
    const dir = join(this.writeRoot, meta.name)
    const temp = await mkdtemp(join(this.writeRoot, '.skill-managed-'))
    const staged = join(temp, meta.name)
    try {
      if (current) {
        await mkdir(staged)
        await writeFile(join(staged, 'SKILL.md'), current.rawContent)
      }
      const result = await this.managedStage(temp).save(meta, body, { agentIds: ['main'] })
      if (!result.ok) return result
      const raw = await this.safeReadFile(join(staged, 'SKILL.md'), temp)
      if (!raw) throw new Error('未能准备个人技能')
      const stamp = managedStamp(dir)
      const backup = current && await this.prepareManagedHistory(current, staged)
      if (!await this.matchesExpected(meta.name, current) || (!current && stamp)) {
        return { ok: false, error: '技能内容、来源或权限已变化' }
      }
      if (current) {
        const scope = await this.safeReadFile(join(dir, SKILL_AGENT_SCOPE_FILE), dir)
        if (!scope || !onlyMain(JSON.parse(scope).agentIds)) return { ok: false, error: '技能权限已变化' }
      }
      if (!publishManaged(commit, raw, dir, staged, stamp, backup ?? undefined)) {
        return { ok: false, error: '自动维护未确认发布' }
      }
      if (backup) await pruneSkillHistoryDir(join(dir, 'history'), this.writeRoot).catch(() => undefined)
      return result
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '自动维护失败' }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }

  private async prepareManagedHistory(current: SkillContent, staged: string) {
    const history = join(current.path, 'history')
    if (!current.version || !isValidVersion(current.version)) throw new Error('技能缺少有效版本')
    const file = current.version + '.md'
    const snapshot = join(staged, 'history', file)
    const live = join(history, file)
    if (!lstatSync(history, { throwIfNoEntry: false })) {
      return { staged: dirname(snapshot), live: history, snapshot }
    }
    if (await realpath(history) !== history || lstatSync(live, { throwIfNoEntry: false })) {
      throw new Error('技能历史目录或版本冲突')
    }
    return { staged: snapshot, live, snapshot }
  }

  async save(
    meta: SkillFrontmatter,
    body: string,
    options: SkillSaveOptions = {},
  ): Promise<{ ok: boolean; version?: string; error?: string }> {
    const v = validateSkillName(meta.name)
    if (!v.ok) return { ok: false, error: v.error }
    try {
      this.assertNoCompatSkillConflict(meta.name)
    } catch (err) {
      if (isIdentityAssetsError(err)) return { ok: false, error: err.message }
      throw err
    }
    let requestedAgentIds: string[] | undefined
    if (options.agentIds !== undefined) {
      const scopeCheck = validateSkillAgentScope(options.agentIds)
      if (!scopeCheck.ok || !scopeCheck.agentIds) return { ok: false, error: scopeCheck.error }
      requestedAgentIds = scopeCheck.agentIds
    }
    if (await this.baselineHas(meta.name)) {
      return {
        ok: false,
        error: `name '${meta.name}' reserved for platform baseline skill — choose a different name`,
      }
    }
    if (await this.rootHas(this.agentSeedRoot, meta.name)) {
      return {
        ok: false,
        error: `name '${meta.name}' reserved for platform agent-seed skill — choose a different name`,
      }
    }
    const seedOwner = this.writesToShared ? await this.agentSeedOwner(meta.name) : undefined
    if (seedOwner) {
      return {
        ok: false,
        error: `name '${meta.name}' reserved for a platform agent-seed skill (agent: ${seedOwner}) — choose a different name`,
      }
    }
    if (!meta.description || meta.description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
      return { ok: false, error: `description required, max ${MAX_SKILL_DESCRIPTION_LENGTH} chars` }
    }
    if (meta.version && !isValidVersion(meta.version)) {
      return { ok: false, error: 'invalid version format (expected N.N.N)' }
    }

    return this.mutateSkill(meta.name, async () => {
      if (options.commitManaged !== undefined) return this.saveManaged(meta, body, options, options.commitManaged)
      const skillDir = join(this.writeRoot, meta.name)
      const skillMd = join(skillDir, 'SKILL.md')
      const now = new Date().toISOString()

      let skillDirExisted = false
      try {
        const dirStat = await lstat(skillDir)
        skillDirExisted = true
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          return { ok: false, error: 'skill directory is a symlink or invalid' }
        }
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined
        if (code !== 'ENOENT') throw err
      }

      let existingRaw: string | null = null
      let existingAssetSourceDir: string | null = null
      if (existsSync(skillMd)) {
        existingRaw = await this.safeReadFile(skillMd, this.writeRoot)
        if (!existingRaw) return { ok: false, error: 'failed to read existing skill for snapshot' }
      } else if (this.writesToShared) {
        for (const legacyRoot of await this.legacyRoots()) {
          const legacyMd = join(legacyRoot.root, meta.name, 'SKILL.md')
          const raw = await this.safeReadFile(legacyMd, legacyRoot.root)
          if (raw) {
            existingRaw = raw
            existingAssetSourceDir = join(legacyRoot.root, meta.name)
            break
          }
        }
      }
      const isNew = existingRaw === null

      await mkdir(skillDir, { recursive: true })
      const realTarget = await realpath(skillDir)
      const realRoot = await realpath(this.writeRoot)
      if (!realTarget.startsWith(realRoot + sep)) {
        return { ok: false, error: 'skill directory resolves outside skills root' }
      }

      if (existingAssetSourceDir) {
        try {
          await copyPreservedSkillAssets(existingAssetSourceDir, realTarget)
        } catch (err) {
          if (!skillDirExisted) {
            await rm(realTarget, { recursive: true, force: true }).catch(() => {
              /* best-effort */
            })
          }
          return {
            ok: false,
            error: `failed to preserve skill assets: ${err instanceof Error ? err.message : String(err)}`,
          }
        }
      }

      let prevVersion = '1.0.0'
      let oldMeta: Partial<SkillFrontmatter> = {}
      if (!isNew && existingRaw !== null) {
        oldMeta = parseFrontmatter(existingRaw).meta
        prevVersion = oldMeta.version && isValidVersion(oldMeta.version) ? oldMeta.version : '1.0.0'
        const historyDir = join(realTarget, 'history')
        try {
          const hdStat = await lstat(historyDir)
          if (hdStat.isSymbolicLink() || !hdStat.isDirectory()) {
            return {
              ok: false,
              error: 'history directory must be a real directory inside target skill',
            }
          }
        } catch (err) {
          const code =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined
          if (code !== 'ENOENT') throw err
        }
        await mkdir(historyDir, { recursive: true })
        const realHistoryDir = await realpath(historyDir)
        if (
          realHistoryDir !== join(realTarget, 'history') ||
          !realHistoryDir.startsWith(realTarget + sep)
        ) {
          return { ok: false, error: 'history directory resolves outside target skill directory' }
        }
        const snapshotPath = join(realHistoryDir, `${prevVersion}.md`)
        try {
          const snStat = await lstat(snapshotPath)
          if (snStat.isSymbolicLink()) {
            return { ok: false, error: 'snapshot target is a symlink' }
          }
        } catch (err) {
          const code =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined
          if (code !== 'ENOENT') throw err
        }
        const tmpSnap = join(realHistoryDir, `.${prevVersion}.md.tmp-${randomUUID()}`)
        try {
          await writeFile(tmpSnap, existingRaw)
          await rename(tmpSnap, snapshotPath)
        } catch (err) {
          await rm(tmpSnap, { force: true }).catch(() => {
            /* best-effort */
          })
          throw err
        }
        await pruneSkillHistoryDir(realHistoryDir, realRoot, MAX_SKILL_HISTORY_VERSIONS).catch(
          () => {
            /* best-effort */
          },
        )
      }

      const nextVersion = meta.version ?? (isNew ? '1.0.0' : bumpPatch(prevVersion))

      const mergedMeta: SkillFrontmatter = {
        ...meta,
        version: nextVersion,
        related_skills: meta.related_skills ?? oldMeta.related_skills,
        priority: meta.priority ?? oldMeta.priority,
        created_at: meta.created_at ?? (isNew ? now : oldMeta.created_at),
        updated_at: now,
      }
      const realSkillMd = join(realTarget, 'SKILL.md')
      try {
        const mdStat = await lstat(realSkillMd)
        if (mdStat.isSymbolicLink()) {
          return { ok: false, error: 'SKILL.md is a symlink' }
        }
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined
        if (code !== 'ENOENT') throw err
      }
      const content = `${formatFrontmatter(mergedMeta)}\n\n${body.trim()}\n`
      const tmpMd = join(realTarget, `.SKILL.md.tmp-${randomUUID()}`)
      try {
        await writeFile(tmpMd, content)
        await rename(tmpMd, realSkillMd)
      } catch (err) {
        await rm(tmpMd, { force: true }).catch(() => {
          /* best-effort */
        })
        throw err
      }
      if (this.writesToShared) {
        const agentIds =
          requestedAgentIds ?? (await this.agentScopeForLayer(this.writeRoot, meta.name, 'shared'))
        const scopeWrite = await this.writeAgentScope(this.writeRoot, meta.name, agentIds)
        if (!scopeWrite.ok) return scopeWrite
      }
      return { ok: true, version: nextVersion }
    }, options.expectedBase)
  }

  async saveAuxFile(
    name: string,
    relPath: string,
    content: string,
  ): Promise<{ ok: boolean; error?: string }> {
    return this.mutateSkill(name, () => this.saveAuxFileLocked(name, relPath, content))
  }

  private async saveAuxFileLocked(
    name: string,
    relPath: string,
    content: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const v = validateSkillName(name)
    if (!v.ok) return { ok: false, error: v.error }
    if (
      !/^[a-zA-Z0-9._/-]{1,128}$/.test(relPath) ||
      relPath.includes('..') ||
      relPath.startsWith('/')
    ) {
      return { ok: false, error: 'invalid aux file path' }
    }
    const skillDir = join(this.writeRoot, name)
    if (!existsSync(join(skillDir, 'SKILL.md'))) {
      return { ok: false, error: 'skill not found in writable library' }
    }
    const realRoot = await realpath(this.writeRoot)
    const realSkillDir = await realpath(skillDir)
    if (!realSkillDir.startsWith(realRoot + sep)) {
      return { ok: false, error: 'skill directory resolves outside skills root' }
    }
    const lexicalTarget = resolve(realSkillDir, relPath)
    if (!lexicalTarget.startsWith(realSkillDir + sep)) {
      return { ok: false, error: 'aux file resolves outside skill directory' }
    }
    const targetDir = resolve(lexicalTarget, '..')
    await mkdir(targetDir, { recursive: true })
    const realTargetDir = await realpath(targetDir)
    if (realTargetDir !== realSkillDir && !realTargetDir.startsWith(realSkillDir + sep)) {
      return { ok: false, error: 'aux directory resolves outside skill directory' }
    }
    const target = join(
      realTargetDir,
      lexicalTarget.slice(targetDir.length + 1) || relPath.split('/').pop() || '',
    )
    if (existsSync(target)) {
      const st = await lstat(target)
      if (st.isSymbolicLink()) return { ok: false, error: 'aux file target is a symlink' }
    }
    const tmp = join(realTargetDir, `.aux.tmp-${randomUUID()}`)
    try {
      await writeFile(tmp, content)
      await rename(tmp, target)
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {
        /* best-effort */
      })
      throw err
    }
    return { ok: true }
  }

  async deleteAuxFile(name: string, relPath: string): Promise<{ ok: boolean; error?: string }> {
    return this.mutateSkill(name, () => this.deleteAuxFileLocked(name, relPath))
  }

  private async deleteAuxFileLocked(name: string, relPath: string): Promise<{ ok: boolean; error?: string }> {
    const v = validateSkillName(name)
    if (!v.ok) return { ok: false, error: v.error }
    if (
      !/^[a-zA-Z0-9._/-]{1,128}$/.test(relPath) ||
      relPath.includes('..') ||
      relPath.startsWith('/')
    ) {
      return { ok: false, error: 'invalid aux file path' }
    }
    if (relPath === 'SKILL.md' || relPath.startsWith('history/')) {
      return { ok: false, error: 'SKILL.md/history 不可经辅助文件接口删除' }
    }
    const skillDir = join(this.writeRoot, name)
    if (!existsSync(join(skillDir, 'SKILL.md'))) {
      return { ok: false, error: 'skill not found in writable library' }
    }
    const realRoot = await realpath(this.writeRoot)
    const realSkillDir = await realpath(skillDir)
    if (!realSkillDir.startsWith(realRoot + sep)) {
      return { ok: false, error: 'skill directory resolves outside skills root' }
    }
    const lexicalTarget = resolve(realSkillDir, relPath)
    if (!lexicalTarget.startsWith(realSkillDir + sep)) {
      return { ok: false, error: 'aux file resolves outside skill directory' }
    }
    if (!existsSync(lexicalTarget)) return { ok: true }
    const st = await lstat(lexicalTarget)
    if (st.isSymbolicLink()) return { ok: false, error: 'aux file target is a symlink' }
    if (!st.isFile()) return { ok: false, error: 'aux path is not a file' }
    await rm(lexicalTarget, { force: true })
    return { ok: true }
  }

  async history(name: string): Promise<Array<{ version: string; timestamp: string }>> {
    const v = validateSkillName(name)
    if (!v.ok) return []
    const historyDir = join(this.writeRoot, name, 'history')
    if (!existsSync(historyDir)) return []
    const realHistory = await realpath(historyDir)
    const realRoot = await realpath(this.writeRoot)
    if (!realHistory.startsWith(realRoot + sep)) return []
    const entries = await readdir(historyDir)
    const result: Array<{ version: string; timestamp: string }> = []
    for (const entry of entries) {
      if (!entry.endsWith('.md')) continue
      const version = entry.slice(0, -3)
      if (!isValidVersion(version)) continue
      try {
        const s = await stat(join(historyDir, entry))
        result.push({ version, timestamp: s.mtime.toISOString() })
      } catch {
        /* ignore unreadable history file */
      }
    }
    return result.sort((a, b) => compareSemver(b.version, a.version))
  }

  async restore(name: string, version: string): Promise<{ ok: boolean; error?: string }> {
    const v = validateSkillName(name)
    if (!v.ok) return { ok: false, error: v.error }
    if (!isValidVersion(version))
      return { ok: false, error: 'invalid version format (expected N.N.N)' }
    const historyFile = join(this.writeRoot, name, 'history', `${version}.md`)
    const raw = await this.safeReadFile(historyFile, this.writeRoot)
    if (!raw) return { ok: false, error: `version ${version} not found` }
    const { meta, body } = parseFrontmatter(raw)
    if (meta.name !== name || !meta.description) return { ok: false, error: 'invalid skill content' }
    const { version: _discarded, ...metaWithoutVersion } = meta as SkillFrontmatter & {
      version?: string
    }
    if (this.writesToShared && existsSync(join(this.writeRoot, name, 'history', version + '.evals.json'))) {
      return this.restoreReviewed(metaWithoutVersion as SkillFrontmatter, body, version)
    }
    return this.save(metaWithoutVersion as SkillFrontmatter, body)
  }

  private async restoreReviewed(meta: SkillFrontmatter, body: string, version: string) {
    const name = meta.name
    const current = await this.view(name)
    if (!current || typeof current === 'string' || !current.writable || current.layer !== 'shared') {
      return { ok: false, error: 'skill is no longer writable' }
    }
    try {
      const base = await reviewBase(current)
      return await this.mutateSkill(name, async () => {
        const evals = await readReviewedCases(current.path, version)
        if (evals === undefined) return { ok: false, error: '评测快照已变动，请刷新后重试' }
        return writeReviewedSkill({
          root: this.writeRoot, current, meta, body, evals,
          stage: sharedDir => new SkillStore('main', { sharedDir }),
          verify: async () => {
            const live = await this.view(name)
            if (!live || typeof live === 'string' || (await reviewBase(live)) !== base) {
              throw new Error('技能或授权已经变动，请刷新后重试')
            }
          },
        })
      })
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '无法还原技能及评测用例' }
    }
  }

  private async cleanLegacyResidue(name: string): Promise<number> {
    const v = validateSkillName(name)
    if (!v.ok) return 0
    const agentsDir = this.storagePaths.agentsDir
    if (!existsSync(agentsDir)) return 0
    let entries: Dirent[]
    try {
      entries = await readdir(agentsDir, { withFileTypes: true })
    } catch {
      return 0
    }
    let removed = 0
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!VALID_AGENT_ID_RE.test(entry.name)) continue
      const legacyRoot = this.storagePaths.agentSkillsDir(entry.name)
      const dir = join(legacyRoot, name)
      if (!existsSync(dir)) continue
      try {
        const st = await lstat(dir)
        if (st.isSymbolicLink()) continue
        const realDir = await realpath(dir)
        const realRoot = await realpath(legacyRoot)
        if (!realDir.startsWith(realRoot + sep)) continue
        await rm(realDir, { recursive: true, force: true })
        removed++
      } catch {
        /* ignore concurrent legacy removal error */
      }
    }
    return removed
  }

  async delete(name: string, expectedBase?: SkillContent): Promise<{ ok: boolean; error?: string; note?: string }> {
    return this.mutateSkill(name, () => this.deleteLocked(name, expectedBase === undefined), expectedBase)
  }

  private async clearDeletedEvidence(name: string) {
    if (this.writeRoot !== paths.sharedSkillsDir || !existsSync(paths.sessionsDb)) return
    await forgetDeletedSkill(name).catch(() => {})
  }

  private async deleteLocked(name: string, cleanLegacy: boolean): Promise<{ ok: boolean; error?: string; note?: string }> {
    const v = validateSkillName(name)
    if (!v.ok) return { ok: false, error: v.error }
    this.assertNoCompatSkillConflict(name)

    const baselineExists = await this.baselineHas(name)
    const seedExists = await this.rootHas(this.agentSeedRoot, name)

    const dir = join(this.writeRoot, name)
    const writeExists = existsSync(dir)

    if (writeExists) {
      const realDir = await realpath(dir)
      const realRoot = await realpath(this.writeRoot)
      if (!realDir.startsWith(realRoot + sep)) {
        return { ok: false, error: 'skill directory resolves outside skills root' }
      }
      await rm(realDir, { recursive: true, force: true })
      await this.clearDeletedEvidence(name)
    }

    let legacyRemoved = 0
    if (cleanLegacy && this.writesToShared) {
      legacyRemoved = await this.cleanLegacyResidue(name)
    }

    if (!writeExists && legacyRemoved === 0) {
      if (baselineExists || seedExists) {
        return { ok: false, error: `cannot delete platform skill '${name}'` }
      }
      return { ok: false, error: 'skill not found' }
    }

    if (baselineExists || seedExists) {
      return { ok: true, note: `removed user copy; platform skill '${name}' remains` }
    }
    if (this.writesToShared && !writeExists && legacyRemoved > 0) {
      return { ok: true, note: 'removed legacy residue' }
    }
    return { ok: true }
  }
}

function defaultCodexPluginsDir(): string {
  return join(dirname(paths.home), '.codex', 'plugins')
}

export function buildAgentSkillStoreWithEnv(
  agentId: string,
  env: { baselineDir: string | undefined; defaultAgentId: string },
  compat?: SkillStoreCompatOptions,
): SkillStore {
  const { baselineDir, defaultAgentId } = env
  const hubDir = join(paths.hubDir, 'skills')
  const codexPluginsDir = defaultCodexPluginsDir()

  if (compat && agentId === defaultAgentId) {
    throw new IdentityAssetsError(
      'COMPAT_CONFIG_CONFLICT',
      'compat skill store is only for specialized agents, not the default aggregator',
    )
  }

  if (agentId === defaultAgentId) {
    const sharedDir = paths.sharedSkillsDir
    try {
      return new SkillStore(agentId, {
        baselineDir,
        sharedDir,
        aggregateLegacy: true,
        hubDir,
        codexPluginsDir,
      })
    } catch {
      try {
        return new SkillStore(agentId, { sharedDir, aggregateLegacy: true, hubDir, codexPluginsDir })
      } catch {
        return new SkillStore(agentId)
      }
    }
  }

  const agentSeedDir = paths.agentSeedSkillsDir(agentId)
  const sharedDir = paths.sharedSkillsDir
  try {
    return new SkillStore(agentId, {
      baselineDir,
      agentSeedDir,
      sharedDir,
      sharedWritable: false,
      hubDir,
      codexPluginsDir,
      compat,
    })
  } catch (err) {
    if (isIdentityAssetsError(err)) throw err
    try {
      return new SkillStore(agentId, {
        agentSeedDir,
        sharedDir,
        sharedWritable: false,
        hubDir,
        codexPluginsDir,
        compat,
      })
    } catch (err2) {
      if (isIdentityAssetsError(err2)) throw err2
      if (compat) throw err2
      return new SkillStore(agentId)
    }
  }
}

export function buildRunSkillStoreWithEnv(
  opts: {
    agentId: string
    projectId?: string | null
    projectSkillFiles?: ReadonlyMap<string, ReadonlyMap<string, string>>
    compat?: SkillStoreCompatOptions
  },
  env: { baselineDir: string | undefined; defaultAgentId: string },
): SkillStore {
  const store = buildAgentSkillStoreWithEnv(opts.agentId, env, opts.compat)
  const projectId = typeof opts.projectId === 'string' ? opts.projectId.trim() : ''
  if (!projectId) return store
  const projectDir = paths.projectSkillsDir(projectId)
  const { baselineDir, defaultAgentId } = env
  const hubDir = join(paths.hubDir, 'skills')
  const codexPluginsDir = defaultCodexPluginsDir()
  const agentSeedDir = paths.agentSeedSkillsDir(opts.agentId)
  const sharedDir = paths.sharedSkillsDir
  const isDefault = opts.agentId === defaultAgentId
  const projectSkillFiles = opts.projectSkillFiles ?? loadProjectSkillFileMap(projectId)
  try {
    return new SkillStore(opts.agentId, {
      baselineDir: baselineDir ?? undefined,
      agentSeedDir: isDefault ? undefined : agentSeedDir,
      sharedDir,
      sharedWritable: isDefault,
      aggregateLegacy: isDefault,
      hubDir,
      codexPluginsDir,
      projectDir,
      projectSkillFiles,
      compat: opts.compat,
    })
  } catch (err) {
    if (isIdentityAssetsError(err)) throw err
    return store
  }
}

export function buildUserSkillStoreWithEnv(
  agentId: string,
  baselineDir: string | undefined,
): SkillStore {
  const sharedDir = paths.sharedSkillsDir
  const hubDir = join(paths.hubDir, 'skills')
  const codexPluginsDir = defaultCodexPluginsDir()
  try {
    return new SkillStore(agentId, {
      baselineDir,
      sharedDir,
      aggregateLegacy: true,
      hubDir,
      codexPluginsDir,
      scopeMode: 'management',
    })
  } catch {
    try {
      return new SkillStore(agentId, {
        sharedDir,
        aggregateLegacy: true,
        hubDir,
        codexPluginsDir,
        scopeMode: 'management',
      })
    } catch {
      return new SkillStore(agentId)
    }
  }
}

export async function isPlatformReservedSkillNameWithEnv(
  name: string,
  baselineDir: string | undefined,
): Promise<boolean> {
  if (!validateSkillName(name).ok) return false
  if (baselineDir && existsSync(join(baselineDir, name, 'SKILL.md'))) return true
  const snapshot = currentSkillManuals(baselineDir)
  if (snapshot && existsSync(join(snapshot, name, 'SKILL.md'))) return true
  const agentsDir = paths.agentsDir
  if (!existsSync(agentsDir)) return false
  let entries: Dirent[]
  try {
    entries = await readdir(agentsDir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!VALID_AGENT_ID_RE.test(entry.name)) continue
    if (existsSync(join(paths.agentSeedSkillsDir(entry.name), name, 'SKILL.md'))) return true
  }
  return false
}

/**
 * Rolling retention for `skills/<name>/history/<semver>.md`: keep only the newest
 * `maxVersions` semver snapshots (default 5) and remove older regular files safely
 * within `rootDir`. Never follows symlinks or deletes outside `rootDir`.
 */
export async function pruneSkillHistoryDir(
  historyDir: string,
  rootDir: string,
  maxVersions = MAX_SKILL_HISTORY_VERSIONS,
  opts?: { dryRun?: boolean },
): Promise<{ pruned: number; bytesFreed: number; prunedFiles: string[] }> {
  const keep = Math.max(1, Math.floor(maxVersions))
  if (!existsSync(historyDir) || !existsSync(rootDir)) {
    return { pruned: 0, bytesFreed: 0, prunedFiles: [] }
  }
  let realHistory: string
  let realRoot: string
  try {
    realHistory = await realpath(historyDir)
    realRoot = await realpath(rootDir)
  } catch {
    return { pruned: 0, bytesFreed: 0, prunedFiles: [] }
  }
  if (!realHistory.startsWith(realRoot + sep)) {
    return { pruned: 0, bytesFreed: 0, prunedFiles: [] }
  }
  let entries: string[]
  try {
    entries = await readdir(realHistory)
  } catch {
    return { pruned: 0, bytesFreed: 0, prunedFiles: [] }
  }
  const versions: Array<{ version: string; file: string; fullPath: string }> = []
  for (const entry of entries) {
    if (!entry.endsWith('.md') || entry.startsWith('.')) continue
    const version = entry.slice(0, -3)
    if (!isValidVersion(version)) continue
    versions.push({ version, file: entry, fullPath: join(realHistory, entry) })
  }
  if (versions.length <= keep) {
    return { pruned: 0, bytesFreed: 0, prunedFiles: [] }
  }
  versions.sort((a, b) => compareSemver(b.version, a.version))
  const excess = versions.slice(keep)
  let pruned = 0
  let bytesFreed = 0
  const prunedFiles: string[] = []
  for (const item of excess) {
    try {
      const st = await lstat(item.fullPath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      const realItem = await realpath(item.fullPath)
      if (!realItem.startsWith(realHistory + sep)) continue
      if (!opts?.dryRun) {
        await rm(realItem, { force: true })
        await rm(join(realHistory, item.version + '.evals.json'), { force: true })
      }
      pruned += 1
      bytesFreed += st.size
      prunedFiles.push(item.file)
    } catch {
      // Ignore concurrent removal
    }
  }
  return { pruned, bytesFreed, prunedFiles }
}
