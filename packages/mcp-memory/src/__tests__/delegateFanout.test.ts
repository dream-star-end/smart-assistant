/**
 * delegate_tasks: 入参校验、结果聚合、单项失败隔离和本地 HTTP 端到端回执预算。
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/delegateFanout.test.ts
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'
import { handleDelegateTasks } from '../memoryServerDelegate.js'
import { createMcpMemorySession } from '../memoryServerSession.js'
import { createMcpSessionContext } from '../sessionContext.js'
import { TOOLS } from '../toolDefs.js'
import { runDelegateWaitLoop } from '../delegateWaitCli.js'

import {
  type FanoutItemResult,
  MAX_FANOUT_TASKS,
  aggregateDelegateFanoutResults,
  normalizeFanoutTasks,
} from '../delegateFanout.js'
import {
  formatDelegateHttpResult,
  formatDelegateSuccess,
  runCursorDelegateFastPath,
} from '../delegateCursorFastPath.js'

describe('normalizeFanoutTasks — 入参校验', () => {
  it('非数组 / 空数组 → 拒绝', () => {
    assert.equal(normalizeFanoutTasks(undefined).ok, false)
    assert.equal(normalizeFanoutTasks(null).ok, false)
    assert.equal(normalizeFanoutTasks('x').ok, false)
    assert.equal(normalizeFanoutTasks([]).ok, false)
  })

  it('MCP schema and parser allow a five-task batch', () => {
    const tool = TOOLS.find(t => t.name === 'delegate_tasks')
    assert.ok(tool, 'delegate_tasks must be registered')
    const { properties } = tool.inputSchema
    assert.ok('tasks' in properties && properties.tasks, 'delegate_tasks must expose a tasks schema')
    const { tasks } = properties
    assert.equal(MAX_FANOUT_TASKS, 5)
    assert.equal(tasks.type, 'array')
    assert.equal(tasks.minItems, 1)
    assert.equal(tasks.maxItems, MAX_FANOUT_TASKS)
    assert.match(tool.description, /1-5 个/)
    assert.match(tasks.description, /1-5 个/)
    assert.ok(normalizeFanoutTasks(Array.from({ length: 5 }, () => ({ goal: 'ok' }))).ok)
  })

  it(`超过 ${MAX_FANOUT_TASKS} 项 → 拒绝并说明`, () => {
    const many = Array.from({ length: MAX_FANOUT_TASKS + 1 }, (_, i) => ({ goal: `g${i}` }))
    const r = normalizeFanoutTasks(many)
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, new RegExp(String(MAX_FANOUT_TASKS)))
  })

  it('合法 model 透传;把型号当 agentId 拒绝', () => {
    const ok = normalizeFanoutTasks([
      { goal: '测 grok', model: 'cursor-grok-4.6-high-fast' },
    ])
    assert.equal(ok.ok, true)
    if (ok.ok) assert.equal(ok.tasks[0].model, 'cursor-grok-4.6-high-fast')
    const bad = normalizeFanoutTasks([
      { goal: '测 grok', agentId: 'cursor-grok-4.6-high-fast' },
    ])
    assert.equal(bad.ok, false)
    if (!bad.ok) assert.match(bad.error, /第 1 个.*model=/)
  })

  it('某项缺 goal → 拒绝并指出第几项', () => {
    const r = normalizeFanoutTasks([{ goal: 'ok' }, { context: '无 goal' }])
    assert.equal(r.ok, false)
    if (!r.ok) {
      assert.match(r.error, /第 2 个/)
      assert.match(r.error, /字段名不是 task\/message\/prompt/)
    }
  })

  it('某项把任务写进 task 字段 → 点名改成 goal', () => {
    const r = normalizeFanoutTasks([{ task: '写测试' }])
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, /你填的 "task" 请改名为 "goal"/)
  })

  it('合法项规范化:effort 白名单外丢弃、toolsets 非字符串过滤、字段透传', () => {
    const r = normalizeFanoutTasks([
      {
        agentId: 'coding-assistant',
        goal: ' 实现 A ',
        context: 'ctx',
        effort: 'high',
        toolsets: ['browser', 42],
        resumeSessionKey: '  agent:coding-assistant:delegate:main:1:abcd  ',
      },
      { goal: 'B', effort: 'turbo' }, // 非法 effort → 丢弃
    ])
    assert.equal(r.ok, true)
    if (!r.ok) return
    assert.equal(r.tasks.length, 2)
    assert.deepEqual(r.tasks[0], {
      agentId: 'coding-assistant',
      model: undefined,
      goal: '实现 A', // trim
      context: 'ctx',
      effort: 'high',
      toolsets: ['browser'], // 42 被过滤
      resumeSessionKey: 'agent:coding-assistant:delegate:main:1:abcd',
    })
    assert.equal(r.tasks[1].agentId, undefined)
    assert.equal(r.tasks[1].effort, undefined, '非白名单 effort 丢弃 → 用成员默认档位')
    assert.equal(r.tasks[1].toolsets, undefined)
  })

  it('effort=xhigh 合法透传(与网关 httpHandlers 保持一致),非白名单仍丢弃', () => {
    const r = normalizeFanoutTasks([
      { goal: '深度分析', effort: 'xhigh' },
      { goal: '普通任务', effort: 'invalid-tier' },
    ])
    assert.equal(r.ok, true)
    if (!r.ok) return
    assert.equal(r.tasks[0].effort, 'xhigh')
    assert.equal(r.tasks[1].effort, undefined)
  })
})

describe('aggregateDelegateFanoutResults — 结果聚合 + 单项失败隔离', () => {
  const mk = (over: Partial<FanoutItemResult>): FanoutItemResult => ({
    label: 'coding-assistant',
    goal: 'do something',
    isError: false,
    text: 'output text',
    ...over,
  })

  it('全部成功:头部计数 3 成功 / 0 失败,每项 ✅', () => {
    const out = aggregateDelegateFanoutResults([mk({}), mk({}), mk({})])
    assert.match(out, /3 成功 \/ 0 失败/)
    assert.equal((out.match(/✅/g) || []).length, 3)
    assert.doesNotMatch(out, /❌/)
  })

  it('单项失败被隔离标注 ❌,成功项照常呈现,计数正确', () => {
    const out = aggregateDelegateFanoutResults([
      mk({ label: 'research-assistant', text: '文献综述已完成' }),
      mk({ label: 'office-assistant', isError: true, text: 'error: 委派失败: ETIMEDOUT' }),
      mk({ label: 'coding-assistant', text: '代码已落 /home/agent/.openclaude/generated/x.py' }),
    ])
    assert.match(out, /3 个子任务已全部返回:2 成功 \/ 1 失败/)
    assert.match(out, /❌ office-assistant/)
    assert.match(out, /✅ research-assistant/)
    assert.match(out, /✅ coding-assistant/)
    // 各项正文都在(失败项不吞掉,成功项不被失败项影响)
    assert.match(out, /文献综述已完成/)
    assert.match(out, /ETIMEDOUT/)
    assert.match(out, /generated\/x\.py/)
  })

  it('按输入顺序编号', () => {
    const out = aggregateDelegateFanoutResults([mk({ goal: 'first' }), mk({ goal: 'second' })])
    assert.ok(out.indexOf('### 1.') < out.indexOf('### 2.'))
    assert.ok(out.indexOf('### 2.') < out.length)
  })

  it('超长 goal 在小标题里截断,不影响正文', () => {
    const longGoal = 'x'.repeat(200)
    const out = aggregateDelegateFanoutResults([mk({ goal: longGoal, text: 'BODY' })])
    assert.match(out, /…/)
    assert.match(out, /BODY/)
  })

  it('前端解析契约:首行「并行委派 …成功/…失败」+ 每节 `### i. ✅/❌ label — goal`(DelegateFanoutCard 依赖)', () => {
    // web-react 的 DelegateFanoutCard 逐行解析该聚合文本:首行取汇总计数,`### i.` 起每个
    // 子任务小节取状态徽标/标签/目标。这里把两处结构钉死,防止措辞漂移击穿前端解析。
    const out = aggregateDelegateFanoutResults([
      mk({ label: 'coding-assistant', goal: '写脚本', text: 'ok' }),
      mk({ label: 'office-assistant', isError: true, text: 'error: 委派失败' }),
    ])
    const lines = out.split('\n')
    assert.match(lines[0], /^并行委派 2 个子任务已全部返回:1 成功 \/ 1 失败。$/)
    assert.match(out, /### 1\. ✅ coding-assistant — 写脚本/)
    assert.match(out, /### 2\. ❌ office-assistant — do something/)
  })
})

describe('normalizeFanoutTasks — allowSelf 透传(2026-09-06 MCP 自委派缺口)', () => {
  it('allowSelf true/"true"/"1" → true;缺省/false/其它 → 不带字段', () => {
    const r = normalizeFanoutTasks([
      { goal: 'a', allowSelf: true },
      { goal: 'b', allowSelf: 'true' },
      { goal: 'c', allowSelf: '1' },
      { goal: 'd' },
      { goal: 'e', allowSelf: false },
    ])
    assert.equal(r.ok, true)
    if (!r.ok) return
    assert.equal(r.tasks[0].allowSelf, true)
    assert.equal(r.tasks[1].allowSelf, true)
    assert.equal(r.tasks[2].allowSelf, true)
    assert.equal('allowSelf' in r.tasks[3], false)
    assert.equal('allowSelf' in r.tasks[4], false)
  })
})

describe('normalizeFanoutTasks — memberName & workspace 校验与透传', () => {
  it('合法 memberName(trim+小写) 与 workspace 透传;缺省不带字段', () => {
    const r = normalizeFanoutTasks([
      { goal: 'a', memberName: ' Worker-A ', workspace: 'share' },
      { goal: 'b', memberName: 'worker_b', workspace: 'branch' },
      { goal: 'c', workspace: 'inherit' },
      { goal: 'd' },
    ])
    assert.equal(r.ok, true)
    if (!r.ok) return
    assert.equal(r.tasks[0].memberName, 'worker-a')
    assert.equal(r.tasks[0].workspace, 'share')
    assert.equal(r.tasks[1].memberName, 'worker_b')
    assert.equal(r.tasks[1].workspace, 'branch')
    assert.equal('memberName' in r.tasks[2], false)
    assert.equal(r.tasks[2].workspace, 'inherit')
    assert.equal('memberName' in r.tasks[3], false)
    assert.equal('workspace' in r.tasks[3], false)
  })

  it('非法 memberName / workspace 拒绝并指出第几项', () => {
    const badMember = normalizeFanoutTasks([{ goal: 'ok' }, { goal: 'bad', memberName: 'coordinator' }])
    assert.equal(badMember.ok, false)
    if (!badMember.ok) assert.match(badMember.error, /第 2 个.*保留名/)

    const badWs = normalizeFanoutTasks([{ goal: 'bad', workspace: 'invalid-ws' }])
    assert.equal(badWs.ok, false)
    if (!badWs.ok) assert.match(badWs.error, /第 1 个.*workspace 无效/)
  })
})

describe('delegateCursorFastPath — memberName / workspacePath / workspaceBranch 摘要展示', () => {
  it('返回含 memberName / workspacePath / workspaceBranch 时附带 [member: ...] 与 [worktree: ... (branch: ...)]', async () => {
    const r = await runCursorDelegateFastPath({
      fastWaitMs: 40,
      label: 'worker-a',
      transport: {
        start: async () => ({
          statusCode: 200,
          body: JSON.stringify({
            status: 'running',
            jobId: 'job-1',
            memberName: 'worker-a',
            workspacePath: '/tmp/wt-share',
            workspaceBranch: 'oc-swarm/worker-a',
          }),
        }),
        wait: async () => ({
          statusCode: 200,
          body: JSON.stringify({
            status: 'done',
            jobId: 'job-1',
            httpStatus: 200,
            ok: true,
            output: '完成',
            sessionKey: 'sk-1',
          }),
        }),
      },
    })
    assert.equal(r.kind, 'ok')
    assert.match(r.text, /^✅ 委派完成 \(agent: worker-a\) \[member: worker-a\] \[worktree: \/tmp\/wt-share \(branch: oc-swarm\/worker-a\)\]/)
    assert.match(r.text, /sessionKey=sk-1/)

    // 仅含 workspacePath 无 branch 时不打印空括号
    const pathOnly = formatDelegateHttpResult(
      200,
      { ok: true, output: 'ok', workspacePath: '/tmp/wt-only' },
      'main',
    )
    assert.equal(pathOnly.kind, 'ok')
    assert.match(pathOnly.text, /\[worktree: \/tmp\/wt-only\]/)
    assert.doesNotMatch(pathOnly.text, /branch:/)

    // fanout 聚合时使用 memberName 作为 label
    const agg = aggregateDelegateFanoutResults([
      { label: 'worker-a', goal: '任务1', isError: false, text: r.text },
      { label: 'main', goal: '任务2', isError: false, text: 'ok' },
    ])
    assert.match(agg, /### 1\. ✅ worker-a — 任务1/)
    assert.match(agg, /\[worktree: \/tmp\/wt-share \(branch: oc-swarm\/worker-a\)\]/)
    assert.match(agg, /### 2\. ✅ main — 任务2/)
  })

  it('不含 memberName/workspace 字段时保持原有格式不变', () => {
    assert.equal(
      formatDelegateSuccess('main', 'ok', 'sk'),
      '✅ 委派完成 (agent: main)\n\nok\n\nsessionKey=sk\n下次同一成员续跑请传 resumeSessionKey。',
    )
    const plain = formatDelegateHttpResult(200, { ok: true, output: 'ok', sessionKey: 'sk' }, 'main')
    assert.deepEqual(plain, {
      kind: 'ok',
      text: '✅ 委派完成 (agent: main)\n\nok\n\nsessionKey=sk\n下次同一成员续跑请传 resumeSessionKey。',
    })
  })
})

it('MCP fan-out and CLI wait split the same body budget before adding member metadata', async t => {
  const output = '首'.repeat(6_000) + '尾'.repeat(6_000)
  const done = (jobId: string) => JSON.stringify({
    status: 'done', httpStatus: 200, jobId, ok: true, output, sessionKey: `sk-${jobId}`,
  })
  const gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (req.url === '/api/delegate/wait') res.end(done(body.jobId))
    else if (req.url === '/api/agents/worker/delegate' && body.async) {
      res.end(JSON.stringify({ status: 'running', jobId: body.goal }))
    } else res.writeHead(400).end('unexpected request')
  })
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  t.after(() => { gateway.close() })
  const address = gateway.address()
  assert.ok(address && typeof address !== 'string')
  const session = createMcpMemorySession(createMcpSessionContext({
    OPENCLAUDE_AGENT_ID: 'main', OPENCLAUDE_GATEWAY_PORT: String(address.port),
  }))
  t.after(() => session.localCli.shutdown())
  for (const [count, kept] of [[1, 12_000], [2, 12_000], [3, 10_000], [4, 7_500], [5, 6_000]] as const) {
    const jobIds = Array.from({ length: count }, (_, i) => `task-${i}`)
    const tasks = jobIds.map(goal => ({ goal, agentId: 'worker' }))
    const result = await handleDelegateTasks(session, { tasks })
    const cli = await runDelegateWaitLoop({
      jobIds, pollWaitMs: 20, waitOnce: async jobId => ({ statusCode: 200, body: done(jobId) }),
    })
    assert.equal(cli.exitCode, 0)
    for (const text of [result.content[0]!.text, cli.stdout]) {
      assert.equal(text.match(/中间省略/g)?.length ?? 0, count > 2 ? count : 0)
      assert.equal(text.match(/首/g)?.length, count * kept / 2)
      assert.equal(text.match(/尾/g)?.length, count * kept / 2)
      for (const jobId of jobIds) assert.ok(text.includes(`sessionKey=sk-${jobId}`))
    }
  }
})
