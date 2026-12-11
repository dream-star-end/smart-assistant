/**
 * OCV5-1201 P2: collaborator capability truncation, concise model/provider tags,
 * and scheduled-task anti-misuse hint in TOOLS slot.
 */
import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'oc-p2-slots-'))
process.env.OPENCLAUDE_HOME = TEST_HOME
for (const key of [
  'OPENCLAUDE_PLATFORM_PROMPTS_DIR',
  'OPENCLAUDE_V3_MASTER_BASE_URL',
  'OPENCLAUDE_V3_CONTAINER_TOKEN',
  'OPENCLAUDE_BASELINE_SKILLS_DIR',
  'OC_USER_ROLE',
]) {
  Reflect.deleteProperty(process.env, key)
}

const {
  buildAgentsSlot,
  buildToolsSlot,
  resetPromptSlotAssetCachesForTests,
  truncateCollaboratorSummary,
} = await import('../promptSlots.js')

after(() => {
  resetPromptSlotAssetCachesForTests()
  rmSync(TEST_HOME, { recursive: true, force: true })
})

describe('truncateCollaboratorSummary', () => {
  it('cuts wrapped CJK intro lines at the last complete sentence terminator', () => {
    const line =
      '你是「编程专家」,帮用户把编程任务从「需求 / 报错」一路做到「验证通过的可用代码」。真实编程'
    assert.equal(
      truncateCollaboratorSummary(line),
      '你是「编程专家」,帮用户把编程任务从「需求 / 报错」一路做到「验证通过的可用代码」。',
    )
  })

  it('strips dangling comma or arrow on wrapped lines and appends ellipsis', () => {
    assert.equal(
      truncateCollaboratorSummary(
        '你是「通用专家」,一个不预设领域的全栈 AI 助理:编程、写作、分析、检索、办公文件、日常问答都接,',
      ),
      '你是「通用专家」,一个不预设领域的全栈 AI 助理:编程、写作、分析、检索、办公文件、日常问答都接…',
    )
    assert.equal(
      truncateCollaboratorSummary(
        '你是「科研专家」,陪用户把一个研究从头做到尾:选题澄清 → 多源文献检索 → 入库精读 →',
      ),
      '你是「科研专家」,陪用户把一个研究从头做到尾:选题澄清 → 多源文献检索 → 入库精读…',
    )
  })

  it('prefers sentence ending within 80 chars and otherwise cuts at a natural break <= 79 chars', () => {
    const twoSentences =
      '你是「架构与安全审计专家」,专注于对代码库执行高严谨度的安全与架构审计。同时针对多租户权限边界、并发一致性与数据库迁移风险提供详尽的分级报告与最小修复建议确保上线前无遗留高危隐患。'
    assert.ok(twoSentences.length > 80, `expected > 80, got ${twoSentences.length}`)
    const res1 = truncateCollaboratorSummary(twoSentences)
    assert.equal(res1, '你是「架构与安全审计专家」,专注于对代码库执行高严谨度的安全与架构审计。')
    assert.ok(res1.length <= 80)

    const longSemicolon =
      '你是「全栈架构与开发专家」:负责系统架构评审与高并发后端服务建设；覆盖数据库查询调优、自动化测试矩阵、全链路性能压测、容器编排、线上监控告警、灰度发布与线上稳定性保障全流程落地实施。'
    assert.ok(longSemicolon.length > 80, `expected > 80, got ${longSemicolon.length}`)
    const resSemi = truncateCollaboratorSummary(longSemicolon)
    assert.equal(resSemi, '你是「全栈架构与开发专家」:负责系统架构评审与高并发后端服务建设；')

    const longSingleClause =
      '你是「测试与自动化 QA 专家」,负责制定端到端测试矩阵,覆盖核心用户旅程、异常输入、鉴权边界、并发与重复点击、刷新恢复、日志采集以及多视口浏览器兼容性与回归防线'
    assert.ok(longSingleClause.length > 80, `expected > 80, got ${longSingleClause.length}`)
    const res2 = truncateCollaboratorSummary(longSingleClause)
    assert.ok(res2.length <= 80, `expected <= 80 chars, got ${res2.length}: ${res2}`)
    assert.ok(res2.endsWith('…'))
    assert.doesNotMatch(res2, /[，,、:：→]$/)
    assert.equal(
      res2,
      '你是「测试与自动化 QA 专家」,负责制定端到端测试矩阵,覆盖核心用户旅程、异常输入、鉴权边界、并发与重复点击、刷新恢复…',
    )
  })

  it('preserves short clean summaries and rejects punctuation-only noise', () => {
    assert.equal(truncateCollaboratorSummary('Original capability summary v1'), 'Original capability summary v1')
    assert.equal(truncateCollaboratorSummary('代码和方案审计'), '代码和方案审计')
    assert.equal(truncateCollaboratorSummary('--- →'), '')
  })
})

