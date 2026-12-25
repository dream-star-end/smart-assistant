import * as assert from 'node:assert/strict'
import { after, describe, it, test } from 'node:test'
import {
  getEngineCapabilities,
  resolveNativeCompactMode,
  resolvePromptSlotProfile,
} from '../engine/engineAdapter.js'
import {
  BASELINE_RESTRICT_END,
  BASELINE_RESTRICT_START,
  PROMPT_SESSION_CONTEXT_MARKER,
  buildAgentsSlot,
  buildPromptContext,
  resolvePromptUserRole,
  selectPromptBlocks,
  stripBaselineRestrictions,
} from '../promptSlots.js'
import { usesStaticFirstPromptLayout } from '../subprocessRunner.js'
import { ownerSoundHint } from '../promptSlotAgentsAndSkills.js'

test('Sound is only advertised to the personal operator in direct main web chats', () => {
  const ctx = { agentId: 'main', sessionKey: 'agent:main:webchat:dm:demo' }
  const facts = { instance: 'v5-selfhost' as const, uid: '3', hostBin: 'host' }
  assert.match(ownerSoundHint(ctx, facts), /oc-sound sfx/)
  assert.equal(ownerSoundHint(ctx, { ...facts, instance: 'v5-commercial' }), '')
  assert.equal(ownerSoundHint(ctx, { ...facts, uid: '4' }), '')
  assert.equal(ownerSoundHint(ctx, { ...facts, hostBin: null }), '')
  assert.equal(ownerSoundHint({ ...ctx, agentId: 'advisor' }, facts), '')
  assert.equal(ownerSoundHint({ ...ctx, sessionKey: 'agent:main:wechat:dm:demo' }, facts), '')
  assert.equal(ownerSoundHint({ ...ctx, sessionKey: ctx.sessionKey + ':subagent:x' }, facts), '')
})

const text = [
  'head',
  '<!-- oc-engine:ccb:start -->',
  '- CCB line',
  '<!-- oc-engine:ccb:end -->',
  '<!-- oc-engine:codex:start -->',
  '- Codex line',
  '<!-- oc-engine:codex:end -->',
  '<!-- oc-engine:ccb,codex:start -->',
  '- shared line',
  '<!-- oc-engine:ccb,codex:end -->',
  '<!-- oc-engine:cursor:start -->',
  '- Cursor line',
  '<!-- oc-engine:cursor:end -->',
  '',
  '<!-- oc-channel:wechat:start -->',
  '## WeChat',
  'rules',
  '<!-- oc-channel:wechat:end -->',
  '',
  '## Next',
  '',
].join('\n')

