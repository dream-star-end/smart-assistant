import assert from 'node:assert/strict'
import { test } from 'node:test'
import { officialSvgContext, readSvgGuide } from '../officialSvg.js'
import { SVG_MARKET, SVG_PLUGIN_ID, type CodexNativeRpc } from '../../engine/codexNativeRpc.js'
import type { PersonalNativeTurn } from '../personalNative.js'

function fixture() {
  const calls: string[] = []
  const plugin = {
    marketplaceName: SVG_MARKET, apps: [], appTemplates: [], hooks: [], mcpServers: [],
    summary: {
      remotePluginId: SVG_PLUGIN_ID, interface: { displayName: 'SVG & 3D Design', developerName: 'OpenAI' },
      availability: 'AVAILABLE', authPolicy: 'ON_USE', installPolicy: 'AVAILABLE', installed: false,
    },
    skills: [{ name: 'draw-svg', enabled: true }, { name: 'scene', enabled: true }],
  }
  const rpc: CodexNativeRpc = async (method, p) => {
    calls.push(method)
    assert.equal(p.remoteMarketplaceName, SVG_MARKET)
    if (method === 'plugin/read') {
      assert.equal(p.pluginName, SVG_PLUGIN_ID)
      return { plugin }
    }
    assert.equal(method, 'plugin/skill/read')
    assert.equal(p.remotePluginId, SVG_PLUGIN_ID)
    return { contents: 'Example guide: ' + p.skillName }
  }
  return { calls, plugin, rpc }
}

test('explicit guide read selects only declared skills and never installs the plugin', async () => {
  const { calls, rpc } = fixture()
  assert.match(await readSvgGuide(rpc), /Example guide: draw-svg/)
  assert.match(await readSvgGuide(rpc, 'scene'), /Example guide: scene/)
  assert.match(await readSvgGuide(rpc, 'other'), /未选定技能/)
  assert.deepEqual(calls, ['plugin/read', 'plugin/skill/read', 'plugin/read', 'plugin/skill/read', 'plugin/read'])
})

test('ON_INSTALL allows only a requested guide read, not installation, activation or a policy bypass', async () => {
  const { calls, plugin, rpc } = fixture()
  Object.assign(plugin.summary, { authPolicy: 'ON_INSTALL', enabled: false })
  Object.assign(plugin, { scheduledTasks: [] })
  assert.match(await readSvgGuide(rpc, 'scene'), /不安装、不启动插件.*\n.*Example guide: scene/)
  assert.deepEqual(calls, ['plugin/read', 'plugin/skill/read'])
  for (const patch of [{ scheduledTasks: [{}] }, { mcpServers: ['example'] }, { apps: [{}] }]) {
    const check = fixture()
    check.plugin.summary.authPolicy = 'ON_INSTALL'
    Object.assign(check.plugin, patch)
    assert.match(await readSvgGuide(check.rpc), /未取得/)
    assert.deepEqual(check.calls, ['plugin/read'])
  }
})

test('no source substitution, connector activation, disabled skill, or interstitial bypass', async () => {
  for (const patch of [
    { remotePluginId: 'wrong' }, { availability: 'DISABLED_BY_ADMIN' }, { mustShowInstallationInterstitial: true },
    { disabledReason: 'unknown' }, { installed: true, enabled: false }, { authPolicy: 'UNKNOWN' },
    { authPolicy: undefined }, { authPolicy: 'ON_INSTALL', mustShowInstallationInterstitial: true },
    { authPolicy: 'ON_INSTALL', installed: true, enabled: false },
    { interface: { developerName: 'someone else', displayName: 'SVG & 3D Design' } },
  ]) {
    const { calls, plugin, rpc } = fixture()
    Object.assign(plugin.summary, patch)
    assert.match(await readSvgGuide(rpc), /未取得/)
    assert.deepEqual(calls, ['plugin/read'])
  }
  const { calls, plugin, rpc } = fixture()
  plugin.skills[0].enabled = false
  assert.doesNotMatch(await readSvgGuide(rpc, 'draw-svg'), /Example guide/)
  Object.assign(plugin, { hooks: [{ name: 'unexpected' }] })
  assert.match(await readSvgGuide(rpc, 'scene'), /未取得/)
  assert.deepEqual(calls, ['plugin/read', 'plugin/read'])
})

test('normal prompts, incidental mentions, invalid selectors and synthetic text do not activate a plugin', async () => {
  for (const text of ['make an SVG', '请解释 @官方SVG', '@官方SVG:../../index', '@官方SVG-not-a-skill', '@官方SVG 画图']) {
    const turn = { frame: { content: { text } } } as PersonalNativeTurn
    assert.equal(await officialSvgContext(turn), undefined)
  }
})
