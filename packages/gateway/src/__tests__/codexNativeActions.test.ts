import { strict as assert } from 'node:assert'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { applyNativeAction, parseNativeAction, readNativeConnections } from '../engine/codexNativeActions.js'
import { readNativeCatalog, readNativeDetail } from '../engine/codexNativeCatalog.js'
import { getCodexNativeGeneration } from '../engine/codexNativeGeneration.js'
import type { CodexNativeRpc } from '../engine/codexNativeRpc.js'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'clarvy-codex-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = { home: join(root, '.codex'), workspace: join(root, 'workspace') }
  const market = join(paths.home, '.tmp/plugins')
  const file = join(market, '.agents/plugins/marketplace.json')
  const dir = join(market, 'plugins/example')
  const manifest = join(dir, '.codex-plugin/plugin.json')
  const origin = join(dir, 'skills/a/SKILL.md')
  const cached = join(paths.home, 'plugins/cache/openai-curated/example/1.0/skills/a/SKILL.md')
  const local = join(paths.workspace, '.agents/skills/local/SKILL.md')
  const write = async (path: string, content: string) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
  }
  const pkg = { name: 'example', version: '1.0', skills: './skills/' }
  await write(file, '{}')
  await write(manifest, JSON.stringify(pkg))
  await write(origin, 'example')
  await write(join(dirname(origin), 'agents/openai.yaml'), 'policy:\n  allow_implicit_invocation: false')
  await write(cached, 'example')
  await write(local, 'standalone')
  const summary = {
    id: 'example@openai-curated', name: 'example', source: { type: 'local', path: dir },
    installed: false, enabled: false, localVersion: '1.0', installPolicy: 'AVAILABLE', availability: 'AVAILABLE',
    interface: { displayName: '示例插件' },
  }
  const state = { enabled: true, ignore: false, fail: false, counter: 0, local, userEnabled: true }
  const rpc: CodexNativeRpc = async (method, params) => {
    switch (method) {
      case 'plugin/list':
        return { marketplaces: [{ name: 'openai-curated', path: file, plugins: [summary] }] }
      case 'plugin/read':
        return { plugin: { summary, marketplacePath: file, apps: [{ name: 'internal-id', id: 'internal-id' }],
          skills: [{ name: 'example:a', path: origin, enabled: true }] } }
      case 'skills/list':
        return { data: [{ cwd: paths.workspace, skills: [
          { name: 'internal', path: join(paths.home, 'skills/.system/internal/SKILL.md'), scope: 'system', enabled: true },
          { name: 'local', path: state.local, scope: 'repo', enabled: state.userEnabled },
          ...summary.installed && summary.enabled ? [
            { name: 'example:a', pluginId: summary.id, path: cached, scope: 'user', enabled: state.enabled },
          ] : [],
        ], errors: [] }] }
      case 'plugin/install':
        assert.deepEqual(params, { marketplacePath: file, pluginName: 'example' })
        state.counter++
        if (state.fail) throw new Error('private RPC error')
        if (!state.ignore) summary.installed = summary.enabled = true
        return { appsNeedingAuth: [] }
      case 'plugin/uninstall':
        assert.deepEqual(params, { pluginId: summary.id })
        state.counter++
        summary.installed = summary.enabled = false
        return {}
      case 'config/value/write':
        assert.equal(params.keyPath, 'plugins."example@openai-curated".enabled')
        assert.equal(typeof params.value, 'boolean')
        summary.enabled = !!params.value
        return { status: 'ok' }
      case 'skills/config/write':
        state.counter++
        assert.equal(typeof params.enabled, 'boolean')
        if (params.path === cached) state.enabled = !!params.enabled
        else {
          assert.equal(params.path, local)
          state.userEnabled = !!params.enabled
        }
        return { effectiveEnabled: params.enabled }
      default: throw new Error('unexpected method: ' + method)
    }
  }
  const detail = async () => (await readNativeDetail(rpc, paths, 'example')).detail
  const install = (revision: string) =>
    applyNativeAction(rpc, paths, { action: 'install', name: 'example', revision, confirmed: true })
  return { paths, state, rpc, dir, write, manifest, summary, detail, install, origin, pkg }
}

test('review local plugin → install → toggle actual cached skill → uninstall and invalidate runner', async t => {
  const { paths, rpc, detail, install, state } = await fixture(t)
  const before = getCodexNativeGeneration()
  const first = await detail()
  assert.equal(first.skills[0].explicitOnly, true)
  assert.equal(first.skills[0].toggleable, false)
  assert.deepEqual(first.apps, ['示例插件'])
  assert.ok(!JSON.stringify(first).includes(paths.home))
  await install(first.revision)
  await assert.rejects(install(first.revision), /刷新/)
  const installed = await detail()
  assert.equal(installed.plugin.installedVersion, '1.0')
  const off = { action: 'skill', id: installed.skills[0].id, enabled: false, confirmed: true } as const
  await applyNativeAction(rpc, paths, off)
  await assert.rejects(applyNativeAction(rpc, paths, off), /刷新/)
  assert.equal((await detail()).skills[0].enabled, false)
  await applyNativeAction(rpc, paths, { action: 'uninstall', name: 'example', revision: installed.revision, confirmed: true })
  assert.equal(state.counter, 3)
  assert.equal(getCodexNativeGeneration(), before + 3)
})

