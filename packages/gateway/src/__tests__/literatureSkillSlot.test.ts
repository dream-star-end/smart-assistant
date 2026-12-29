/**
 * SKILLS_LITERATURE slot — buildLiteratureSkillSlot + setLiteratureSkillProvider 行为契约。
 *
 * 设计契约(改前先改测试):
 *   - 无 provider 注入 → 永远 null(personal 默认状态)
 *   - provider 返 null → null(commercial admin disabled / token 未配)
 *   - provider 返非对象 / 缺 name / 缺 content → null(防御外部脏数据)
 *   - provider 返 content 为空白 → null(trim 后空)
 *   - provider 抛错 → null + warn(不能拖死 prompt 构建,与 modelHint 同型契约)
 *   - provider 返合法 PromptSlot → 透传 name + trimmed content
 *
 *   - buildPromptContext 顺序:SKILLS_LITERATURE 必须出现在 SKILLS 之后、MEMORY 之前
 *   - 无 provider 时 buildPromptContext 不出现 SKILLS_LITERATURE,纯净 fallback
 *
 * 测试隔离:每个 test 后 setLiteratureSkillProvider(null) 防交叉污染(模块级状态)。
 */
import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

// 在 ../promptSlots.js 之前设置 OPENCLAUDE_HOME,storage paths.ts 启动时读这个 env,
// 之后调 MemoryStore 才会落到 tmp 路径而不是真实 HOME。这样下面"造 MEMORY slot"
// 的测试能可控地 emit MEMORY,锁住 SKILLS_LITERATURE < MEMORY 的顺序契约。
const TEST_HOME = mkdtempSync(join(tmpdir(), 'literature-slot-home-'))
process.env.OPENCLAUDE_HOME = TEST_HOME

const {
  buildSkillsSlot,
  buildLiteratureSkillSlot,
  buildPromptContext,
  setLiteratureSkillProvider,
} = await import('../promptSlots.js')

