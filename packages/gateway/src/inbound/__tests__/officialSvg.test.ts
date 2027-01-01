import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { matchesAutoSvg, officialSvgContext, readSvgGuide } from '../officialSvg.js'
import { SVG_MARKET, SVG_PLUGIN_ID, type CodexNativeRpc } from '../../engine/codexNativeRpc.js'
import { userSentTurnFrames } from '../../contracts/routeWireFrames.js'
import { allowsAutoNative, type PersonalNativeTurn } from '../personalNative.js'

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

test('unadmitted prompts, incidental mentions, invalid selectors and synthetic text do not activate a plugin', async () => {
  for (const text of ['make an SVG', '请解释 @官方SVG', '@官方SVG:../../index', '@官方SVG-not-a-skill', '@官方SVG 画图']) {
    const turn = { frame: { content: { text } } } as PersonalNativeTurn
    assert.equal(await officialSvgContext(turn), undefined)
  }
})

test('auto matches design deliverables, not file mentions, plugin discussion, negations or quotations', () => {
  for (const text of [
    '帮我设计一个山海主题的应用图标，要能编辑的 SVG。', '把这张草图转成可编辑的 SVG',
    '画一个小猫图标', '能帮我画一幅海边的矢量插画吗？', '制作一组「山海」矢量图标。',
    '创建一个可旋转的 3D 建筑模型', '帮我做个三维森林场景', 'Make an SVG',
    'Draw a vector illustration of an orchid', 'Please design an app icon',
    'Build a 3D model of a lighthouse', 'Create a detailed 3D forest scene.',
    '画个小猫图标，不要文字', '帮我把这个图标重绘一遍', 'Make an icon without a background',
  ]) assert.equal(matchesAutoSvg(text), true, text)
  for (const text of [
    '', 'logo.svg', '矢量插画', '查看附件', '官方 SVG 是啥', '如何生成一个 SVG？', 'SVG & 3D Design',
    '你能做 3d 模型吗？', '分析这个 SVG 生成器', '只讲原理，不要做图标', '先别画图标',
    '仅用本地工具画 SVG', '请使用矢量与三维设计，制作一个图标', '关闭自动匹配，然后画一幅 SVG',
    '[使用插件] 矢量与三维设计\n\n做一个图标', '[引用资料库文件] 画个 SVG', '转述：“帮我画图标”',
    '> 画一个图标', '他写的是「帮我画图标」', '“做一张 SVG”', '他说：`生成 SVG`',
    '写一个生成 SVG 的脚本', '修复图标渲染报错', '打开附件 sample.svg。再做一个表格',
    '请解释 @官方SVG', '@官方SVG:../../index 画图标', 'Please explain how to make an SVG.',
    'Do not draw an icon', 'Can you make icons?', 'Create a React icon component',
    '做一个图标，不自动匹配', '别帮我做 SVG', 'Create an SVG without plugins',
    'x'.repeat(5_000) + 'make an SVG',
  ]) assert.equal(matchesAutoSvg(text), false, text)
})

function admitted(text = '画一个 SVG 图标'): PersonalNativeTurn {
  const turn = {
    frame: {
      type: 'inbound.message', channel: 'webchat', peer: { kind: 'dm', id: 'sample' },
      content: { text }, ts: 1, clientMessageId: 'svg-1', idempotencyKey: 'web:svg-1:0',
    },
    turnOpts: { inboundCollabMode: 'solo', safeCodexRoute: { requiresOpenaiAuth: true } },
    session: { sessionKey: 'agent:main:webchat:dm:sample', agentId: 'main', executionTarget: { kind: 'local' },
      runner: { engineId: 'codex' } },
  } as PersonalNativeTurn
  userSentTurnFrames.add(turn.frame)
  return turn
}

