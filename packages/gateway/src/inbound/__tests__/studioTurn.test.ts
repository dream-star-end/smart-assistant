import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { test } from 'node:test'
import { userSentTurnFrames } from '../../contracts/routeWireFrames.js'
import { bumpCodexNativeGeneration, getCodexNativeGeneration } from '../../engine/codexNativeGeneration.js'
import { pinStudioTurn, studioSkillInputs, studioTurnPin } from '../../engine/codexStudioInput.js'
import { buildHistoricalContextPayload } from '../../historicalContextPayload.js'
import type { PersonalNativeTurn } from '../personalNative.js'
import { prepareStudioTurn, studioChoice } from '../studioTurn.js'

const sheet = [{ name: '设计一张海报.xlsx', mimeType: 'application/octet-stream', kind: 'file' }]
const suffix = ' — 请优先使用上述插件工具完成本轮任务。'

test('match the actual request, not example text, attachment name, context or a bare upload', () => {
  for (const text of ['', '你好', '这张海报是什么风格？', '解释什么是产品设计', '暂不要设计原型',
    '翻译「做一张海报」', '“画一张海报”', '帮我修改代码修复界面报错', '怎么生成 SVG？',
    '介绍数据分析插件', '数据分析', '产品设计', '数据分析是什么', '别自动匹配，分析数据', '不用插件分析销售表格', '/run 设计原型', '@别的插件 制作海报',
    '[引用最近任务] 《设计原型》(id:123)\n\n早', '[使用插件] GitHub (连接器)' + suffix + '\n\n分析销售数据',
    '[使用插件] 产品设计 (插件)' + suffix, '不要用插件制作图标', 'do not design a poster']) {
    assert.equal(studioChoice(text, sheet), undefined, text)
  }
})

test('natural requests in both languages pick only corresponding creative workflows', () => {
  for (const [text, name] of [
    ['请分析这份数据，解释下滑原因', 'data-analytics'], ['做咖啡海报，不要文字', 'creative-production'],
    ['按截图设计一个可点击原型', 'product-design'], ['帮我优化这个界面', 'product-design'],
    ['Build a travel booking prototype', 'product-design'], ['为咖啡品牌做张海报', 'creative-production'],
    ['Create a poster', 'creative-production'], ['分析销售额，找出异常月份', 'data-analytics'],
    ['Analyze quarterly sales', 'data-analytics'], ['用本地工具画一个 SVG 图标', 'clarvy-svg-3d'],
    ['离线制作三维场景', 'clarvy-svg-3d'],
  ]) {
    assert.deepEqual(studioChoice(text, [])?.names, [name], text)
  }
  assert.equal(studioChoice('画个小猫图标，不要文字', [])?.official, true)
  assert.deepEqual(studioChoice('做一个山海图标，要可编辑 SVG', [])?.names, [])
  assert.equal(studioChoice('做一个山海图标，要可编辑 SVG', [])?.official, true)
  assert.deepEqual(studioChoice('分析一下', sheet)?.names, ['data-analytics'])
  assert.equal(studioChoice('分析一下', []), undefined)
  assert.deepEqual(studioChoice('分析销售额。再做一张海报', [])?.names, ['data-analytics', 'creative-production'])
})

test('specific menu choices and gallery drafts supersede automatic classification', () => {
  const request = '[使用插件] 产品设计 (插件)、创意画板 (插件)' + suffix + '\n\n制作 SVG 图标'
  assert.deepEqual(studioChoice(request, []), {
    text: '制作 SVG 图标', manual: true, names: ['product-design', 'creative-production'],
  })
  for (const [mention, name] of [['产品设计', 'product-design'], ['数据分析', 'data-analytics'],
    ['创意画板', 'creative-production'], ['矢量与三维设计', 'clarvy-svg-3d']]) {
    assert.deepEqual(studioChoice('@' + mention + ' 制作图标', [])?.names, [name])
  }
})

test('one turn only: history wrapping retains the pin but serialized content, another session and revoked generation do not', () => {
  const block = { type: 'text', text: '分析销售额' }
  const pin = { names: ['data-analytics', 'data-analytics', '../fake'], sessionKey: 'a', generation: getCodexNativeGeneration() }
  pinStudioTurn(block, pin)
  const payload = buildHistoricalContextPayload([{ role: 'user', content: 'old' }], [block]) ?? [block]
  const bound = studioTurnPin(payload)!
  assert.deepEqual(bound.names, ['data-analytics'])
  assert.deepEqual(studioSkillInputs(bound, 'a'), [{ type: 'skill', name: 'data-analytics:index',
    path: '/home/agent/.codex/plugins/cache/clarvy-studio/data-analytics/1.0.0/skills/index/SKILL.md' }])
  assert.equal(studioTurnPin(JSON.parse(JSON.stringify(payload))), undefined)
  assert.deepEqual(studioSkillInputs(bound, 'b'), [])
  bumpCodexNativeGeneration()
  assert.deepEqual(studioSkillInputs(bound, 'a'), [])
})

test('an ineligible or unavailable local lane never installs, blocks chat, or reports successful use', async t => {
  const old = { CODEX_HOME: process.env.CODEX_HOME, OC_SELFHOST_ENGINE_LOCAL_TURNS: process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS }
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = v
    }
  })
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  process.env.CODEX_HOME = '/home/agent/.codex'
  const spawn = t.mock.method(childProcess, 'spawn', () => { throw new Error('private') })
  const turn = {
    frame: { channel: 'webchat', peer: { kind: 'dm', id: 'studio' }, content: { text: '制作一张海报' },
      clientMessageId: 'studio', idempotencyKey: 'web:studio:0' },
    session: { agentId: 'main', sessionKey: 'agent:main:webchat:dm:studio', executionTarget: { kind: 'local' },
      runner: { engineId: 'codex' } },
    turnOpts: { inboundCollabMode: 'solo', safeCodexRoute: { requiresOpenaiAuth: true } },
  } as PersonalNativeTurn
  const run = () => prepareStudioTurn(turn, [], 'input')
  assert.equal(await run(), 'input')
  assert.equal(spawn.mock.callCount(), 0)
  userSentTurnFrames.add(turn.frame)
  assert.equal(await run(), 'input')
  assert.equal(spawn.mock.callCount(), 1)
  turn.frame.content.text = '@创意画板 制作海报'
  assert.match(String(await run()), /未能加载指定的本地插件：创意画板/)
  assert.equal(spawn.mock.callCount(), 2)
})
