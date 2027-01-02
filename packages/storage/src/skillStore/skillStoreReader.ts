import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import {
  type Dir,
  type Dirent,
  existsSync,
  readdirSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs'
import { lstat, open, opendir, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { IdentityAssetsError } from '../identityCompatAssets.js'
import { paths } from '../paths.js'
import { currentCodingSuite } from './codingSuiteSnapshot.js'
import { currentSkillManuals, trustedManualFile } from './skillManualSnapshot.js'
import { hashSkillTree } from '../projectSkillLedger.js'
import {
  compareSemver,
  isValidVersion,
  normalizeSkillPriority,
  parseFrontmatter,
  trimIncompleteUtf8End,
  validateSkillName,
} from './frontmatterCodec.js'
import { defaultAgentScope, getDefaultAgentId, normalizeSkillAgentScope } from './skillScope.js'
import {
  MAX_SKILL_FILE_READ_BYTES,
  SKILL_AGENT_SCOPE_FILE,
  SKILL_BINARY_EXTENSIONS,
  SKILL_BINARY_SNIFF_BYTES,
  type SkillContent,
  type SkillFileReadResult,
  type SkillLayer,
  type SkillMetadata,
  type SkillScopeMode,
  type SkillSource,
  type SkillStoreCompatOptions,
  type SkillStoreOptions,
  type SkillViewOptions,
  VALID_AGENT_ID_RE,
} from './types.js'
import { readIndexEntriesInOrder } from '../orderedIndexReads.js'

const platformRead = new AsyncLocalStorage<{
  store: SkillStoreReader
  baseline: string | null
  codingSuite: string | null
}>()

/** Shared read side for the public SkillStore. Writes stay in the concrete store. */
export abstract class SkillStoreReader {
  protected readonly storagePaths: Pick<
    typeof paths,
    'home' | 'agentsDir' | 'agentSkillsDir' | 'agentSeedSkillsDir'
  >
  private readonly agentId: string
  /** Absolute, realpath-resolved baseline root (platform ro), or null. */
  protected readonly baselineRoot: string | null
  private readonly baselineDir: string | undefined
  /** Absolute, realpath-resolved per-agent seed root (platform ro), or null. */
  protected readonly agentSeedRoot: string | null
  /** Absolute (lexically resolved) shared root, or null. May not exist yet. */
  protected readonly sharedRoot: string | null
  /** Absolute, realpath-resolved hub root (marketplace-installed skills, ro), or null. */
  private readonly hubRoot: string | null
  /** Optional Codex native plugins root (~/.codex/plugins, ro; resolved lazily), or null. */
  private readonly codexPluginsDir: string | null
  /** Absolute project overlay root, or null. */
  private readonly projectRoot: string | null
  /** name → relativePath → sha256 for project overlay (fail-closed when empty). */
  private readonly projectSkillFiles: ReadonlyMap<string, ReadonlyMap<string, string>> | null
  /** Aggregate all agents' legacy dirs on read (user-level surface). */
  private readonly aggregateLegacy: boolean
  /** True iff writes/deletes should target the shared root. */
  protected readonly writesToShared: boolean
  /** Shared layer is editable from this store (management/default agent), or read-only (specialists). */
  private readonly sharedWritable: boolean
  /** Runtime filters shared/hub by agent scope; management sees all. */
  private readonly scopeMode: SkillScopeMode
  /** A4 identity-compat wiring, or null (pre-A4 behavior). */
  private readonly compat: SkillStoreCompatOptions | null
  /** Absolute write target: shared (when sharedRoot set) else per-agent legacy dir
   * (with compat: the registered localSkillStorageId dir, never the canonical's). */
  protected readonly writeRoot: string

  constructor(agentId: string, opts: SkillStoreOptions = {}) {
    this.storagePaths = opts.authorityPaths ?? paths
    if (!agentId || !VALID_AGENT_ID_RE.test(agentId)) {
      throw new Error(`invalid agentId: ${agentId}`)
    }
    this.agentId = agentId

    // --- baseline (ro, must exist when provided) ---
    this.baselineDir = opts.baselineDir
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

    // --- codex native plugins (ro; missing tolerated; resolved lazily on read) ---
    if (opts.codexPluginsDir != null) {
      if (!isAbsolute(opts.codexPluginsDir)) {
        throw new Error(`codexPluginsDir must be an absolute path: ${opts.codexPluginsDir}`)
      }
      this.codexPluginsDir = resolve(opts.codexPluginsDir)
    } else {
      this.codexPluginsDir = null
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
  protected assertNoCompatSkillConflict(name?: string): void {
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
  protected async legacyRoots(): Promise<Array<{ root: string; agentId: string }>> {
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

  // A daemon can keep a single SkillStore for many turns. Never pin a
  // publication in its constructor, nor overlay a new chapter onto an old tree.
  protected publishedBaseline(): string | null {
    return this.baselineDir === this.baselineRoot ? currentSkillManuals(this.baselineDir) : null
  }

  private platformRoots() {
    const pinned = platformRead.getStore()
    if (pinned?.store === this) return pinned
    const baseline = this.publishedBaseline() ?? this.baselineRoot
    return { store: this, baseline, codingSuite: currentCodingSuite(baseline) }
  }

  /** Keep alias lookup, the manual and all referenced sections on one publication. */
  withPlatformRead<T>(read: () => T): T {
    return platformRead.run(this.platformRoots(), read)
  }

  private baselineFor(name: string): string | null {
    const { baseline, codingSuite } = this.platformRoots()
    return name === 'coding-suite' ? codingSuite ?? baseline : baseline
  }

  // Writes use current ownership even inside an older read scope. Keep mount-
  // only names protected across updates and rollback as well.
  protected async baselineHas(name: string): Promise<boolean> {
    const active = this.publishedBaseline()
    return (await this.rootHas(active, name)) || this.rootHas(this.baselineRoot, name)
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
      const { baseline, codingSuite } = this.platformRoots()
      if (codingSuite) {
        const fresh = await this.scanRoot(codingSuite, 'platform', 'platform', false)
        push(fresh.filter(skill => skill.name === 'coding-suite'))
      }
      if (baseline) push(await this.scanRoot(baseline, 'platform', 'platform', false))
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
    for (const skillsRoot of await this.codexPluginSkillRoots()) {
      push(await this.scanRoot(skillsRoot, 'user', 'codex-plugin', false))
    }
    return result.sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * Read-only discovery of installed Codex native plugin skill directories under
   * `~/.codex/plugins/cache/<market>/<plugin>/<version>/skills` and
   * `~/.codex/plugins/<plugin>/skills`, respecting explicit `enabled = false`
   * entries in sibling `~/.codex/config.toml`.
   */
  private async codexPluginSkillRoots(): Promise<string[]> {
    if (!this.codexPluginsDir || !existsSync(this.codexPluginsDir)) return []
    let realPluginsRoot: string
    try {
      realPluginsRoot = await realpath(this.codexPluginsDir)
    } catch {
      return []
    }
    const disabled = await readDisabledCodexPlugins(dirname(realPluginsRoot))
    const roots: string[] = []
    const addSkillsDir = async (candidate: string) => {
      if (!existsSync(candidate)) return
      try {
        const st = await lstat(candidate)
        if (!st.isDirectory()) return
        const real = await realpath(candidate)
        if (!real.startsWith(realPluginsRoot + sep)) return
        roots.push(real)
      } catch {
        /* ignore unreadable plugin directory */
      }
    }

    const cacheDir = join(realPluginsRoot, 'cache')
    if (existsSync(cacheDir)) {
      const markets = await readdirDirsSorted(cacheDir)
      for (const market of markets) {
        const marketDir = join(cacheDir, market)
        const plugins = await readdirDirsSorted(marketDir)
        for (const plugin of plugins) {
          if (disabled.has(`${plugin}@${market}`) || disabled.has(plugin)) continue
          const pluginDir = join(marketDir, plugin)
          const versions = await readdirDirsSorted(pluginDir)
          if (versions.length === 0) continue
          const latest = pickLatestVersionDir(versions)
          await addSkillsDir(join(pluginDir, latest, 'skills'))
        }
      }
    }

    const topDirs = await readdirDirsSorted(realPluginsRoot)
    for (const name of topDirs) {
      if (name === 'cache' || disabled.has(name)) continue
      await addSkillsDir(join(realPluginsRoot, name, 'skills'))
    }
    return roots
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
    const dirs = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    const rows = await readIndexEntriesInOrder(dirs, async (entry): Promise<SkillMetadata | null> => {
      const skillMd = join(rootDir, entry.name, 'SKILL.md')
      try {
        const raw = await this.safeReadFile(skillMd, rootDir)
        if (!raw) return null
        if (layer === 'project' && !this.projectOverlayTreeOk(entry.name)) return null
        const { meta } = parseFrontmatter(raw)
        if (!meta.name || !meta.description) return null
        const agentIds = await this.agentScopeForLayer(rootDir, entry.name, layer, ownerAgentId)
        if (!this.scopeAllows(layer, agentIds)) return null
        return {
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
        }
      } catch {
        return null // An unreadable entry never suppresses its siblings.
      }
    })
    return rows.filter((row): row is SkillMetadata => row !== null)
  }

  protected async agentScopeForLayer(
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

  protected async safeReadFile(filePath: string, rootDir: string): Promise<string | null> {
    if (!existsSync(filePath)) return null
    const fileStat = await lstat(filePath)
    if (!fileStat.isFile()) return null
    const realFile = await realpath(filePath)
    const realRoot = await realpath(rootDir)
    if (!realFile.startsWith(realRoot + sep) || !trustedManualFile(rootDir, filePath, realFile, fileStat)) return null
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
    if (!realFile.startsWith(realRoot + sep) || !trustedManualFile(rootDir, filePath, realFile, fileStat)) return null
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

  protected async rootHas(rootDir: string | null, name: string): Promise<boolean> {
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

  async view(
    name: string,
    subfile?: string,
    opts: SkillViewOptions = {},
  ): Promise<SkillContent | string | null> {
    const includePlatform = opts.includePlatform !== false
    const v = validateSkillName(name)
    if (!v.ok) return null
    this.assertNoCompatSkillConflict(name)
    const baseline = includePlatform ? this.baselineFor(name) : null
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
    for (const skillsRoot of await this.codexPluginSkillRoots()) {
      if (await this.rootHas(skillsRoot, name)) {
        return this.viewFromRoot(name, subfile, skillsRoot, 'user', 'codex-plugin', false)
      }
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
    const baseline = includePlatform ? this.baselineFor(name) : null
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
    for (const skillsRoot of await this.codexPluginSkillRoots()) {
      if (await this.rootHas(skillsRoot, name)) {
        return readFromRoot(skillsRoot)
      }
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

async function readdirDirsSorted(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

function pickLatestVersionDir(versions: string[]): string {
  const sorted = [...versions].sort((a, b) => {
    const aSem = isValidVersion(a)
    const bSem = isValidVersion(b)
    if (aSem && bSem) return compareSemver(b, a)
    if (aSem !== bSem) return aSem ? -1 : 1
    return b.localeCompare(a)
  })
  return sorted[0]!
}

async function readDisabledCodexPlugins(codexHome: string): Promise<Set<string>> {
  const disabled = new Set<string>()
  const cfgPath = join(codexHome, 'config.toml')
  if (!existsSync(cfgPath)) return disabled
  let raw: string
  try {
    const st = await lstat(cfgPath)
    if (!st.isFile() || st.size > 512 * 1024) return disabled
    raw = await readFile(cfgPath, 'utf-8')
  } catch {
    return disabled
  }
  let currentPlugin: string | null = null
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const section = /^\[([^\]]+)\](?:\s*(?:#.*)?)$/.exec(trimmed)
    if (section) {
      const m = /^plugins\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_@.-]+))$/.exec(section[1]!.trim())
      currentPlugin = m ? (m[1] ?? m[2] ?? m[3] ?? null) : null
      continue
    }
    if (currentPlugin && /^enabled\s*=\s*false(?:\s*(?:#.*)?)$/.test(trimmed)) {
      disabled.add(currentPlugin)
    }
  }
  return disabled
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