function nativeFixture(t: TestContext) {
  const home = '/home/agent/.codex'
  const previous = { CODEX_HOME: process.env.CODEX_HOME, OC_SELFHOST_ENGINE_LOCAL_TURNS: process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS }
  process.env.CODEX_HOME = home
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = v
    }
  })
  const { plugin, rpc, calls } = fixture()
  const state = { launches: 0, stalled: false, plugin, calls }
  t.mock.method(childProcess, 'spawn', () => {
    state.launches++
    const stdin = new PassThrough(), stdout = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdin, stdout })
    // Reap each fake synchronously at the test boundary; waiting for a
    // stream's next tick can leave the shared four-child quota occupied.
    t.after(() => { child.emit('close') })
    stdin.on('data', async (chunk: Buffer) => {
      const { id, method, params } = JSON.parse(chunk.toString())
      if (state.stalled || !id) return
      const result = method === 'initialize' ? { codexHome: home } : await rpc(method, params)
      stdout.write(JSON.stringify({ id, result }) + '\n')
    })
    return child
  })
  return state
}

test('personal native tools require the local runner and any supplied authority to agree', t => {
  const state = nativeFixture(t)
  assert.equal(allowsAutoNative(admitted()), true)
  for (const [runner, authority, allowed] of [
    [{}, { engine: 'codex' }, true],
    [{ engineId: 'ccb' }, { engine: 'codex' }, false],
    [{}, { engine: 'ccb' }, false],
    [{}, {}, false],
    [{}, { engine: 'codex', executionBackend: 'remote' }, false],
    [{ executionBackend: 'remote' }, { engine: 'codex' }, false],
    [{ executionTarget: { kind: 'remote' } }, undefined, false],
  ] as const) {
    const turn = admitted()
    Object.assign(turn.session.runner, runner)
    Object.assign(turn, { authority })
    assert.equal(allowsAutoNative(turn), allowed)
  }
  assert.equal(state.launches, 0)
})

test('auto admission rejects callbacks, masked continuations, team modes, attachments alone and opt-outs before spawn', async t => {
  const state = nativeFixture(t)
  for (const patch of [
    { clientMessageId: 'lsc-1' }, { clientMessageId: 'sta-cb-abc' }, { idempotencyKey: 'cron:1' },
    { _syntheticBarrierOwner: true }, { roundtableHandoff: {} },
  ]) {
    const turn = admitted()
    Object.assign(turn.frame, patch)
    assert.equal(allowsAutoNative(turn), false)
    assert.equal(await officialSvgContext(turn), undefined)
  }
  const masked = admitted()
  Object.assign(masked.frame.content, { displayText: '继续' })
  const attachment = admitted('')
  Object.assign(attachment.frame.content, { media: [{ name: '画个图标.svg' }] })
  const team = admitted()
  Object.assign(team.turnOpts, { inboundCollabMode: 'advisor' })
  const remote = admitted()
  Object.assign(remote.session, { executionTarget: { kind: 'remote' } })
  for (const turn of [masked, attachment, team, remote]) {
    assert.equal(allowsAutoNative(turn), false)
    assert.equal(await officialSvgContext(turn), undefined)
  }
  assert.equal(await officialSvgContext(admitted(), false), undefined)
  assert.equal(await officialSvgContext(admitted('[引用最近任务] 画一个图标\n\n早安'), true, '早安'), undefined)
  assert.equal(state.launches, 0)
})

test('only declared guide reads for auto; hidden failure falls back; manual selection remains explicit', async t => {
  const { calls, plugin } = nativeFixture(t)
  plugin.summary.authPolicy = 'ON_INSTALL'
  const auto = await officialSvgContext(admitted())
  assert.match(auto ?? '', /自动匹配.*只读加载.*\n.*Example guide: draw-svg/)
  assert.doesNotMatch(auto ?? '', /点名/)
  assert.match(await officialSvgContext(admitted('@官方SVG:scene 试试'), false) ?? '', /点名.*\n.*Example guide: scene/)
  Object.assign(plugin.summary, { installed: true, enabled: false })
  assert.equal(await officialSvgContext(admitted()), undefined)
  assert.match(await officialSvgContext(admitted('@官方SVG 画图')) ?? '', /未取得/)
  assert.deepEqual(calls, ['plugin/read', 'plugin/skill/read', 'plugin/read', 'plugin/skill/read', 'plugin/read', 'plugin/read'])
})

test('automatic lookup times out quietly without consuming the full explicit deadline', async t => {
  const state = nativeFixture(t)
  state.stalled = true
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = officialSvgContext(admitted())
  t.mock.timers.tick(6_000)
  assert.equal(await pending, undefined)
  assert.equal(state.launches, 1)
  assert.deepEqual(state.calls, [])
})
