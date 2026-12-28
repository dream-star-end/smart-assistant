import type { AssistantInflightItem } from '@openclaude/protocol/browser'
import { describe, expect, it } from 'vitest'
import { cleanDetailText, preview, taskProgress, taskResultText, taskTitle } from './assistantTaskPresentation'

const job: AssistantInflightItem = {
  id: 'abc', kind: 'worker', agentId: 'main', startedAt: 1, updatedAt: 2, state: 'running',
  title: 'Work ONLY in /var/lib/docker/volumes/data/_data/workspace/wt-123',
  phase: '处理中', liveHint: '正在检查空间占用',
}

describe('助理任务标题只使用真实字段', () => {
  it('跳过工作区限制与多行脚本，保留真实的中英文目标', () => {
    expect(preview(`${job.title}. Task: Compare monthly expenses`)).toBe('Compare monthly expenses')
    expect(preview('工作路径：/home/agent/project；目标：生成今日简报')).toBe('生成今日简报')
    expect(preview('检查 /home/agent/workspace/app 的体积')).toBe('检查体积')
    expect(preview('~~~sh\nSECRET=123\n~~~\n目标: 核对账目')).toBe('核对账目')
    expect(preview('env SECRET=123 ls -la\ncd /opt/project\npython3 scripts/check.py\n撰写周报')).toBe('撰写周报')
    expect(preview('git status --short')).toBe('')
    expect(preview('Build a weekly report')).toBe('Build a weekly report')
  })

  it('无可用标题时按状态选取真实进展、确认原因、文件名或中性回退', () => {
    expect(taskTitle(job)).toBe('正在检查空间占用')
    expect(taskProgress(job)).toBe('正在检查空间占用')
    expect(taskTitle({ ...job, state: 'needs_user', needsUserReason: '确认收件人' })).toBe('确认收件人')
    expect(taskTitle({ ...job, state: 'completed', artifacts: [
      { name: '周报.md', kind: 'markdown', path: '/work/周报.md' },
    ] })).toBe('周报.md')
    expect(taskTitle({ ...job, liveHint: 'set -eu' })).toBe('后台任务')
    expect(taskTitle({ ...job, state: 'failed', phase: '执行失败', liveHint: '' })).toBe('后台任务')
  })

  it('不把失败诊断提成任务标题或历史回报，保留成功报告和确认理由', () => {
    const raw = '操作失败：ECONNRESET /home/agent/log'
    const failed = { ...job, state: 'failed' as const, resultSummary: raw, liveHint: raw, phase: '执行失败' }
    expect(taskTitle(failed)).toBe('后台任务')
    expect(taskResultText(failed, raw)).toBe('')
    expect(taskResultText({ ...job, state: 'completed' }, raw)).toBe(raw)
    expect(taskResultText({ ...job, state: 'needs_user' }, raw)).toBe(raw)
  })

  it('展开保留核对目标和风险信息，不显示环境命令', () => {
    expect(cleanDetailText('请核对 /project/x/data 与 https://example.org/a/b\nenv KEY=secret echo'))
      .toBe('请核对 /project/x/data 与 https://example.org/a/b')
  })
})
