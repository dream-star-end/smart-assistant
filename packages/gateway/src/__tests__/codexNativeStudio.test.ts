import { strict as assert } from 'node:assert'
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyNativeAction } from '../engine/codexNativeActions.js'
import { readNativeCatalog, readNativeDetail } from '../engine/codexNativeCatalog.js'
import type { CodexNativeRpc } from '../engine/codexNativeRpc.js'

const adapters = fileURLToPath(new URL('../../../../scripts/codex-studio/market/', import.meta.url))
const name = 'product-design'
const studio = 'clarvy-studio'
const primary = 'openai-curated'
const names = [name, 'creative-production', 'data-analytics', 'clarvy-svg-3d']

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'codex-adapters-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = { home: join(root, '.codex'), workspace: join(root, 'workspace') }
  const extra = join(root, 'codex-studio/market')
  const ordinary = join(paths.home, '.tmp/plugins')
  const index = '.agents/plugins/marketplace.json'
  await mkdir(dirname(join(ordinary, index)), { recursive: true })
  await writeFile(join(ordinary, index), '{}')
  await cp(adapters, extra, { recursive: true })
  const plugin = (slug: string, market: string, base: string) => ({
    name: slug, id: slug + '@' + market, source: { type: 'local', path: join(base, 'plugins', slug) },
    localVersion: '1.0.0', installed: false, enabled: false, availability: 'AVAILABLE', installPolicy: 'AVAILABLE',
  })
  const tools = names.map(slug => plugin(slug, studio, extra))
  const item = tools[0]
  const market = { name: studio, path: join(extra, index), plugins: tools }
  const official = { name: primary, path: join(ordinary, index), plugins: [plugin('example', primary, ordinary)] }
  const cache = join(paths.home, 'plugins/cache', studio, name, '1.0.0')
  const skill = { name: name + ':index', path: join(item.source.path, 'skills/index/SKILL.md') }
  const active = { ...skill, pluginId: item.id, enabled: true, path: join(cache, 'skills/index/SKILL.md') }
  const state = { writes: 0, servers: [] as string[] }
  const rpc: CodexNativeRpc = async (method, params) => {
    switch (method) {
      case 'plugin/list': return { marketplaces: [official, market] }
      case 'plugin/read': {
        const owner = params.marketplacePath === market.path ? market : official
        const row = owner.plugins.find(p => p.name === params.pluginName)
        return { plugin: { summary: row, marketplacePath: owner.path, skills: [skill], mcpServers: state.servers } }
      }
      case 'skills/list':
        return { data: [{ cwd: paths.workspace, skills: item.installed && item.enabled ? [active] : [] }] }
      case 'plugin/install':
        state.writes++
        assert.deepEqual(params, { marketplacePath: join(extra, index), pluginName: name })
        await cp(item.source.path, cache, { recursive: true })
        item.installed = item.enabled = true
        return {}
      case 'plugin/uninstall':
        state.writes++
        assert.equal(params.pluginId, item.id)
        item.installed = item.enabled = false
        return {}
      case 'config/value/write':
        state.writes++
        assert.equal(params.keyPath, 'plugins."product-design@clarvy-studio".enabled')
        item.enabled = !!params.value
        return { status: 'ok' }
      case 'skills/config/write':
        state.writes++
        assert.equal(params.path, active.path)
        active.enabled = !!params.enabled
        return { effectiveEnabled: params.enabled }
      default: throw new Error('Unexpected method: ' + method)
    }
  }
  const catalog = async () => (await readNativeCatalog(rpc, paths)).plugins
  const detail = async () => (await readNativeDetail(rpc, paths, name)).detail
  const act = (action: 'install' | 'enable' | 'disable' | 'uninstall', revision: string) =>
    applyNativeAction(rpc, paths, { action, name, revision, confirmed: true })
  const addPrimary = async () => {
    const row = plugin(name, primary, ordinary)
    await cp(item.source.path, row.source.path, { recursive: true })
    official.plugins.push(row)
    return row
  }
  return { market, catalog, act, detail, rpc, paths, item, addPrimary, state, extra, cache }
}

