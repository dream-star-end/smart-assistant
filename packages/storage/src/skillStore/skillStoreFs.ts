import { createHash, randomUUID } from 'node:crypto'
import {
  type Dir,
  type Dirent,
  existsSync,
  readdirSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { IdentityAssetsError, isIdentityAssetsError } from '../identityCompatAssets.js'
import { paths } from '../paths.js'
import { currentCodingSuite } from './codingSuiteSnapshot.js'
import { hashSkillTree, loadProjectSkillFileMap } from '../projectSkillLedger.js'
import { copyPreservedSkillAssets, withSkillSaveLock } from '../skillAssetPreservation.js'
import {
  bumpPatch,
  compareSemver,
  formatFrontmatter,
  isValidVersion,
  normalizeSkillPriority,
  parseFrontmatter,
  trimIncompleteUtf8End,
  validateSkillName,
} from './frontmatterCodec.js'
import {
  defaultAgentScope,
  getDefaultAgentId,
  normalizeSkillAgentScope,
  validateSkillAgentScope,
} from './skillScope.js'
import {
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_FILE_READ_BYTES,
  MAX_SKILL_HISTORY_VERSIONS,
  SKILL_AGENT_SCOPE_FILE,
  SKILL_BINARY_EXTENSIONS,
  SKILL_BINARY_SNIFF_BYTES,
  type SkillContent,
  type SkillFileReadResult,
  type SkillFrontmatter,
  type SkillLayer,
  type SkillMetadata,
  type SkillSaveOptions,
  type SkillScopeMode,
  type SkillSource,
  type SkillStoreCompatOptions,
  type SkillStoreOptions,
  type SkillViewOptions,
  VALID_AGENT_ID_RE,
} from './types.js'

export class SkillStore {
  private readonly storagePaths: Pick<
    typeof paths,
    'home' | 'agentsDir' | 'agentSkillsDir' | 'agentSeedSkillsDir'
  >
  private readonly agentId: string
  /** Absolute, realpath-resolved baseline root (platform ro), or null. */
  private readonly baselineRoot: string | null
  /** Absolute, realpath-resolved per-agent seed root (platform ro), or null. */
  private readonly agentSeedRoot: string | null
  /** Absolute (lexically resolved) shared root, or null. May not exist yet. */
  private readonly sharedRoot: string | null
  /** Absolute, realpath-resolved hub root (marketplace-installed skills, ro), or null. */
  private readonly hubRoot: string | null
  /** Absolute project overlay root, or null. */
  private readonly projectRoot: string | null
  /** name → relativePath → sha256 for project overlay (fail-closed when empty). */
  private readonly projectSkillFiles: ReadonlyMap<string, ReadonlyMap<string, string>> | null
  /** Aggregate all agents' legacy dirs on read (user-level surface). */
  private readonly aggregateLegacy: boolean
  /** True iff writes/deletes should target the shared root. */
  private readonly writesToShared: boolean
  /** Shared layer is editable from this store (management/default agent), or read-only (specialists). */
  private readonly sharedWritable: boolean
  /** Runtime filters shared/hub by agent scope; management sees all. */
  private readonly scopeMode: SkillScopeMode
  /** A4 identity-compat wiring, or null (pre-A4 behavior). */
  private readonly compat: SkillStoreCompatOptions | null
  /** Absolute write target: shared (when sharedRoot set) else per-agent legacy dir
   * (with compat: the registered localSkillStorageId dir, never the canonical's). */
  private readonly writeRoot: string

  constructor(agentId: string, opts: SkillStoreOptions = {}) {
    this.storagePaths = opts.authorityPaths ?? paths
    if (!agentId || !VALID_AGENT_ID_RE.test(agentId)) {
      throw new Error(`invalid agentId: ${agentId}`)
    }
    this.agentId = agentId

    // --- baseline (ro, must exist when provided) ---
    this.baselineRoot =
      opts.baselineDir != null ? resolveExistingDir(opts.baselineDir, 'baselineDir') : null

    // --- agent-seed (ro, missing tolerated; not loaded in aggregate mode) ---
    if (opts.agentSeedDir != null && !opts.aggregateLegacy) {
      if (!isAbsolute(opts.agentSeedDir)) {
        throw new Error(`agentSeedDir must be an absolute path: ${opts.agentSeedDir}`)
      }
      this.agentSeedRoot = existsSync(opts.agentSeedDir)
        ? resolveExistingDir(opts.agentSeedDir, 'agentSeedDir')
        : null
    } else {
      this.agentSeedRoot = null
    }

    // --- shared (rw, may not exist yet; must resolve within HOME) ---
    if (opts.sharedDir != null) {
      const sd = opts.sharedDir
      if (!isAbsolute(sd)) {
        throw new Error(`sharedDir must be an absolute path: ${sd}`)
      }
      const resolved = existsSync(sd) ? realpathSync(sd) : resolve(sd)
      const homeResolved = existsSync(this.storagePaths.home)
        ? realpathSync(this.storagePaths.home)
        : resolve(this.storagePaths.home)
      if (resolved !== homeResolved && !resolved.startsWith(homeResolved + sep)) {
        throw new Error(`sharedDir must resolve within home (${this.storagePaths.home}): ${sd}`)
      }
      this.sharedRoot = resolved
    } else {
      this.sharedRoot = null
    }

    // --- project overlay (ro; missing tolerated; must stay under HOME/projects) ---
    if (opts.projectDir != null) {
      if (!isAbsolute(opts.projectDir)) {
        throw new Error(`projectDir must be an absolute path: ${opts.projectDir}`)
      }
      this.projectRoot = existsSync(opts.projectDir)
        ? resolveExistingDir(opts.projectDir, 'projectDir')
        : resolve(opts.projectDir)
      const homeResolved = existsSync(this.storagePaths.home)
        ? realpathSync(this.storagePaths.home)
        : resolve(this.storagePaths.home)
      const projectsRoot = join(homeResolved, 'projects')
      const resolved = existsSync(this.projectRoot)
        ? realpathSync(this.projectRoot)
        : this.projectRoot
      if (resolved !== projectsRoot && !resolved.startsWith(projectsRoot + sep)) {
        throw new Error(`projectDir must resolve within ${projectsRoot}: ${opts.projectDir}`)
      }
      this.projectSkillFiles = opts.projectSkillFiles ?? null
    } else {
      this.projectRoot = null
      this.projectSkillFiles = null
    }

    // --- hub (ro marketplace-installed; missing tolerated; must resolve within HOME) ---
    if (opts.hubDir != null && existsSync(opts.hubDir)) {
      if (!isAbsolute(opts.hubDir)) {
        throw new Error(`hubDir must be an absolute path: ${opts.hubDir}`)
      }
      const resolved = realpathSync(opts.hubDir)
      const homeResolved = existsSync(this.storagePaths.home)
        ? realpathSync(this.storagePaths.home)
        : resolve(this.storagePaths.home)
      if (resolved !== homeResolved && !resolved.startsWith(homeResolved + sep)) {
        throw new Error(
          `hubDir must resolve within home (${this.storagePaths.home}): ${opts.hubDir}`,
        )
      }
      this.hubRoot = resolved
    } else {
      this.hubRoot = null
    }

    this.aggregateLegacy = Boolean(opts.aggregateLegacy)
    if (this.aggregateLegacy && !this.sharedRoot) {
      throw new Error('aggregateLegacy requires sharedDir')
    }
    this.sharedWritable = opts.sharedWritable !== false
    this.scopeMode = opts.scopeMode ?? 'runtime'
    this.writesToShared = this.sharedRoot != null && this.sharedWritable
    this.compat = opts.compat ?? null

    if (this.compat) {
      const p = this.compat.profile
      if (agentId !== p.canonicalAgentId) {
        throw new IdentityAssetsError(
          'COMPAT_CONFIG_CONFLICT',
          `compat skill store must run as canonical '${p.canonicalAgentId}' (got '${agentId}'); legacy '${p.legacyAgentId}' is not an execution identity`,
        )
      }
      if (!VALID_AGENT_ID_RE.test(p.localSkillStorageId)) {
        throw new IdentityAssetsError(
          'COMPAT_CONFIG_CONFLICT',
          `invalid localSkillStorageId: ${p.localSkillStorageId}`,
        )
      }
      if (this.aggregateLegacy || agentId === getDefaultAgentId()) {
        throw new IdentityAssetsError(
          'COMPAT_CONFIG_CONFLICT',
          'compat skill store is only for specialized (non-aggregate) agents, not the default aggregator',
        )
      }
      if (this.writesToShared) {
        throw new IdentityAssetsError(
          'COMPAT_CONFIG_CONFLICT',
          'compat store private write target must be the registered legacy dir, not the shared root',
        )
      }
    }

    this.writeRoot = this.writesToShared
      ? (this.sharedRoot as string)
      : this.compat
        ? this.storagePaths.agentSkillsDir(this.compat.profile.localSkillStorageId)
        : this.storagePaths.agentSkillsDir(agentId)
  }

  /** Canonical agent's own private skills root, when it exists (compat conflict detection only). */
  private compatCanonicalPrivateRoot(): string | null {
    if (!this.compat) return null
    const root = this.storagePaths.agentSkillsDir(this.compat.profile.canonicalAgentId)
    return existsSync(root) ? root : null
  }

  /**
   * Fail-closed same-name guard between the canonical agent's own private dir
   * and the registered legacy private dir.
   */
  private assertNoCompatSkillConflict(name?: string): void {
    if (!this.compat) return
    const canonicalRoot = this.compatCanonicalPrivateRoot()
    if (!canonicalRoot) return
    const registeredRoot = this.storagePaths.agentSkillsDir(
      this.compat.profile.localSkillStorageId,
    )
    const names = name ? [name] : readdirSyncDirs(canonicalRoot)
    const conflicts = names.filter(
      (n) =>
        existsSync(join(canonicalRoot, n, 'SKILL.md')) &&
        existsSync(join(registeredRoot, n, 'SKILL.md')),
    )
    if (conflicts.length > 0) {
      throw new IdentityAssetsError(
        'COMPAT_SKILL_CONFLICT',
        `same-named private skill(s) exist in both the canonical private dir and the registered legacy dir: ${conflicts.join(', ')} (${canonicalRoot} vs ${registeredRoot}); resolve explicitly — no scan-order override, no silent overwrite`,
      )
    }
  }

  /** Legacy roots: per-agent dir, or every agent's dir in aggregate mode. */
  private async legacyRoots(): Promise<Array<{ root: string; agentId: string }>> {
    if (!this.aggregateLegacy) {
      if (this.compat) {
        return [
          {
            root: this.storagePaths.agentSkillsDir(this.compat.profile.localSkillStorageId),
            agentId: this.compat.profile.localSkillStorageId,
          },
        ]
      }
      return [{ root: this.storagePaths.agentSkillsDir(this.agentId), agentId: this.agentId }]
    }
    const agentsDir = this.storagePaths.agentsDir
    if (!existsSync(agentsDir)) return []
    let entries: Dirent[]
    try {
      entries = await readdir(agentsDir, { withFileTypes: true })
    } catch {
      return []
    }
    const roots: Array<{ root: string; agentId: string }> = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!VALID_AGENT_ID_RE.test(entry.name)) continue
      roots.push({ root: this.storagePaths.agentSkillsDir(entry.name), agentId: entry.name })
    }
    return roots.sort((a, b) => a.agentId.localeCompare(b.agentId))
  }

  async list(opts: SkillViewOptions = {}): Promise<SkillMetadata[]> {
    this.assertNoCompatSkillConflict()
    const includePlatform = opts.includePlatform !== false
    const result: SkillMetadata[] = []
    const seen = new Set<string>()
    const push = (items: SkillMetadata[]) => {
      for (const item of items) {
        if (seen.has(item.name)) continue
        seen.add(item.name)
        result.push(item)
      }
    }
    if (includePlatform && this.baselineRoot) {
      const snapshot = currentCodingSuite(this.baselineRoot)
      if (snapshot) {
        const fresh = await this.scanRoot(snapshot, 'platform', 'platform', false)
        push(fresh.filter(skill => skill.name === 'coding-suite'))
      }
      push(await this.scanRoot(this.baselineRoot, 'platform', 'platform', false))
    }
    if (includePlatform && this.agentSeedRoot) {
      push(await this.scanRoot(this.agentSeedRoot, 'platform', 'agent-seed', false))
    }
    if (this.projectRoot) {
      push(await this.scanRoot(this.projectRoot, 'user', 'project', false))
    }
    if (this.sharedRoot) {
      push(await this.scanRoot(this.sharedRoot, 'user', 'shared', this.sharedWritable))
    }
    const legacyWritable = !this.writesToShared
    for (const legacyRoot of await this.legacyRoots()) {
      push(
        await this.scanRoot(
          legacyRoot.root,
          'user',
          'legacy',
          this.compat ? legacyWritable : legacyWritable && legacyRoot.agentId === this.agentId,
          legacyRoot.agentId,
        ),
      )
    }
    if (this.hubRoot) {
      push(await this.scanRoot(this.hubRoot, 'user', 'hub', false))
    }
    return result.sort((a, b) => a.name.localeCompare(b.name))
  }

  private async scanRoot(
    rootDir: string,
    source: SkillSource,
    layer: SkillLayer,
    writable: boolean,
    ownerAgentId?: string,
  ): Promise<SkillMetadata[]> {
    if (!existsSync(rootDir)) return []
    let entries: Dirent[]
    try {
      entries = await readdir(rootDir, { withFileTypes: true })
    } catch {
      return []
    }
    const result: SkillMetadata[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.')) continue
      const skillMd = join(rootDir, entry.name, 'SKILL.md')
      try {
        const raw = await this.safeReadFile(skillMd, rootDir)
        if (!raw) continue
        if (layer === 'project' && !this.projectOverlayTreeOk(entry.name)) continue
        const { meta } = parseFrontmatter(raw)
        if (!meta.name || !meta.description) continue
        const agentIds = await this.agentScopeForLayer(rootDir, entry.name, layer, ownerAgentId)
        if (!this.scopeAllows(layer, agentIds)) continue
        result.push({
          name: meta.name,
          description: meta.description,
          version: meta.version,
          tags: Array.isArray(meta.tags) ? meta.tags : undefined,
          related_skills: Array.isArray(meta.related_skills) ? meta.related_skills : undefined,
          created_at: meta.created_at,
          updated_at: meta.updated_at,
          priority: normalizeSkillPriority(meta.priority),
          path: join(rootDir, entry.name),
          source,
          layer,
          writable,
          agentIds,
        })
      } catch {
        /* ignore unreadable skill entry */
      }
    }
    return result
  }

  private async agentScopeForLayer(
    rootDir: string,
    name: string,
    layer: SkillLayer,
    ownerAgentId?: string,
  ): Promise<string[]> {
    if (layer === 'legacy' && ownerAgentId) return [ownerAgentId]
    if (layer === 'agent-seed') return [this.agentId]
    if (layer === 'project') {
      const raw = await this.safeReadFile(join(rootDir, name, SKILL_AGENT_SCOPE_FILE), rootDir)
      if (!raw) return [this.agentId]
      try {
        const parsed = JSON.parse(raw) as { agentIds?: unknown }
        return normalizeSkillAgentScope(parsed.agentIds, [this.agentId])
      } catch {
        return [this.agentId]
      }
    }
    if (layer === 'shared' || layer === 'hub') {
      const raw = await this.safeReadFile(join(rootDir, name, SKILL_AGENT_SCOPE_FILE), rootDir)
      if (!raw) return defaultAgentScope()
      try {
        const parsed = JSON.parse(raw) as { agentIds?: unknown }
        return normalizeSkillAgentScope(parsed.agentIds, defaultAgentScope())
      } catch {
        return defaultAgentScope()
      }
    }
    return defaultAgentScope()
  }

  private scopeAllows(layer: SkillLayer, agentIds: readonly string[]): boolean {
    if (this.scopeMode === 'management') return true
    if (layer === 'project') return agentIds.includes(this.agentId)
    if (layer === 'shared') {
      if (agentIds.includes(this.agentId)) return true
      return Boolean(this.compat && agentIds.includes(this.compat.profile.localSkillStorageId))
    }
    if (layer === 'hub') return agentIds.includes(this.agentId)
    return true
  }

  private projectOverlayTreeOk(name: string): boolean {
    if (!this.projectSkillFiles || this.projectSkillFiles.size === 0) return false
    const expected = this.projectSkillFiles.get(name)
    if (!expected || !this.projectRoot) return false
    const hashed = hashSkillTree(join(this.projectRoot, name))
    if (!hashed.ok) return false
    if (hashed.files.length !== expected.size) return false
    for (const f of hashed.files) {
      if (expected.get(f.relativePath) !== f.sha256) return false
    }
    return true
  }

  protected projectOverlayFileOk(
    name: string,
    relativePath: string,
    raw: string | Buffer,
  ): boolean {
    if (!this.projectOverlayTreeOk(name)) return false
    const expected = this.projectSkillFiles?.get(name)?.get(relativePath)
    if (!expected) return false
    const actual = createHash('sha256').update(raw).digest('hex')
    return actual === expected
  }

  private async safeReadFile(filePath: string, rootDir: string): Promise<string | null> {
    if (!existsSync(filePath)) return null
    const fileStat = await lstat(filePath)
    if (!fileStat.isFile()) return null
    const realFile = await realpath(filePath)
    const realRoot = await realpath(rootDir)
    if (!realFile.startsWith(realRoot + sep)) return null
    return await readFile(realFile, 'utf-8')
  }

  private async safeReadFileWithMeta(
    filePath: string,
    rootDir: string,
    maxBytes = MAX_SKILL_FILE_READ_BYTES,
  ): Promise<SkillFileReadResult | null> {
    if (!existsSync(filePath)) return null
    const fileStat = await lstat(filePath)
    if (!fileStat.isFile()) return null
    const realFile = await realpath(filePath)
    const realRoot = await realpath(rootDir)
    if (!realFile.startsWith(realRoot + sep)) return null
    const size = fileStat.size
    const ext = extname(realFile).toLowerCase()
    if (SKILL_BINARY_EXTENSIONS.has(ext)) {
      return { content: '', size, isBinary: true, truncated: false }
    }
    const cap = Math.max(1, Math.floor(maxBytes))
    const toRead = Math.min(size, cap)
    if (toRead === 0) {
      return { content: '', size: 0, isBinary: false, truncated: false }
    }
    const fh = await open(realFile, 'r')
    try {
      const buf = Buffer.allocUnsafe(toRead)
      let offset = 0
      while (offset < toRead) {
        const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      const slice = buf.subarray(0, offset)
      const sniffEnd = Math.min(slice.length, SKILL_BINARY_SNIFF_BYTES)
      for (let i = 0; i < sniffEnd; i += 1) {
        if (slice[i] === 0x00) {
          return { content: '', size, isBinary: true, truncated: false }
        }
      }
      const truncated = size > cap
      const textBuf = truncated ? trimIncompleteUtf8End(slice) : slice
      return {
        content: textBuf.toString('utf-8'),
        size,
        isBinary: false,
        truncated,
      }
    } finally {
      await fh.close()
    }
  }

  private async rootHas(rootDir: string | null, name: string): Promise<boolean> {
    if (!rootDir) return false
    const v = validateSkillName(name)
    if (!v.ok) return false
    if (!existsSync(rootDir)) return false
    const skillMd = join(rootDir, name, 'SKILL.md')
    const raw = await this.safeReadFile(skillMd, rootDir)
    return raw !== null
  }

  private async scopedRootHas(
    rootDir: string | null,
    name: string,
    layer: SkillLayer,
    ownerAgentId?: string,
  ): Promise<boolean> {
    if (!(await this.rootHas(rootDir, name)) || !rootDir) return false
    const agentIds = await this.agentScopeForLayer(rootDir, name, layer, ownerAgentId)
    return this.scopeAllows(layer, agentIds)
  }

  private async anyAgentSeedHas(name: string): Promise<boolean> {
    if (!validateSkillName(name).ok) return false
    const agentsDir = this.storagePaths.agentsDir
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
      if (await this.rootHas(this.storagePaths.agentSeedSkillsDir(entry.name), name)) return true
    }
    return false
  }

  async view(
    name: string,
    subfile?: string,
    opts: SkillViewOptions = {},
  ): Promise<SkillContent | string | null> {
    const includePlatform = opts.includePlatform !== false
    const v = validateSkillName(name)
    if (!v.ok) return null
    this.assertNoCompatSkillConflict(name)
    const snapshot = includePlatform && name === 'coding-suite' ? currentCodingSuite(this.baselineRoot) : null
    const baseline = snapshot ?? this.baselineRoot
    if (includePlatform && (await this.rootHas(baseline, name))) {
      return this.viewFromRoot(
        name,
        subfile,
        baseline as string,
        'platform',
        'platform',
        false,
      )
    }
    if (includePlatform && (await this.rootHas(this.agentSeedRoot, name))) {
      return this.viewFromRoot(
        name,
        subfile,
        this.agentSeedRoot as string,
        'platform',
        'agent-seed',
        false,
      )
    }
    if (await this.scopedRootHas(this.projectRoot, name, 'project')) {
      if (this.projectOverlayTreeOk(name)) {
        if (subfile) {
          const rel = subfile.split('\\').join('/').replace(/^\.\//, '')
          if (rel.includes('..') || !this.projectSkillFiles?.get(name)?.has(rel)) return null
          return this.safeReadFile(
            join(this.projectRoot as string, name, rel),
            this.projectRoot as string,
          )
        }
        return this.viewFromRoot(
          name,
          subfile,
          this.projectRoot as string,
          'user',
          'project',
          false,
        )
      }
    }
    if (await this.scopedRootHas(this.sharedRoot, name, 'shared')) {
      return this.viewFromRoot(
        name,
        subfile,
        this.sharedRoot as string,
        'user',
        'shared',
        this.sharedWritable,
      )
    }
    const legacyWritable = !this.writesToShared
    for (const legacyRoot of await this.legacyRoots()) {
      if (await this.scopedRootHas(legacyRoot.root, name, 'legacy', legacyRoot.agentId)) {
        return this.viewFromRoot(
          name,
          subfile,
          legacyRoot.root,
          'user',
          'legacy',
          this.compat ? legacyWritable : legacyWritable && legacyRoot.agentId === this.agentId,
          legacyRoot.agentId,
        )
      }
    }
    if (await this.scopedRootHas(this.hubRoot, name, 'hub')) {
      return this.viewFromRoot(name, subfile, this.hubRoot as string, 'user', 'hub', false)
    }
    return null
  }

  async viewFile(
    name: string,
    subfile: string,
    opts: SkillViewOptions & { maxBytes?: number } = {},
  ): Promise<SkillFileReadResult | null> {
    const includePlatform = opts.includePlatform !== false
    const v = validateSkillName(name)
    if (!v.ok || !subfile) return null
    this.assertNoCompatSkillConflict(name)
    const readFromRoot = async (rootDir: string): Promise<SkillFileReadResult | null> => {
      const base = resolve(join(rootDir, name))
      const lexicalPath = resolve(base, subfile)
      if (!lexicalPath.startsWith(base + sep)) return null
      return this.safeReadFileWithMeta(lexicalPath, rootDir, opts.maxBytes)
    }
    const snapshot = includePlatform && name === 'coding-suite' ? currentCodingSuite(this.baselineRoot) : null
    const baseline = snapshot ?? this.baselineRoot
    if (includePlatform && (await this.rootHas(baseline, name))) {
      return readFromRoot(baseline as string)
    }
    if (includePlatform && (await this.rootHas(this.agentSeedRoot, name))) {
      return readFromRoot(this.agentSeedRoot as string)
    }
    if (await this.scopedRootHas(this.projectRoot, name, 'project')) {
      if (this.projectOverlayTreeOk(name)) {
        const rel = subfile.split('\\').join('/').replace(/^\.\//, '')
        if (rel.includes('..') || !this.projectSkillFiles?.get(name)?.has(rel)) return null
        return this.safeReadFileWithMeta(
          join(this.projectRoot as string, name, rel),
          this.projectRoot as string,
          opts.maxBytes,
        )
      }
    }
    if (await this.scopedRootHas(this.sharedRoot, name, 'shared')) {
      return readFromRoot(this.sharedRoot as string)
    }
    for (const legacyRoot of await this.legacyRoots()) {
      if (await this.scopedRootHas(legacyRoot.root, name, 'legacy', legacyRoot.agentId)) {
        return readFromRoot(legacyRoot.root)
      }
    }
    if (await this.scopedRootHas(this.hubRoot, name, 'hub')) {
      return readFromRoot(this.hubRoot as string)
    }
    return null
  }

  private async viewFromRoot(
    name: string,
    subfile: string | undefined,
    rootDir: string,
    source: SkillSource,
    layer: SkillLayer,
    writable: boolean,
    ownerAgentId?: string,
  ): Promise<SkillContent | string | null> {
    if (subfile) {
      const base = resolve(join(rootDir, name))
      const lexicalPath = resolve(base, subfile)
      if (!lexicalPath.startsWith(base + sep)) return null
      return await this.safeReadFile(lexicalPath, rootDir)
    }
    const skillMd = join(rootDir, name, 'SKILL.md')
    const raw = await this.safeReadFile(skillMd, rootDir)
    if (!raw) return null
    const { meta, body } = parseFrontmatter(raw)
    if (!meta.name || !meta.description) return null
    const files = await this.listSkillFiles(rootDir, name)
    const agentIds = await this.agentScopeForLayer(rootDir, name, layer, ownerAgentId)
    return {
      name: meta.name,
      description: meta.description,
      version: meta.version,
      tags: Array.isArray(meta.tags) ? meta.tags : undefined,
      related_skills: Array.isArray(meta.related_skills) ? meta.related_skills : undefined,
      created_at: meta.created_at,
      updated_at: meta.updated_at,
      priority: normalizeSkillPriority(meta.priority),
      path: join(rootDir, name),
      body,
      rawContent: raw,
      source,
      layer,
      writable,
      agentIds,
      files,
    }
  }

  private async listSkillFiles(rootDir: string, name: string): Promise<string[]> {
    const base = join(rootDir, name)
    if (!existsSync(base)) return []
    let realBase: string
    try {
      realBase = await realpath(base)
    } catch {
      return []
    }
    const out: string[] = []
    const MAX = 200
    const contained = (real: string) => real === realBase || real.startsWith(realBase + sep)
    const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (depth > 6 || out.length >= MAX) return
      let dh: Dir
      try {
        dh = await opendir(dir)
      } catch {
        return
      }
      for await (const entry of dh) {
        if (out.length >= MAX) break
        if (entry.name.startsWith('.')) continue
        const childRel = rel ? `${rel}/${entry.name}` : entry.name
        const childAbs = join(dir, entry.name)
        try {
          const real = await realpath(childAbs)
          if (!contained(real)) continue
          if (entry.isDirectory()) await walk(childAbs, childRel, depth + 1)
          else if (entry.isFile()) out.push(childRel)
        } catch {
          /* ignore transient entry error */
        }
      }
    }
    await walk(base, '', 0)
    return out.sort()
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
    return this.writeAgentScope(this.sharedRoot, name, scopeCheck.agentIds)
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
    if (await this.rootHas(this.baselineRoot, meta.name)) {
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
    if (this.writesToShared && (await this.anyAgentSeedHas(meta.name))) {
      return {
        ok: false,
        error: `name '${meta.name}' reserved for a platform agent-seed skill — choose a different name`,
      }
    }
    if (!meta.description || meta.description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
      return { ok: false, error: `description required, max ${MAX_SKILL_DESCRIPTION_LENGTH} chars` }
    }
    if (meta.version && !isValidVersion(meta.version)) {
      return { ok: false, error: 'invalid version format (expected N.N.N)' }
    }

    const ensured = await this.ensureWriteRoot()
    if (!ensured.ok) return ensured

    return withSkillSaveLock(this.writeRoot, meta.name, async () => {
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
    })
  }

  async saveAuxFile(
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
    if (!meta.name || !meta.description) return { ok: false, error: 'invalid skill content' }
    const { version: _discarded, ...metaWithoutVersion } = meta as SkillFrontmatter & {
      version?: string
    }
    return this.save(metaWithoutVersion as SkillFrontmatter, body)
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

  async delete(name: string): Promise<{ ok: boolean; error?: string; note?: string }> {
    const v = validateSkillName(name)
    if (!v.ok) return { ok: false, error: v.error }
    this.assertNoCompatSkillConflict(name)

    const baselineExists = await this.rootHas(this.baselineRoot, name)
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
    }

    let legacyRemoved = 0
    if (this.writesToShared) {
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

function readdirSyncDirs(rootDir: string): string[] {
  try {
    return readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
  } catch {
    return []
  }
}

function resolveExistingDir(dir: string, label: string): string {
  if (!isAbsolute(dir)) {
    throw new Error(`${label} must be an absolute path: ${dir}`)
  }
  let st: Stats
  try {
    st = statSync(dir)
  } catch (err: unknown) {
    throw new Error(`${label} stat failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!st.isDirectory()) {
    throw new Error(`${label} is not a directory: ${dir}`)
  }
  try {
    return realpathSync(dir)
  } catch (err: unknown) {
    throw new Error(`${label} realpath failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function buildAgentSkillStoreWithEnv(
  agentId: string,
  env: { baselineDir: string | undefined; defaultAgentId: string },
  compat?: SkillStoreCompatOptions,
): SkillStore {
  const { baselineDir, defaultAgentId } = env
  const hubDir = join(paths.hubDir, 'skills')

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
      })
    } catch {
      try {
        return new SkillStore(agentId, { sharedDir, aggregateLegacy: true, hubDir })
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
  try {
    return new SkillStore(agentId, {
      baselineDir,
      sharedDir,
      aggregateLegacy: true,
      hubDir,
      scopeMode: 'management',
    })
  } catch {
    try {
      return new SkillStore(agentId, {
        sharedDir,
        aggregateLegacy: true,
        hubDir,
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
