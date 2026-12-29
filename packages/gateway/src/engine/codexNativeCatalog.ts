import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type { CodexNativeCatalog, CodexNativeDetail, CodexNativePlugin, CodexNativeSkill } from '@openclaude/protocol'
import type { CodexNativeRpc } from './codexNativeRpc.js'

export const NATIVE_HOME = '/home/agent/.codex'
export const NATIVE_WORKSPACE = '/home/agent/.openclaude/workspace'
export const NATIVE_NAME = /^[a-z0-9][a-z0-9_-]{0,99}$/
export const MARKET = 'openai-curated'
export type Fields = Record<string, unknown>

export class NativeFailure extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
export function stale(): never {
  throw new NativeFailure(409, '目录或启用状态已改变，请刷新后重新确认。')
}
export const record = (v: unknown): Fields =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {}
export const rows = (v: unknown): Fields[] => Array.isArray(v) ? v.map(record) : []
export const plain = (v: unknown, n = 160): string => typeof v === 'string'
  ? v.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, n) : ''
const key = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const inside = (file: string, root: string) => file.startsWith(root + sep) && resolve(file) === file
const invalid = () => new NativeFailure(502, 'Codex 未返回完整的本地目录，请稍后刷新。')

/** Only inspect bounded regular files in the native store. Never emit file contents or absolute paths. */
async function readFileBounded(path: string, max: number): Promise<Buffer> {
  if (await realpath(path) !== path) throw invalid()
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await fd.stat()
    if (!st.isFile() || st.size > max) throw invalid()
    const buf = Buffer.alloc(st.size + 1)
    if ((await fd.read(buf, 0, buf.length, 0)).bytesRead !== st.size) throw invalid()
    return buf.subarray(0, st.size)
  } finally { await fd.close() }
}

/** Change detector for the reviewed local tree. Include inode and ctime for
 * replacements and same-size edits with restored mtime. Never follow links. */
async function fingerprint(root: string) {
  const hash = createHash('sha256')
  let count = 0
  let remaining = 32 * 1024 * 1024
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 18 || await realpath(dir) !== dir) throw invalid()
    const entries = await readdir(dir, { withFileTypes: true })
    if (entries.length > 5000) throw invalid()
    for (const f of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (++count > 5000) throw invalid()
      const path = join(dir, f.name)
      if (f.isSymbolicLink()) continue
      if (f.isDirectory()) await walk(path, depth + 1)
      else if (f.isFile()) {
        const st = await lstat(path)
        if (st.isSymbolicLink()) continue
        if (!st.isFile() || st.size > remaining) throw invalid()
        remaining -= st.size
        hash.update(JSON.stringify([relative(root, path), st.size, st.mtimeMs, st.ctimeMs, st.dev, st.ino]))
      } else throw invalid()
    }
  }
  await walk(root, 0)
  return hash.digest('hex')
}

export interface NativePaths { home: string; workspace: string }
export const defaultPaths: NativePaths = { home: NATIVE_HOME, workspace: NATIVE_WORKSPACE }
type SkillRow = { skill: CodexNativeSkill; path: string; pluginId: string }

async function projectSkill(v: Fields, paths: NativePaths, preview = ''): Promise<SkillRow> {
  const pluginId = preview || plain(v.pluginId)
  const scope = pluginId ? 'plugin' : v.scope === 'user' || v.scope === 'repo' || v.scope === 'admin' ? v.scope : 'system'
  const name = plain(v.name, 250)
  const path = typeof v.path === 'string' ? v.path : ''
  const enabled = !preview && v.enabled === true
  const plugin = pluginId.split('@')[0]
  const validPlugin = NATIVE_NAME.test(plugin) && pluginId === plugin + '@' + MARKET && name.startsWith(plugin + ':')
  const roots: string[] = []
  if (scope === 'plugin' && validPlugin) {
    roots.push(preview ? join(paths.home, '.tmp/plugins/plugins', plugin, 'skills')
      : join(paths.home, 'plugins/cache', MARKET, plugin))
  } else if (scope === 'user' || scope === 'repo') {
    roots.push(join(paths.home, 'skills'), join(dirname(paths.home), '.agents/skills'),
      join(paths.workspace, '.agents/skills'), join(paths.workspace, '.codex/skills'))
  }
  const allowed = !!name && basename(path) === 'SKILL.md' && !path.includes('/.system/') &&
    roots.some(root => inside(path, root)) && await realpath(path).catch(() => '') === path
  let explicitOnly = false
  if (allowed) {
    const policy = await readFileBounded(join(dirname(path), 'agents/openai.yaml'), 64 * 1024).catch(() => null)
    explicitOnly = !!policy && /^\s*allow_implicit_invocation:\s*false\b/m.test(policy.toString())
  }
  return { path, pluginId, skill: {
    id: key(pluginId, name, path, enabled), name, scope, enabled, toggleable: !preview && allowed,
    description: plain(v.shortDescription || v.description, 220), explicitOnly,
  } }
}