test('four pinned adapters: discover, review, install, toggle, uninstall, with no private paths in responses', async t => {
  const { catalog, detail, act, rpc, paths, state, extra } = await fixture(t)
  assert.deepEqual((await catalog()).filter(p => !p.blocked).map(p => p.name), names)
  const preview = await detail()
  assert.equal(preview.plugin.blocked, null)
  assert.equal(preview.plugin.source, studio)
  assert.equal(preview.plugin.studioReady, false)
  assert.equal(preview.skills[0].toggleable, false)
  assert.ok(!JSON.stringify(preview).includes(extra))
  await act('install', preview.revision)
  const live = await detail()
  assert.equal(live.plugin.studioReady, true)
  assert.equal((await catalog()).find(p => p.name === name)?.studioReady, true)
  assert.equal(live.plugin.installedVersion, '1.0.0')
  assert.equal(live.skills[0].toggleable, true)
  assert.ok(!JSON.stringify(live).includes(paths.home))
  await applyNativeAction(rpc, paths, { action: 'skill', id: live.skills[0].id, enabled: false, confirmed: true })
  assert.equal((await detail()).skills[0].enabled, false)
  assert.equal((await catalog()).find(p => p.name === name)?.studioReady, false)
  await assert.rejects(act('disable', live.revision), /刷新/)
  await act('disable', (await detail()).revision)
  await act('enable', (await detail()).revision)
  await act('uninstall', (await detail()).revision)
  assert.equal((await detail()).plugin.installed, false)
  assert.equal(state.writes, 5)
})

test('wrong paths, sources, duplicate names, unknown adapters and replaced indexes cannot shadow original catalog', async t => {
  const { market, catalog, item } = await fixture(t)
  const file = market.path
  market.path = join(dirname(file), 'other.json')
  assert.deepEqual((await catalog()).map(p => p.name), ['example'])
  market.path = file
  market.plugins = [item, item]
  assert.deepEqual((await catalog()).map(p => p.name), ['example'])
  market.plugins = [{ ...item, name: 'unknown', id: 'unknown@clarvy-studio' }]
  assert.deepEqual((await catalog()).map(p => p.name), ['example'])
  market.plugins = [{ ...item, source: { type: 'local', path: dirname(item.source.path) } }]
  assert.deepEqual((await catalog()).map(p => p.name), ['example'])
  market.plugins = [item]
  await writeFile(file, '{}')
  assert.deepEqual((await catalog()).map(p => p.name), ['example'])
})

test('modified, linked or MCP-bearing source and poisoned installed cache stay blocked', async t => {
  const { item, act, detail, state, cache } = await fixture(t)
  const file = join(item.source.path, 'skills/index/SKILL.md')
  const original = join(adapters, 'plugins', name, 'skills/index/SKILL.md')
  const preview = await detail()
  await writeFile(file, 'modified')
  await assert.rejects(act('install', preview.revision), /刷新/)
  assert.match((await detail()).plugin.blocked ?? '', /完整性/)
  await rm(file)
  await symlink(original, file)
  assert.match((await detail()).plugin.blocked ?? '', /完整性/)
  await rm(file)
  await cp(original, file)
  state.servers = ['not-allowed']
  await assert.rejects(act('install', (await detail()).revision), /本地技能/)
  state.servers = []
  await writeFile(join(item.source.path, '.mcp.json'), '{}')
  assert.match((await detail()).plugin.blocked ?? '', /完整性/)
  await rm(join(item.source.path, '.mcp.json'))
  await act('install', (await detail()).revision)
  await act('disable', (await detail()).revision)
  await writeFile(join(cache, 'hooks.json'), '{}')
  await assert.rejects(act('enable', (await detail()).revision), /完整性/)
  assert.equal(state.writes, 2)
})

test('same-name source changes invalidate approvals; reconcile exact id when uninstall changes winner', async t => {
  const { detail, addPrimary, act, state, catalog } = await fixture(t)
  const preview = await detail()
  await act('install', preview.revision)
  const primaryRow = await addPrimary()
  const installed = await detail()
  assert.equal(installed.plugin.installed, true)
  assert.equal((await catalog()).filter(p => p.name === name).length, 1)
  primaryRow.installed = primaryRow.enabled = true
  await assert.rejects(act('uninstall', installed.revision), /刷新/)
  primaryRow.installed = primaryRow.enabled = false
  await act('uninstall', installed.revision)
  await assert.rejects(act('install', preview.revision), /刷新/)
  assert.equal(state.writes, 2)
})
