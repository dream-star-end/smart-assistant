import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  clearAssistantWorkerMilestone,
  getAssistantWorkerMilestone,
  recordAssistantWorkerMilestone,
  setAssistantMilestoneListener,
  translateToolEventToMilestone,
} from '../liveMilestone.js'
import { recordAssistantMilestoneFromStreamEvent } from '../../delegate/turnExecutor.js'

describe('assistant liveMilestone (OCV5-1252 P0-2)', () => {
  it('maps web, read, write, shell verification/exec, browser, and plan tool events to clean Chinese milestones', () => {
    assert.deepEqual(translateToolEventToMilestone('WebSearch', 'query=secret'), {
      phase: '检索资料中',
      liveHint: '正在检索并核对外部资料',
    })
    assert.deepEqual(translateToolEventToMilestone('WebFetch', 'https://internal.local/token=abc'), {
      phase: '检索资料中',
      liveHint: '正在检索并核对外部资料',
    })
    assert.deepEqual(translateToolEventToMilestone('Bash', 'oc-web extract https://example.com'), {
      phase: '检索资料中',
      liveHint: '正在检索并核对外部资料',
    })
    assert.deepEqual(translateToolEventToMilestone('Bash', 'oc-lit search transformers'), {
      phase: '检索资料中',
      liveHint: '正在检索并核对外部资料',
    })

    for (const tool of ['Read', 'Grep', 'Glob', 'oc_grep', 'oc_glob', 'mcp__openclaude-memory__memory_core_search']) {
      assert.deepEqual(translateToolEventToMilestone(tool, '/home/agent/.openclaude/secrets.json'), {
        phase: '分析内容中',
        liveHint: '正在阅读和分析现有资料',
      })
    }

    for (const tool of ['Write', 'Edit', 'NotebookEdit']) {
      assert.deepEqual(translateToolEventToMilestone(tool, '/tmp/out.ts'), {
        phase: '整理产出中',
        liveHint: '正在撰写并整理产出文件',
      })
    }

    assert.deepEqual(translateToolEventToMilestone('Bash', 'SECRET_KEY=123 npm run test:gateway'), {
      phase: '自检核验中',
      liveHint: '正在运行测试与自检核验',
    })
    assert.deepEqual(translateToolEventToMilestone('mcp__openclaude-memory__oc_bash', 'npx tsc --noEmit'), {
      phase: '自检核验中',
      liveHint: '正在运行测试与自检核验',
    })
    assert.deepEqual(translateToolEventToMilestone('Bash', 'API_TOKEN=secret_val python3 script.py /etc/hosts'), {
      phase: '执行处理中',
      liveHint: '正在执行后台处理步骤',
    })

    assert.deepEqual(translateToolEventToMilestone('oc-browser', 'open https://example.com'), {
      phase: '页面核验中',
      liveHint: '正在浏览器中实时操作与核验',
    })
    assert.deepEqual(translateToolEventToMilestone('Bash', 'oc-browser snapshot'), {
      phase: '页面核验中',
      liveHint: '正在浏览器中实时操作与核验',
    })

    assert.deepEqual(translateToolEventToMilestone('plan'), {
      phase: '规划步骤中',
      liveHint: '正在梳理任务计划与执行步骤',
    })
    assert.equal(translateToolEventToMilestone('unknown_internal_noop'), null)
  })

  it('never leaks raw shell commands, env vars, or filesystem paths into milestone text', () => {
    const sensitive = 'OPENCLAUDE_V3_CONTAINER_TOKEN=oc-v3.secret /home/agent/.openclaude/credentials/key.json'
    for (const tool of ['Bash', 'Read', 'Write', 'WebFetch', 'oc-browser']) {
      const ms = translateToolEventToMilestone(tool, sensitive)
      assert.ok(ms)
      assert.doesNotMatch(ms.phase, /OPENCLAUDE|secret|credentials|\/home/i)
      assert.doesNotMatch(ms.liveHint, /OPENCLAUDE|secret|credentials|\/home/i)
    }
  })

  it('tracks and clears worker milestones in memory and hooks delegate stream events without streamProgress', () => {
    const jobId = 'dlgjob-live-ms-1'
    const touched: Array<Record<string, unknown>> = []
    const host = {
      _touchDelegateInflightSurface(input: Record<string, unknown>) {
        touched.push(input)
      },
    }
    const input = {
      backgroundJobId: jobId,
      parentSessionKey: 'agent:main:webchat:dm:web-assistant-1',
      targetAgentId: 'coding-assistant',
    }
    try {
      recordAssistantMilestoneFromStreamEvent(host as never, input, {
        kind: 'block',
        block: {
          kind: 'tool_use',
          toolName: 'Bash',
          inputJson: { command: 'npm run build && npm test' },
        },
      })
      const ms1 = getAssistantWorkerMilestone(jobId)
      assert.ok(ms1)
      assert.equal(ms1.phase, '自检核验中')
      assert.equal(ms1.liveHint, '正在运行测试与自检核验')
      assert.equal(touched.length, 1)
      assert.equal(touched[0].updateOnly, true)
      assert.equal(touched[0].liveHint, '正在运行测试与自检核验')

      recordAssistantMilestoneFromStreamEvent(host as never, input, {
        kind: 'block',
        block: { kind: 'plan', text: '1. check 2. fix' },
      })
      assert.equal(getAssistantWorkerMilestone(jobId)?.phase, '规划步骤中')

      recordAssistantWorkerMilestone(jobId, { phase: '整理产出中', liveHint: '正在撰写并整理产出文件' }, 9999)
      assert.equal(getAssistantWorkerMilestone(jobId)?.updatedAt, 9999)

      clearAssistantWorkerMilestone(jobId)
      assert.equal(getAssistantWorkerMilestone(jobId), undefined)
    } finally {
      clearAssistantWorkerMilestone(jobId)
    }
  })

  it('notifies registered milestone listener on writes, swallows listener errors, and unsubscribes cleanly (P0-1b)', () => {
    const events: Array<{ jobId: string; phase: string; updatedAt: number }> = []
    const unsub = setAssistantMilestoneListener((jobId, ms) => {
      events.push({ jobId, phase: ms.phase, updatedAt: ms.updatedAt })
      if (jobId === 'dlgjob-throw') throw new Error('listener boom')
    })
    try {
      recordAssistantWorkerMilestone('dlgjob-notify-1', { phase: '分析内容中', liveHint: '正在阅读和分析现有资料' }, 1001)
      recordAssistantWorkerMilestone('dlgjob-throw', { phase: '整理产出中', liveHint: '正在撰写并整理产出文件' }, 1002)
      assert.equal(events.length, 2)
      assert.deepEqual(events[0], { jobId: 'dlgjob-notify-1', phase: '分析内容中', updatedAt: 1001 })
      assert.equal(getAssistantWorkerMilestone('dlgjob-throw')?.phase, '整理产出中')

      unsub()
      recordAssistantWorkerMilestone('dlgjob-notify-2', { phase: '规划步骤中', liveHint: '正在梳理任务计划与执行步骤' }, 1003)
      assert.equal(events.length, 2)
    } finally {
      setAssistantMilestoneListener(null)
      clearAssistantWorkerMilestone('dlgjob-notify-1')
      clearAssistantWorkerMilestone('dlgjob-throw')
      clearAssistantWorkerMilestone('dlgjob-notify-2')
    }
  })
})