async function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T> | T) {
  const old = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(patch)) {
    old.set(key, process.env[key])
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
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

afterEach(() => {
  setLiteratureSkillProvider(null)
})

describe('buildLiteratureSkillSlot', () => {
  it('returns null when no provider is registered', async () => {
    setLiteratureSkillProvider(null)
    const slot = await buildLiteratureSkillSlot()
    assert.equal(slot, null)
  })

  it('returns null when provider returns null (disabled / token unset)', async () => {
    setLiteratureSkillProvider(async () => null)
    const slot = await buildLiteratureSkillSlot()
    assert.equal(slot, null)
  })

  it('returns null when provider returns a non-object (defensive)', async () => {
    // @ts-expect-error — 故意构造脏数据
    setLiteratureSkillProvider(async () => 'just a string')
    const slot = await buildLiteratureSkillSlot()
    assert.equal(slot, null)
  })

  it('returns null when provider returns object missing name', async () => {
    // @ts-expect-error — 故意构造脏数据
    setLiteratureSkillProvider(async () => ({ content: 'no name' }))
    const slot = await buildLiteratureSkillSlot()
    assert.equal(slot, null)
  })

  it('returns null when provider returns object with empty name', async () => {
    setLiteratureSkillProvider(async () => ({ name: '', content: 'body' }))
    const slot = await buildLiteratureSkillSlot()
    assert.equal(slot, null)
  })

  it('returns null when provider returns object missing content', async () => {
    // @ts-expect-error — 故意构造脏数据
    setLiteratureSkillProvider(async () => ({ name: 'SKILLS_LITERATURE' }))
    const slot = await buildLiteratureSkillSlot()
    assert.equal(slot, null)
  })

  it('returns null when provider returns whitespace-only content', async () => {
    setLiteratureSkillProvider(async () => ({ name: 'SKILLS_LITERATURE', content: '   \n\t  ' }))
    const slot = await buildLiteratureSkillSlot()
    assert.equal(slot, null)
  })

  it('returns null when provider throws (does NOT crash prompt build)', async () => {
    setLiteratureSkillProvider(async () => {
      throw new Error('db down')
    })
    const slot = await buildLiteratureSkillSlot()
    assert.equal(slot, null)
  })

  it('returns slot with provider-supplied name + trimmed content when valid', async () => {
    const raw = '\n\n  # SKILLS_LITERATURE body  \n'
    setLiteratureSkillProvider(async () => ({ name: 'SKILLS_LITERATURE', content: raw }))
    const slot = await buildLiteratureSkillSlot()
    assert.ok(slot)
    assert.equal(slot!.name, 'SKILLS_LITERATURE')
    assert.equal(slot!.content, '# SKILLS_LITERATURE body')
  })
})

describe('buildPromptContext literature slot ordering', () => {
  it('no SKILLS_LITERATURE in applied when provider not registered (personal default)', async () => {
    setLiteratureSkillProvider(null)
    const result = await buildPromptContext({ agentId: 'nonexistent-agent-for-test' })
    const names = result.applied.map((s) => s.name)
    assert.equal(names.includes('SKILLS_LITERATURE'), false)
  })

  it('SKILLS_LITERATURE出现在 TOOLS 之前(MEMORY 之前层),且在 SKILLS 之后(若 SKILLS 存在)', async () => {
    // 契约:SKILLS → SKILLS_LITERATURE → (MEMORY) → TOOLS → MODEL_HINT → RESEARCH → REPO
    setLiteratureSkillProvider(async () => ({
      name: 'SKILLS_LITERATURE',
      content: '# 平台技能: 文献检索',
    }))
    const result = await buildPromptContext({ agentId: 'nonexistent-agent-for-test' })
    const names = result.applied.map((s) => s.name)
    const litIdx = names.indexOf('SKILLS_LITERATURE')
    const toolsIdx = names.indexOf('TOOLS')
    assert.notEqual(litIdx, -1, 'SKILLS_LITERATURE must be emitted when provider returns slot')
    assert.notEqual(toolsIdx, -1, 'TOOLS slot must always be emitted')
    assert.ok(
      litIdx < toolsIdx,
      `SKILLS_LITERATURE (${litIdx}) must come before TOOLS (${toolsIdx})`,
    )
    // SKILLS 可能 null(nonexistent agent 没 skills),只有存在时才校验顺序
    const skillsIdx = names.indexOf('SKILLS')
    if (skillsIdx !== -1) {
      assert.ok(
        skillsIdx < litIdx,
        `SKILLS_LITERATURE (${litIdx}) must come after SKILLS (${skillsIdx})`,
      )
    }
  })

  it('SKILLS_LITERATURE 出现在 MEMORY 之前(造 MEMORY slot 真实锁住顺序)', async () => {
    // NIT 强化:之前测试只锁了 SKILLS_LITERATURE < TOOLS,没法验证 MEMORY 位置。
    // 在 OPENCLAUDE_HOME 下手写 MEMORY.md fixture,触发 buildMemorySlot 真 emit。
    const agentId = 'literature-slot-mem-test'
    const agentDir = join(TEST_HOME, 'agents', agentId)
    mkdirSync(join(agentDir, 'memory'), { recursive: true })
    writeFileSync(
      join(agentDir, 'MEMORY.md'),
      '- [test-mem-entry](dummy.md) — fixture for slot ordering test\n',
      'utf-8',
    )

    setLiteratureSkillProvider(async () => ({
      name: 'SKILLS_LITERATURE',
      content: '# 平台技能: 文献检索',
    }))
    const result = await buildPromptContext({ agentId })
    const names = result.applied.map((s) => s.name)
    const litIdx = names.indexOf('SKILLS_LITERATURE')
    const memIdx = names.indexOf('MEMORY')
    assert.notEqual(litIdx, -1, 'SKILLS_LITERATURE must be emitted')
    assert.notEqual(memIdx, -1, 'MEMORY must be emitted given the fixture')
    assert.ok(
      litIdx < memIdx,
      `SKILLS_LITERATURE (${litIdx}) must come before MEMORY (${memIdx})`,
    )
  })

  it('content 实际包含 provider 返回的文本', async () => {
    setLiteratureSkillProvider(async () => ({
      name: 'SKILLS_LITERATURE',
      content: '# 平台技能: 文献检索\nPOST /v3/literature/search',
    }))
    const result = await buildPromptContext({ agentId: 'nonexistent-agent-for-test' })
    assert.match(result.content, /平台技能: 文献检索/)
    assert.match(result.content, /POST \/v3\/literature\/search/)
  })

  it('codex-native provider 跳过 SKILLS_LITERATURE 注入(env scrub 拿不到 bearer)', async () => {
    // M1a 复活的安全 gate:codex 子进程的 spawn env 被 buildCodexEnv() scrub
    // 掉所有 OPENCLAUDE_*/ANTHROPIC_*/CLAUDE_CODE_* 前缀 env,看不到容器身份
    // bearer (OPENCLAUDE_V3_CONTAINER_TOKEN)。注入 literature slot 会把 master
    // 凭证通道提示泄给 codex 且必然 401。CodexAdapter 构造内核时强制
    // provider='codex-native',保证本 gate 对 codex engine 恒命中。
    setLiteratureSkillProvider(async () => ({
      name: 'SKILLS_LITERATURE',
      content: '# 平台技能: 文献检索 LITERATURE_PROVIDER_PRIVATE_SENTINEL',
    }))
    const result = await buildPromptContext({
      agentId: 'nonexistent-agent-for-test',
      provider: 'codex-native',
    })
    const names = result.applied.map((s) => s.name)
    assert.equal(
      names.includes('SKILLS_LITERATURE'),
      false,
      'codex-native must NOT receive SKILLS_LITERATURE slot',
    )
    assert.equal(result.content.includes('LITERATURE_PROVIDER_PRIVATE_SENTINEL'), false)
  })

  it('CCB providers (claude-subscription / minimax) 仍然注入 SKILLS_LITERATURE', async () => {
    // 反向 spot check:确保 codex 跳过逻辑不误伤 CCB 路径。任何不是 'codex-native'
    // 的 provider 都应继续渲染该 slot —— CCB 子进程不 scrub env,能拿到 bearer。
    setLiteratureSkillProvider(async () => ({
      name: 'SKILLS_LITERATURE',
      content: '# 平台技能: 文献检索',
    }))
    for (const provider of ['claude-subscription', 'minimax', undefined]) {
      const result = await buildPromptContext({
        agentId: 'nonexistent-agent-for-test',
        provider,
      })
      const names = result.applied.map((s) => s.name)
      assert.equal(
        names.includes('SKILLS_LITERATURE'),
        true,
        `provider=${provider ?? 'undefined'} should still receive SKILLS_LITERATURE`,
      )
    }
  })
})

describe('buildSkillsSlot baseline overlay', () => {
  it('keeps valid reference chapters out of the inline menu while retaining all authorized topics in deferred recall', async (t) => {
    const agentId = 'reference-slot-agent'
    const baseline = mkdtempSync(join(TEST_HOME, 'catalog-'))
    const privateRoot = join(TEST_HOME, 'agents', agentId, 'skills')
    t.after(() => {
      rmSync(baseline, { recursive: true, force: true })
      rmSync(privateRoot, { recursive: true, force: true })
    })
    const put = (root: string, slug: string, tags = '') => {
      mkdirSync(join(root, slug), { recursive: true })
      writeFileSync(join(root, slug, 'SKILL.md'),
        `---\nname: ${slug}\ndescription: ${slug} guide\ntags: [${tags}]\n---\n# ${slug}\n`)
    }
    put(privateRoot, 'private-parent')
    put(baseline, 'main-guide')
    put(baseline, 'part-one', 'reference-for:main-guide')
    put(baseline, 'blog-writer', 'reference-for:main-guide')
    put(baseline, 'full-guide', 'reference-for:main-guide, recall-topic')
    put(baseline, 'ambiguous', 'reference-for:main-guide, reference-for:other')
    put(baseline, 'other')
    put(baseline, 'wrong-layer', 'reference-for:private-parent')

    await withEnv({ OPENCLAUDE_BASELINE_SKILLS_DIR: baseline }, async () => {
      const ctx = { agentId, availableMcpTools: ['skill_search', 'skill_view'] }
      const menu = await buildSkillsSlot(ctx)
      const deferred = new Set<string>()
      const deferredSlot = await buildSkillsSlot({
        ...ctx,
        deferSkills: (skills, topics) => {
          skills.forEach(s => deferred.add(s.name))
          assert.deepEqual(topics?.map(s => s.name).sort(), ['blog-writer', 'full-guide', 'part-one'])
          assert.match(topics?.find(s => s.name === 'blog-writer')?.deliveryHint ?? '', /正文用 body/)
          assert.equal(topics?.find(s => s.name === 'full-guide')?.deliveryHint, undefined)
        },
      })
      for (const slug of ['main-guide', 'ambiguous', 'wrong-layer', 'private-parent']) {
        assert.ok(menu?.content.includes(`**${slug}**`), slug)
        assert.ok(deferred.has(slug), slug)
      }
      // Folded chapters stay out of the inline # Skills menu, but remain recallable in AstraTurnRecall
      // via deferred topics without needing a secondary recall-topic / deliveryHint whitelist.
      assert.doesNotMatch(menu!.content, /\*\*part-one\*\*/)
      assert.equal(deferred.has('part-one'), false)
      assert.equal(deferred.has('blog-writer'), false)
      assert.doesNotMatch(menu!.content, /blog-writer|full-guide|正文用 body/)
      // Static deferred SKILLS prefix stays unchanged.
      assert.equal(
        deferredSlot?.content,
        '# Skills\n按任务用 skill_search(query) 查找、skill_view(name) 加载；已知技能直接加载。',
      )
      const overlay = await buildSkillsSlot({
        ...ctx,
        frozenProjectContext: {
          boardProjectId: '22222222-2222-4222-8222-222222222222', bound: true,
          contextVersion: 1, assetsRevision: 0, assets: [], workspaceSpec: null,
          workspaceCwd: null, cwdSource: null, instructions: null, projectMdSha256: null,
          skills: [{ name: 'blog-writer', description: 'project', files: [], skillMd: '', treeSha256: '' }],
          skillManifestSha256: '', officialMemory: [], officialMemoryIndex: null, officialMemoryManifestSha256: null,
        },
        deferSkills: (skills, topics) => {
          assert.deepEqual(skills.find(s => s.name === 'blog-writer'), { name: 'blog-writer', description: 'project' })
          assert.deepEqual(topics?.map(s => s.name).sort(), ['full-guide', 'part-one'])
        },
      })
      assert.doesNotMatch(overlay!.content, /正文用 body|full-guide|blog-writer/)
      const parentDraft = await buildSkillsSlot({
        ...ctx, skillEvalDraft: { name: 'main-guide', dir: join(baseline, 'main-guide') },
      })
      assert.match(parentDraft!.content, /\*\*blog-writer\*\*/)

      const draft = await buildSkillsSlot({
        ...ctx,
        skillEvalDraft: { name: 'part-one', dir: join(baseline, 'part-one') },
      })
      assert.match(draft!.content, /\*\*part-one\*\*/)
    })
  })

  it('includes platform baseline skills when OPENCLAUDE_BASELINE_SKILLS_DIR is set', async () => {
    const baselineRoot = mkdtempSync(join(tmpdir(), 'prompt-baseline-skills-'))
    mkdirSync(join(baselineRoot, 'skill-search'), { recursive: true })
    writeFileSync(
      join(baselineRoot, 'skill-search', 'SKILL.md'),
      [
        '---',
        'name: skill-search',
        'description: "搜索和发现可用 skills"',
        'version: 1.0.0',
        '---',
        '',
        '# skill-search',
      ].join('\n'),
      'utf-8',
    )

    await withEnv({ OPENCLAUDE_BASELINE_SKILLS_DIR: baselineRoot }, async () => {
      const slot = await buildSkillsSlot({ agentId: 'baseline-slot-test-agent' })
      assert.ok(slot)
      assert.match(slot!.content, /\*\*skill-search\*\* \[platform\]/)
      assert.match(slot!.content, /skill_search\(query\)/)
    })
  })

  it('orders the injected menu by frontmatter priority (desc) instead of pure alphabetical truncation', async () => {
    const baselineRoot = mkdtempSync(join(tmpdir(), 'prompt-baseline-prio-'))
    const writeSkill = (name: string, priority?: number) => {
      mkdirSync(join(baselineRoot, name), { recursive: true })
      writeFileSync(
        join(baselineRoot, name, 'SKILL.md'),
        [
          '---',
          `name: ${name}`,
          `description: "${name} desc"`,
          ...(priority !== undefined ? [`priority: ${priority}`] : []),
          '---',
          '',
          `# ${name}`,
        ].join('\n'),
        'utf-8',
      )
    }
    // 16 个技能:字母序最末的 zz-core 带高优先级,字母序靠前的一批不带优先级。
    for (let i = 1; i <= 15; i++) writeSkill(`aa-filler-${String(i).padStart(2, '0')}`)
    writeSkill('zz-core', 9)

    await withEnv({ OPENCLAUDE_BASELINE_SKILLS_DIR: baselineRoot }, async () => {
      const slot = await buildSkillsSlot({ agentId: 'prio-slot-test-agent' })
      assert.ok(slot)
      // 平台核心桶配额放宽至 12（仍受 3600B 硬上限兜底）：priority 排序让 zz-core 排第一，共 12 个上榜，余 4 个折叠。
      assert.match(slot!.content, /\*\*zz-core\*\*/)
      const entries = slot!.content.split('\n').filter((l) => l.startsWith('- **'))
      assert.equal(entries.length, 12)
      assert.match(entries[0] ?? '', /zz-core/)
      assert.match(slot!.content, /还有 4 个/)
    })
  })

  it('falls back to user-only skills when OPENCLAUDE_BASELINE_SKILLS_DIR is invalid', async () => {
    await withEnv(
      { OPENCLAUDE_BASELINE_SKILLS_DIR: '/definitely/not/a/real/baseline' },
      async () => {
        await assert.doesNotReject(async () => {
          await buildSkillsSlot({ agentId: 'invalid-baseline-slot-test-agent' })
        })
      },
    )
  })
})