describe('engine / channel blocks in platform text (OCV5-382)', () => {
  it('keeps only the current engine lines and never leaves markers', () => {
    assert.equal(
      selectPromptBlocks(text, 'ccb', 'webchat'),
      'head\n- CCB line\n- shared line\n\n## Next\n',
    )
    assert.equal(
      selectPromptBlocks(text, 'cursor', null),
      'head\n- Cursor line\n\n## WeChat\nrules\n\n## Next\n',
    )
    const all = selectPromptBlocks(text, null, null)
    for (const line of [
      '- CCB line',
      '- Codex line',
      '- shared line',
      '- Cursor line',
      '## WeChat',
    ]) {
      assert.ok(all.includes(line), line)
    }
    assert.doesNotMatch(all, /<!-- oc-(engine|channel):/)
  })

  it('a CCB webchat session gets neither Codex/Cursor channel rules nor WeChat rules', async () => {
    const slot = await buildAgentsSlot({
      agentId: 'main',
      provider: 'ccb',
      sessionKey: 'agent:main:webchat:dm:abc',
      delegateModelCatalog: false,
    })
    assert.match(slot.content, /AskUserQuestion/)
    assert.doesNotMatch(
      slot.content,
      /request_user_input|present_options|oc-memory delegate --goal/,
    )
    assert.doesNotMatch(slot.content, /微信通道操作技能/)
    assert.doesNotMatch(slot.content, /<!-- oc-(engine|channel):/)
  })

  it('without a known engine or channel every rule stays', async () => {
    const slot = await buildAgentsSlot({ agentId: 'main', delegateModelCatalog: false })
    for (const needle of [
      'AskUserQuestion',
      'request_user_input',
      'present_options',
      '微信通道操作技能',
    ]) {
      assert.ok(slot.content.includes(needle), needle)
    }
    assert.doesNotMatch(slot.content, /<!-- oc-(engine|channel):/)
  })

  it('OCV5-1149 P1-1b: resolves dedicated promptSlotProfile for antigravity/grok/zcode without folding to other, and drops cursor engine capabilities', async () => {
    assert.equal(resolvePromptSlotProfile('ccb'), 'ccb')
    assert.equal(resolvePromptSlotProfile('codex-native'), 'codex')
    assert.equal(resolvePromptSlotProfile('antigravity'), 'antigravity')
    assert.equal(resolvePromptSlotProfile('grok'), 'grok')
    assert.equal(resolvePromptSlotProfile('zcode'), 'zcode')
    assert.equal(resolvePromptSlotProfile('pi'), 'pi')
    assert.equal(resolvePromptSlotProfile('cursor'), null)
    assert.equal(getEngineCapabilities('cursor'), undefined)

    assert.equal(getEngineCapabilities('ccb')?.supportsAdvisor, true)
    assert.equal(getEngineCapabilities('codex')?.supportsAdvisor, true)
    assert.equal(getEngineCapabilities('antigravity')?.supportsAdvisor, true)
    assert.equal(getEngineCapabilities('grok')?.supportsAdvisor, false)
    assert.equal(getEngineCapabilities('zcode')?.supportsAdvisor, false)
    assert.equal(getEngineCapabilities('pi')?.supportsAdvisor, false)

    assert.equal(resolveNativeCompactMode(getEngineCapabilities('ccb'), 'ccb'), 'slash_compact')
    assert.equal(resolveNativeCompactMode(getEngineCapabilities('codex'), 'codex'), 'rpc_handoff')
    assert.equal(resolveNativeCompactMode(getEngineCapabilities('grok'), 'grok'), 'slash_compact')
    assert.equal(resolveNativeCompactMode(getEngineCapabilities('antigravity'), 'antigravity'), 'none')
    assert.equal(resolveNativeCompactMode(getEngineCapabilities('zcode'), 'zcode'), 'none')
    assert.equal(resolveNativeCompactMode(getEngineCapabilities('pi'), 'pi'), 'rpc_handoff')

    for (const provider of ['antigravity', 'grok', 'zcode', 'pi'] as const) {
      const slot = await buildAgentsSlot({
        agentId: 'main',
        provider,
        sessionKey: 'agent:main:webchat:dm:p11b',
        delegateModelCatalog: false,
      })
      assert.ok(slot.content.includes('Antigravity / Grok / ZCode'), `${provider} keeps shared options guidance`)
      assert.doesNotMatch(slot.content, /AskUserQuestion|request_user_input|present_options/)
      assert.doesNotMatch(slot.content, /<!-- oc-(engine|channel):/)
    }
  })
})

async function withoutRemotePlatformSlots<T>(fn: () => Promise<T> | T): Promise<T> {
  const keys = ['OPENCLAUDE_V3_MASTER_BASE_URL', 'OPENCLAUDE_V3_CONTAINER_TOKEN']
  const old = new Map<string, string | undefined>()
  for (const key of keys) {
    old.set(key, process.env[key])
    Reflect.deleteProperty(process.env, key)
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of old) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
  }
}

const catalog = (revision: string, id: string) => ({
  models: [{ modelId: id, engine: 'ccb' as const, available: true }],
  projectionRevision: revision,
  verifiedAt: 5,
})