export async function readSkills(rpc: CodexNativeRpc, paths: NativePaths) {
  const r = record(await rpc('skills/list', { cwds: [paths.workspace], forceReload: true }))
  const entry = rows(r.data).find(v => v.cwd === paths.workspace)
  if (!entry || !Array.isArray(entry.skills) || entry.skills.length > 3000) throw invalid()
  const items: SkillRow[] = []
  const all = rows(entry.skills)
  for (let i = 0; i < all.length; i += 24) {
    items.push(...await Promise.all(all.slice(i, i + 24).map(s => projectSkill(s, paths))))
  }
  return { items, errors: rows(entry.errors).length }
}

export async function localMarket(rpc: CodexNativeRpc, paths: NativePaths) {
  const r = record(await rpc('plugin/list', { cwds: [paths.workspace], marketplaceKinds: ['local'] }))
  const root = join(paths.home, '.tmp/plugins')
  const path = join(root, '.agents/plugins/marketplace.json')
  const found = rows(r.marketplaces).filter(m => m.name === MARKET && m.path === path)
  if (found.length !== 1 || await realpath(path).catch(() => '') !== path || !Array.isArray(found[0].plugins)) {
    throw new NativeFailure(503, '本地官方精选目录还未就绪，请稍后刷新。')
  }
  const entries = new Map<string, Fields>()
  for (const p of rows(found[0].plugins)) {
    const name = plain(p.name, 100)
    const source = record(p.source)
    if (p.name !== name || !NATIVE_NAME.test(name) || p.id !== name + '@' + MARKET || entries.has(name) ||
        source.type !== 'local' || source.path !== join(root, 'plugins', name)) continue
    entries.set(name, p)
  }
  if (entries.size > 800) throw invalid()
  return { entries, path, root }
}
type Market = Awaited<ReturnType<typeof localMarket>>

function isSafeRelManifestPath(value: unknown, expected: string, allowSubdir = false): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('..') ||
      Array.from(trimmed).some(ch => { const code = ch.charCodeAt(0); return code < 32 || code === 127 })) {
    return false
  }
  const normalized = trimmed.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  if (normalized === expected) return true
  if (!allowSubdir || !normalized.startsWith(`${expected}/`)) return false
  return normalized.split('/').every(seg => seg.length > 0 && seg !== '.' && seg !== '..')
}

function normalizeVersion(value: unknown): string {
  return plain(value, 80).replace(/^v(?=\d)/i, '')
}

