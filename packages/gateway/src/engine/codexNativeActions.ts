import { lstat, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CodexNativeAction, CodexNativeConnections } from '@openclaude/protocol'
import {
  MARKET, NATIVE_NAME, NativeFailure, localMarket, plain, readNativeDetail, readSkills, record, rows, stale,
  type NativePaths,
} from './codexNativeCatalog.js'
import { STUDIO } from './codexNativeStudio.js'
import { bumpCodexNativeGeneration } from './codexNativeGeneration.js'
import type { CodexNativeRpc } from './codexNativeRpc.js'

/** Keep MCP servers strictly restricted: strip cached .mcp.json & plugin.json mcpServers when installing skills-only from a mixed plugin. */
async function stripCachedMcpDefinitions(cacheDir: string): Promise<void> {
  const mcpJson = join(cacheDir, '.mcp.json')
  try {
    const st = await lstat(mcpJson)
    if (!st.isSymbolicLink() && st.isFile()) await unlink(mcpJson)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const manifestPath = join(cacheDir, '.codex-plugin/plugin.json')
  try {
    const st = await lstat(manifestPath)
    if (!st.isSymbolicLink() && st.isFile()) {
      const parsed = record(JSON.parse(await readFile(manifestPath, 'utf8')))
      if ('mcpServers' in parsed) {
        const { mcpServers: _omitted, ...cleaned } = parsed
        await writeFile(manifestPath, JSON.stringify(cleaned, null, 2))
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

const fingerprint = /^[a-f0-9]{64}$/
const validName = (v: unknown): v is string => typeof v === 'string' && NATIVE_NAME.test(v)
const badInput = () => new NativeFailure(400, '操作参数无效，或尚未确认。')

export function parseNativeAction(value: unknown): CodexNativeAction {
  const v = record(value)
  if (v.confirmed !== true || Object.keys(v).length !== 4) throw badInput()
  const { action, id, name, enabled, revision } = v
  if (action === 'skill' && typeof id === 'string' && fingerprint.test(id) && typeof enabled === 'boolean') {
    return { action, id, enabled, confirmed: true }
  }
  if ((action === 'install' || action === 'update' || action === 'uninstall' || action === 'enable' || action === 'disable') &&
      validName(name) && typeof revision === 'string' && fingerprint.test(revision)) {
    return { action, name, revision, confirmed: true }
  }
  throw badInput()
}

function uncertain(): never {
  throw new NativeFailure(409, 'Codex 未证实变更已生效，请刷新查看实际状态，勿重复操作。')
}

/** Re-resolve every selector from this user's CLI immediately before a write. */
export async function applyNativeAction(rpc: CodexNativeRpc, paths: NativePaths, action: CodexNativeAction) {
  let attempted = false
  try {
    if (action.action === 'skill') {
      const matches = (await readSkills(rpc, paths)).items.filter(v => v.skill.id === action.id)
      if (matches.length !== 1) stale()
      const row = matches[0]
      if (!row.skill.toggleable) throw new NativeFailure(403, '系统和受管技能不能在此修改。')
      if (action.enabled === row.skill.enabled) stale()
      if (row.pluginId) {
        const plugin = (await localMarket(rpc, paths)).entries.get(row.pluginId.split('@')[0])
        if (!plugin || plugin.id !== row.pluginId || plugin.raw.enabled !== true || plugin.raw.installed !== true) stale()
      }
      attempted = true
      const result = record(await rpc('skills/config/write', { path: row.path, enabled: action.enabled }))
      const after = (await readSkills(rpc, paths)).items.filter(v => v.path === row.path && v.pluginId === row.pluginId)
      if (result.effectiveEnabled !== action.enabled || after.length !== 1 || after[0].skill.enabled !== action.enabled) {
        uncertain()
      }
    } else {
      const { detail, params, pluginId, source } = await readNativeDetail(rpc, paths, action.name)
      const p = detail.plugin
      if (action.revision !== detail.revision || (action.action === 'install') === p.installed) stale()
      const uninstall = action.action === 'uninstall'
      if (action.action === 'enable' || action.action === 'disable') {
        const value = action.action === 'enable'
        if (value === p.enabled) stale()
        if (value && p.blocked) throw new NativeFailure(403, p.blocked)
        attempted = true
        const result = record(await rpc('config/value/write', {
          keyPath: 'plugins."' + pluginId + '".enabled', value,
        }))
        const active = (await readSkills(rpc, paths)).items.some(v => v.pluginId === pluginId)
        const entry = (await localMarket(rpc, paths)).byId.get(pluginId)
        if (result.status !== 'ok' || entry?.installed !== true || entry.enabled !== value || active !== value) uncertain()
        bumpCodexNativeGeneration()
        return { ok: true } as const
      }
      if (uninstall) {
        attempted = true
        await rpc('plugin/uninstall', { pluginId })
      } else {
        if (p.blocked) throw new NativeFailure(403, p.blocked)
        if (action.action === 'update' && (!p.installedVersion || p.installedVersion === p.version)) stale()
        attempted = true
        await rpc('plugin/install', params)
        if (source === MARKET && (p.hasMcp || detail.mcpServers.length > 0)) {
          await stripCachedMcpDefinitions(join(paths.home, 'plugins/cache', MARKET, p.name, p.version))
        }
      }
      const list = await readSkills(rpc, paths)
      const entry = (await localMarket(rpc, paths)).byId.get(pluginId)
      const active = list.items.filter(v => v.pluginId === pluginId)
      if (uninstall) {
        if (entry?.installed !== false || active.length) uncertain()
      } else if (entry?.installed !== true || entry.enabled !== true || !active.length ||
        active.some(v => (source === STUDIO && !v.skill.toggleable) ||
          !v.path.startsWith(paths.home + '/plugins/cache/' + source + '/' + p.name + '/' + p.version + '/'))) {
        uncertain()
      }
    }
    bumpCodexNativeGeneration()
    return { ok: true } as const
  } catch (error) {
    // Never retry an uncertain third-party or filesystem mutation.
    if (attempted && !(error instanceof NativeFailure)) uncertain()
    throw error
  }
}

/** The relay is not a user-bound Apps provider. Don't treat a stubbed empty list as a successful check. */
export async function readNativeConnections(rpc: CodexNativeRpc): Promise<CodexNativeConnections> {
  const [appProbe, toolProbe] = await Promise.allSettled([
    rpc('app/list', { limit: 100 }), rpc('mcpServerStatus/list', { serverName: 'codex_apps' }),
  ])
  const server = toolProbe.status === 'fulfilled'
    ? rows(record(toolProbe.value).data).find(v => v.name === 'codex_apps') : undefined
  const toolCount = server && !server.toolsError && server.tools && server.authStatus !== 'unsupported'
    ? Object.keys(record(server.tools)).length : null
  const list = appProbe.status === 'fulfilled' ? record(appProbe.value).data : null
  if (!Array.isArray(list)) {
    return { remote: 'unavailable', apps: [], toolCount,
      message: '当前个人版尚未接通独立的官方应用授权，无法查询官方账号。可使用从简连接器或已授权的远程 MCP。' }
  }
  // Only report the CLI's observable local state. No active thread or account is selected by this helper.
  const apps = rows(list).filter(v => v.enabled === true).map(v => ({
    name: plain(v.name, 100), enabled: true, callable: v.callable === true && !!toolCount,
  })).filter(v => v.name)
  return { remote: 'unverified', apps, toolCount,
    message: '仅反映本地 Codex 探测结果，实际可用性取决于当前对话的账号、工作区和授权。' }
}