test('disable and re-enable the reviewed package only; reject stale enablement', async t => {
  const { paths, rpc, detail, install } = await fixture(t)
  await install((await detail()).revision)
  const first = await detail()
  const before = getCodexNativeGeneration()
  const disable = { action: 'disable', name: 'example', revision: first.revision, confirmed: true } as const
  await applyNativeAction(rpc, paths, disable)
  await assert.rejects(applyNativeAction(rpc, paths, disable), /刷新/)
  const next = await detail()
  assert.equal(next.plugin.enabled, false)
  assert.equal(next.skills[0].toggleable, false)
  await applyNativeAction(rpc, paths, { ...disable, action: 'enable', revision: next.revision })
  assert.equal((await detail()).plugin.enabled, true)
  assert.equal(getCodexNativeGeneration(), before + 2)
})

test('never write system or linked skills; resolve standalone IDs only on the server', async t => {
  const { paths, rpc, state, origin } = await fixture(t)
  const { skills } = await readNativeCatalog(rpc, paths)
  assert.equal(skills[0].toggleable, false)
  const disable = (id: string) => applyNativeAction(rpc, paths, { action: 'skill', id, enabled: false, confirmed: true })
  await assert.rejects(disable(skills[0].id), /系统/)
  await disable(skills[1].id)
  assert.equal(state.userEnabled, false)
  await rm(state.local)
  await symlink(origin, state.local)
  assert.equal((await readNativeCatalog(rpc, paths)).skills[1].toggleable, false)
  assert.equal(state.counter, 1)
})

test('reject stale review, extra paths, pure MCP without skills, hooks and ineligible install', async t => {
  const { install, detail, write, manifest, origin, dir, pkg, summary, state } = await fixture(t)
  const first = await detail()
  await write(origin, 'changed')
  await assert.rejects(install(first.revision), /刷新/)
  // Pure MCP plugin with no skills stays blocked
  await rm(join(dir, 'skills'), { recursive: true, force: true })
  await write(manifest, JSON.stringify({ name: pkg.name, version: pkg.version, mcpServers: './.mcp.json' }))
  await assert.rejects(install((await detail()).revision), /MCP/)
  await write(origin, 'example')
  await write(manifest, JSON.stringify({ ...pkg, skills: '../other' }))
  await assert.rejects(install((await detail()).revision), /清单/)
  await write(manifest, JSON.stringify(pkg))
  await write(join(dir, 'hooks.json'), '{}')
  await assert.rejects(install((await detail()).revision), /钩子/)
  summary.availability = 'DISABLED'
  await assert.rejects(install((await detail()).revision), /策略/)
  assert.equal(state.counter, 0)
})

test('accept normalized manifest paths/versions and install skills-only from mixed skill+MCP plugins while stripping cached MCP config', async t => {
  const { install, detail, write, manifest, paths, pkg, dir } = await fixture(t)
  const cacheDir = join(paths.home, 'plugins/cache/openai-curated/example/1.0')
  await write(manifest, JSON.stringify({ ...pkg, version: 'v1.0', skills: 'skills', apps: '.app.json', mcpServers: './.mcp.json' }))
  await write(join(dir, '.mcp.json'), '{"mcpServers":{"srv":{"command":"echo"}}}')
  await write(join(cacheDir, '.mcp.json'), '{"mcpServers":{"srv":{"command":"echo"}}}')
  await write(join(cacheDir, '.codex-plugin/plugin.json'), JSON.stringify({ ...pkg, mcpServers: './.mcp.json' }))
  const d = await detail()
  assert.equal(d.plugin.blocked, null)
  assert.equal(d.plugin.hasSkills, true)
  assert.equal(d.plugin.hasMcp, true)
  await install(d.revision)
  await assert.rejects(stat(join(cacheDir, '.mcp.json')))
  const cachedManifest = JSON.parse(await readFile(join(cacheDir, '.codex-plugin/plugin.json'), 'utf8'))
  assert.equal('mcpServers' in cachedManifest, false)
})

test('do not assume RPC success or leak upstream errors; keep warm generation on failed or unconfirmed writes', async t => {
  const { state, install, detail } = await fixture(t)
  const before = getCodexNativeGeneration()
  state.ignore = true
  await assert.rejects(install((await detail()).revision), /未证实/)
  state.fail = true
  await assert.rejects(install((await detail()).revision), /未证实/)
  assert.equal(state.counter, 2)
  assert.equal(getCodexNativeGeneration(), before)
})

test('mutation schema has no generic rpc, file path, URL or implicit approval', () => {
  const valid = { action: 'install', name: 'example', revision: 'a'.repeat(64), confirmed: true }
  assert.deepEqual(parseNativeAction(valid), valid)
  for (const input of [{}, null, { ...valid, confirmed: false }, { ...valid, path: '/x' },
    { ...valid, name: '../x' }, { ...valid, action: 'thread/start' }, { ...valid, revision: 'x' }]) {
    assert.throws(() => parseNativeAction(input))
  }
})

test('apps failure and placeholder registry cannot be presented as an authorized account', async () => {
  const result = await readNativeConnections(async method => {
    if (method === 'app/list') throw new Error('private error')
    return { data: [{ name: 'codex_apps', authStatus: 'unsupported', tools: {} }] }
  })
  assert.equal(result.remote, 'unavailable')
  assert.equal(result.toolCount, null)
  assert.ok(!JSON.stringify(result).includes('private'))
})

test('review skips linked subtrees without following them; a replaced regular skill invalidates review', async t => {
  const { detail, dir, origin, install, state } = await fixture(t)
  await symlink(dir, join(dir, 'cycle'))
  await symlink(join(dir, 'missing'), join(dir, 'broken'))
  const first = await detail()
  assert.equal(first.plugin.blocked, null)
  await rm(origin)
  await symlink(state.local, origin)
  await assert.rejects(install(first.revision), /刷新/)
  assert.equal(state.counter, 0)
})