describe('buildAgentsSlot collaborator list formatting', () => {
  it('omits [任意模型, 继承全局] noise, keeps explicit model/provider, and cleans summaries', async () => {
    resetPromptSlotAssetCachesForTests()
    const agents = [
      { id: 'main', displayName: '全能助手', model: 'deepseek-v4-flash', cap: '默认全能助手。' },
      {
        id: 'general-assistant',
        displayName: '通用专家',
        model: 'auto',
        cap: '你是「通用专家」,一个不预设领域的全栈 AI 助理:编程、写作、分析、检索、办公文件、日常问答都接,',
      },
      {
        id: 'office-assistant',
        displayName: '办公专家',
        cap: '你是「办公专家」,帮用户把办公任务从「读资料/给要求」一路做到「可下载成品」。办公真实',
      },
      {
        id: 'auditor',
        displayName: '审查员',
        model: 'gpt-6.2-astra',
        cap: '你是「审查员」,一个专门用于代码和方案审计的智能体,服务于编程开发领域。',
      },
      {
        id: 'research-assistant',
        displayName: '科研专家',
        model: 'deepseek-v4-pro',
        provider: 'ccb',
        cap: '你是「科研专家」,陪用户把一个研究从头做到尾:选题澄清 → 多源文献检索 → 入库精读 →',
      },
      {
        id: 'explorer',
        displayName: '探索者',
        model: 'auto',
        provider: 'antigravity',
        cap: '代码库探索与调研。',
      },
    ]

    for (const a of agents) {
      const dir = join(TEST_HOME, 'agents', a.id)
      mkdirSync(join(dir, 'memory'), { recursive: true })
      writeFileSync(join(dir, 'CLAUDE.md'), `# ${a.displayName}\n${a.cap}\n`, 'utf8')
    }

    const yamlLines = ['agents:']
    for (const a of agents) {
      yamlLines.push(`  - id: ${a.id}`, `    displayName: ${a.displayName}`, '    source: marketplace')
      if (a.model) yamlLines.push(`    model: ${a.model}`)
      if (a.provider) yamlLines.push(`    provider: ${a.provider}`)
    }
    yamlLines.push('routes: []', 'default: main', '')
    writeFileSync(join(TEST_HOME, 'agents.yaml'), yamlLines.join('\n'), 'utf8')

    const slot = await buildAgentsSlot({
      agentId: 'main',
      provider: 'ccb',
      sessionKey: 'agent:main:webchat:dm:p2-test',
      delegateModelCatalog: false,
    })

    assert.doesNotMatch(slot.content, /继承全局/)
    assert.doesNotMatch(slot.content, /\[任意模型\]|\[默认模型\]|\[任意模型, 继承全局\]|\[默认模型, 继承全局\]/)

    assert.match(
      slot.content,
      /- \*\*通用专家\*\* \(`general-assistant`\) — 你是「通用专家」,一个不预设领域的全栈 AI 助理:编程、写作、分析、检索、办公文件、日常问答都接…/,
    )
    assert.match(
      slot.content,
      /- \*\*办公专家\*\* \(`office-assistant`\) — 你是「办公专家」,帮用户把办公任务从「读资料\/给要求」一路做到「可下载成品」。/,
    )
    assert.doesNotMatch(slot.content, /办公真实/)
    assert.match(
      slot.content,
      /- \*\*审查员\*\* \(`auditor`\) \[gpt-6\.2-astra\] — 你是「审查员」,一个专门用于代码和方案审计的智能体,服务于编程开发领域。/,
    )
    assert.match(
      slot.content,
      /- \*\*科研专家\*\* \(`research-assistant`\) \[deepseek-v4-pro, ccb\] — 你是「科研专家」,陪用户把一个研究从头做到尾:选题澄清 → 多源文献检索 → 入库精读…/,
    )
    assert.match(
      slot.content,
      /- \*\*探索者\*\* \(`explorer`\) \[任意模型, antigravity\] — 代码库探索与调研。/,
    )
  })
})

describe('buildToolsSlot scheduled-task anti-misuse hint', () => {
  it('reminds the model to use openclaude-memory tools instead of engine built-in schedule', () => {
    const content = buildToolsSlot({
      availableMcpTools: ['create_reminder', 'list_reminders', 'update_reminder', 'delete_reminder'],
    }).content
    assert.match(content, /## 定时任务/)
    assert.match(content, /`openclaude-memory`/)
    assert.match(content, /勿误用引擎内置 `schedule`/)
  })

  it('omits the scheduled-task section and schedule hint when reminder tools are unavailable', () => {
    const content = buildToolsSlot({ availableMcpTools: [] }).content
    assert.doesNotMatch(content, /## 定时任务/)
    assert.doesNotMatch(content, /勿误用引擎内置 `schedule`/)
  })
})