async function summary(market: Market, name: string, skills: SkillRow[]): Promise<CodexNativePlugin> {
  const raw = market.entries.get(name)
  if (!raw) throw new NativeFailure(404, '当前精选目录中没有这个插件。')
  const dir = join(market.root, 'plugins', name)
  const ui = record(raw.interface)
  const installed = raw.installed === true
  const installedSkill = skills.find(s => s.pluginId === raw.id && s.skill.toggleable)
  const cachedVersion = installedSkill?.path.split('/plugins/cache/' + MARKET + '/' + name + '/')[1]?.split('/')[0]
  const version = plain(raw.localVersion || raw.version, 80)
  const base = {
    name, title: plain(ui.displayName, 100) || name, category: plain(ui.category, 64),
    description: plain(ui.shortDescription || ui.longDescription, 220),
    installed, enabled: installed && raw.enabled === true, version,
    installedVersion: installed ? plain(cachedVersion || raw.version, 80) || null : null,
  }
  let meta: Fields
  let files: string[]
  try {
    meta = record(JSON.parse((await readFileBounded(join(dir, '.codex-plugin/plugin.json'), 256 * 1024)).toString()))
    files = await readdir(dir)
  } catch {
    return { ...base, blocked: '未能校验本地插件清单。', hasSkills: false, hasApps: false, hasMcp: false }
  }
  const hasSkills = !!meta.skills || files.includes('skills')
  const hasApps = !!meta.apps || files.includes('.app.json')
  const hasMcp = !!meta.mcpServers || files.includes('.mcp.json')
  const metaVersion = normalizeVersion(meta.version)
  const versionOk = Boolean(version) && (!metaVersion || metaVersion === normalizeVersion(version))
  let blocked: string | null = null
  if (raw.installPolicy !== 'AVAILABLE' || raw.availability !== 'AVAILABLE' || raw.disabledReason ||
      raw.mustShowInstallationInterstitial === true) blocked = '当前账号或工作区策略未允许安装。'
  else if (meta.name !== name || !versionOk ||
    (meta.skills !== undefined && !isSafeRelManifestPath(meta.skills, 'skills', true)) ||
    (meta.apps !== undefined && !isSafeRelManifestPath(meta.apps, '.app.json', false))) blocked = '插件版本或清单格式需要核对。'
  else if (meta.hooks || files.includes('hooks.json') || files.includes('hooks') || files.includes('.hooks.json')) {
    blocked = '含执行钩子，需单独核准运行环境。'
  } else if (hasMcp && !hasSkills) blocked = '含独立 MCP 服务，需先确认连接方式和授权。'
  else if (!hasSkills) blocked = '仅提供外部应用，需先完成官方应用授权。'
  return { ...base, hasSkills, hasApps, hasMcp, blocked }
}

export async function readNativeCatalog(rpc: CodexNativeRpc, paths: NativePaths): Promise<CodexNativeCatalog> {
  const [market, list] = await Promise.all([localMarket(rpc, paths), readSkills(rpc, paths)])
  const names = [...market.entries.keys()]
  const plugins: CodexNativePlugin[] = []
  for (let i = 0; i < names.length; i += 16) {
    plugins.push(...await Promise.all(names.slice(i, i + 16).map(n => summary(market, n, list.items))))
  }
  return { plugins, skills: list.items.filter(s => !s.pluginId).map(s => s.skill), skillErrors: list.errors }
}

export async function readNativeDetail(rpc: CodexNativeRpc, paths: NativePaths, name: string) {
  const market = await localMarket(rpc, paths)
  const entry = market.entries.get(name)
  if (!entry) throw new NativeFailure(404, '当前精选目录中没有这个插件。')
  const current = entry.installed === true ? (await readSkills(rpc, paths)).items : []
  const plugin = await summary(market, name, current)
  const params = { marketplacePath: market.path, pluginName: name }
  const data = record(record(await rpc('plugin/read', params)).plugin)
  const raw = record(data.summary)
  if (raw.id !== entry.id || raw.installed !== entry.installed || raw.localVersion !== entry.localVersion ||
      data.marketplacePath !== market.path || !Array.isArray(data.skills)) stale()
  const live = current.filter(v => v.pluginId === raw.id)
  const skills = plugin.installed && plugin.enabled ? live.map(s => s.skill)
    : (await Promise.all(rows(data.skills).map(s => projectSkill(s, paths, String(raw.id))))).map(x => x.skill)
  const apps = rows(data.apps).map((v, i, all) => {
    const label = plain(v.name, 90)
    return label && v.name !== v.id ? label : plugin.title + (all.length > 1 ? ' · ' + (i + 1) : '')
  })
  const mcpServers = (Array.isArray(data.mcpServers) ? data.mcpServers : [])
    .map(v => plain(typeof v === 'string' ? v : record(v).name, 100)).filter(Boolean)
  if (!plugin.blocked && (rows(data.hooks).length || data.scheduledTasks ||
      rows(data.appTemplates).length || !data.skills.length)) {
    plugin.blocked = '包含需单独授权的组件，暂不允许直接安装。'
  }
  const artifact = plugin.blocked ? null : await fingerprint(join(market.root, 'plugins', name))
  const revision = key(market.path, plugin, artifact, apps, mcpServers)
  const detail: CodexNativeDetail = { plugin, skills, apps, mcpServers, revision }
  return { detail, params }
}