describe('static-first prompt layout (OCV5-383)', () => {
  it('puts the same static text before the marker for different sessions', async () => {
    await withoutRemotePlatformSlots(async () => {
      const a = await buildPromptContext({
        agentId: 'nonexistent-agent-for-test',
        provider: 'ccb',
        model: 'deepseek-v4-flash',
        cacheLayout: 'static-first',
        delegateModelCatalog: catalog('rev-aaaaaaaaaaaa', 'deepseek-v4-flash'),
      })
      const b = await buildPromptContext({
        agentId: 'nonexistent-agent-for-test',
        provider: 'ccb',
        model: 'deepseek-v4-flash',
        cacheLayout: 'static-first',
        delegateModelCatalog: catalog('rev-bbbbbbbbbbbb', 'kimi-k3'),
      })
      const [aStatic, aDynamic] = a.content.split(PROMPT_SESSION_CONTEXT_MARKER)
      const [bStatic, bDynamic] = b.content.split(PROMPT_SESSION_CONTEXT_MARKER)
      assert.equal(a.content.split(PROMPT_SESSION_CONTEXT_MARKER).length, 2)
      assert.equal(aStatic, bStatic)
      assert.notEqual(aDynamic, bDynamic)
      assert.match(aStatic!, /# Platform capabilities/)
      assert.match(aStatic!, /# 学习系统/)
      assert.match(aDynamic!, /## 委派可用型号/)
      assert.doesNotMatch(aStatic!, /## 委派可用型号|rev-aaaa/)
      assert.ok(a.applied.some((slot) => slot.name === 'AGENTS_DYNAMIC'))
    })
  })

  it('keeps the legacy order and no marker when the layout is not requested', async () => {
    await withoutRemotePlatformSlots(async () => {
      const legacy = await buildPromptContext({
        agentId: 'nonexistent-agent-for-test',
        provider: 'ccb',
        model: 'deepseek-v4-flash',
        delegateModelCatalog: catalog('rev-aaaaaaaaaaaa', 'deepseek-v4-flash'),
      })
      assert.doesNotMatch(legacy.content, /oc:session-context/)
      assert.ok(
        legacy.content.indexOf('## 委派可用型号') < legacy.content.indexOf('# 学习系统'),
        'delegate models stay inside AGENTS, before TOOLS',
      )
      assert.ok(!legacy.applied.some((slot) => slot.name === 'AGENTS_DYNAMIC'))
    })
  })

  it('is used only for the CCB harness outside the Box-resident CLI', () => {
    assert.equal(usesStaticFirstPromptLayout('ccb', false), true)
    assert.equal(usesStaticFirstPromptLayout('ccb', undefined), true)
    assert.equal(usesStaticFirstPromptLayout('ccb', true), false)
    assert.equal(usesStaticFirstPromptLayout('official-cc', false), false)
  })
})

describe('WeChat channel operation skill prompt', () => {
  it('is present in the shared AGENTS slot with exact media path rules', async () => {
    const slot = await buildAgentsSlot({ agentId: 'main' })
    assert.match(slot.content, /微信通道操作技能/)
    assert.match(slot.content, /(?:\/home\/agent\/\.openclaude\/)?uploads\/<安全文件名>/)
    assert.match(slot.content, /\/home\/agent\/\.openclaude\/generated\/<安全文件名>/)
    assert.match(slot.content, /最终(?:回复|回答)/)
    assert.match(slot.content, /思考(?:过程或|\/)工具(?:调用)?说明/)
    assert.match(slot.content, /A-Za-z0-9/)
    assert.match(slot.content, /png\/jpg\/jpeg\/gif\/webp/)
    assert.match(slot.content, /txt(?:` 或 `|\/)md/)
  })

  it('always advertises the official Playwright CLI workflow (browser retired from MCP)', async () => {
    // Browser is now the always-available isolated oc-browser launcher +
    // official Playwright CLI; it never depends on browser_* MCP tools.
    const slot = await buildAgentsSlot({ agentId: 'main', availableMcpTools: [] })
    assert.match(slot.content, /## 浏览器操作 \(CLI\)/)
    assert.match(slot.content, /`oc-browser`/)
    assert.match(slot.content, /(?:oc-browser )?open <url>/)
    assert.match(slot.content, /`snapshot`/)
    // The CLI name is established by open; the compact workflow abbreviates subcommands.
    assert.match(slot.content, /`click(?:`\/`|\/)fill(?:`\/`|\/)press`/)
    assert.match(slot.content, /skill_view\("browser"\)/)
    assert.doesNotMatch(slot.content, /browser_navigate|browser_snapshot/)
  })

  it('is injected into DeepSeek/CCB prompt context', async () => {
    await withoutRemotePlatformSlots(async () => {
      const result = await buildPromptContext({
        agentId: 'nonexistent-agent-for-test',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
      })
      assert.match(result.content, /微信通道操作技能/)
      assert.match(result.content, /\/home\/agent\/\.openclaude\/generated\/example\.txt/)
      assert.ok(result.applied.some((slot) => slot.name === 'AGENTS'))
    })
  })

  it('is injected into Codex-native prompt context', async () => {
    await withoutRemotePlatformSlots(async () => {
      const result = await buildPromptContext({
        agentId: 'nonexistent-agent-for-test',
        provider: 'codex-native',
        model: 'gpt-5.6-sol',
      })
      assert.match(result.content, /微信通道操作技能/)
      assert.match(result.content, /最终回答/)
      assert.match(result.content, /\/home\/agent\/\.openclaude\/generated\/example\.txt/)
      assert.ok(result.applied.some((slot) => slot.name === 'AGENTS'))
    })
  })
})

describe('resolvePromptUserRole', () => {
  const saved = process.env.OC_USER_ROLE
  after(() => {
    if (saved === undefined) delete process.env.OC_USER_ROLE
    else process.env.OC_USER_ROLE = saved
  })

  it('defaults to user', () => {
    delete process.env.OC_USER_ROLE
    assert.equal(resolvePromptUserRole(), 'user')
    assert.equal(resolvePromptUserRole({}), 'user')
    assert.equal(resolvePromptUserRole({ userRole: 'user' }), 'user')
  })

  it('accepts ctx.userRole=admin over env', () => {
    process.env.OC_USER_ROLE = 'user'
    assert.equal(resolvePromptUserRole({ userRole: 'admin' }), 'admin')
  })

  it('reads OC_USER_ROLE=admin when ctx omitted', () => {
    process.env.OC_USER_ROLE = 'admin'
    assert.equal(resolvePromptUserRole(), 'admin')
  })

  it('treats unknown env as user', () => {
    process.env.OC_USER_ROLE = 'owner'
    assert.equal(resolvePromptUserRole(), 'user')
  })
})

describe('stripBaselineRestrictions', () => {
  it('is a no-op without markers', () => {
    assert.equal(stripBaselineRestrictions('hello\n'), 'hello\n')
  })

  it('removes a marked restriction block', () => {
    const src = [
      'keep-before',
      BASELINE_RESTRICT_START,
      '你不做什么',
      BASELINE_RESTRICT_END,
      'keep-after',
      '',
    ].join('\n')
    const out = stripBaselineRestrictions(src)
    assert.ok(out.includes('keep-before'))
    assert.ok(out.includes('keep-after'))
    assert.ok(!out.includes('你不做什么'))
    assert.ok(!out.includes(BASELINE_RESTRICT_START))
  })

  it('leaves text unchanged when markers are unbalanced', () => {
    const src = `${BASELINE_RESTRICT_START}\norphan\n`
    assert.equal(stripBaselineRestrictions(src), src)
  })
})

describe('prompt MCP availability projection', () => {
  test('explicitly empty tools never advertise unavailable platform functions', async () => {
    const result = await buildPromptContext({
      agentId: 'main',
      provider: 'zcode',
      availableMcpTools: [],
    })
    for (const name of [
      'skill_search',
      'skill_view',
      'create_reminder',
      'delegate_task',
      'send_to_agent',
    ]) {
      assert.equal(result.content.includes(name), false, name)
    }
    assert.match(result.content, /\uFF08\u5F53\u524D\u672A\u6CE8\u518C\uFF09/)
  })

  test('registered skill and reminder functions retain their actionable instructions', async () => {
    const result = await buildPromptContext({
      agentId: 'main',
      provider: 'zcode',
      availableMcpTools: [
        'skill_search',
        'skill_list',
        'skill_view',
        'skill_save',
        'create_reminder',
        'list_reminders',
        'update_reminder',
        'delete_reminder',
      ],
    })
    assert.match(result.content, /skill_search\(query\)/)
    assert.match(result.content, /skill_view\(/)
    assert.match(result.content, /create_reminder\(/)
    assert.equal(result.content.includes('delegate_task'), false)
  })
})

describe('taskboard acceptance instructions (OCV5-446)', () => {
  for (const provider of ['ccb', 'codex', 'cursor']) {
    for (const cacheLayout of ['legacy', 'static-first'] as const) {
      it(`${provider}/${cacheLayout}: permits scoped acceptance with audit without removing human approval`, async () => {
        const result = await buildPromptContext({
          agentId: 'nonexistent-agent-for-taskboard-test',
          provider,
          cacheLayout,
          sessionKey: 'agent:nonexistent-agent-for-taskboard-test:webchat:dm:rules',
          delegateModelCatalog: false,
          availableMcpTools: ['present_task_approval', 'task_get', 'task_approve'],
        })

        // OCV5-759 / OCV5-1024: retain each authorization/evidence boundary, including personal-edition audited cancel.
        assert.match(result.content, /用户明确授权且接口支持时,Agent 可用/)
        assert.match(result.content, /先读任务及评论并核真实证据/)
        assert.match(result.content, /oc-task ticket done/)
        assert.match(result.content, /oc-task ticket cancel/)
        assert.match(result.content, /expectedVersion.*reason.*evidence/)
        assert.match(result.content, /写后回读状态与审计/)
        assert.match(result.content, /商业版取消与全环境重开仍由人操作/)
        assert.match(result.content, /仍需用户本人批准.*present_task_approval/)
        assert.match(result.content, /贴审批卡并立刻结束本回合/)
        assert.doesNotMatch(result.content, /done[^\n]*永远不属于 AI/)
      })
    }
  }
})
