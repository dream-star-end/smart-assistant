import { describe, expect, test } from 'vitest'
import { budgetPercent, formatAgo, formatCredits, formatDuration, formatModelPricing, formatTimecode, workflowFailureText } from './format'

describe('studio format (OCV5-593)', () => {
  test('studio identifies the failed preflight field without exposing the raw diagnostic', () => {
    const message = workflowFailureText('FLOW_POOL_CHECK_ASPECT: private')
    expect(message).toMatch(/画幅.*未提交生成.*未扣费/)
    expect(message).not.toContain('private')
  })

  test('credits, durations and time codes', () => {
    expect(formatCredits('32205')).toBe('32,205')
    expect(formatDuration(37)).toBe('0:37')
    expect(formatDuration(75)).toBe('1:15')
    expect(formatTimecode(2.4)).toBe('00:02.4')
    expect(formatTimecode(66)).toBe('01:06.0')
  })

  test('model pricing preserves the billing unit, quoted cap and unpriced legacy models', () => {
    expect(formatModelPricing({ mode: 'fixed', credits: 10 })).toBe('10 积分/张')
    expect(formatModelPricing({ mode: 'fixed', credits: 0 }, 'video')).toBe('0 积分/条')
    expect(formatModelPricing({ mode: 'per_second', creditsPerSec: 30 })).toBe('30 积分/秒')
    expect(formatModelPricing({ mode: 'quote', maxCredits: 100 })).toBe('约 ≤100 积分/条')
    expect(formatModelPricing()).toBe('未提供单价')
  })

  test('relative time', () => {
    const now = Date.parse('2026-10-23T10:00:00Z')
    expect(formatAgo('2026-10-23T09:59:30Z', now)).toBe('刚刚')
    expect(formatAgo('2026-10-23T09:00:00Z', now)).toBe('1 小时前')
    expect(formatAgo('2026-10-22T09:00:00Z', now)).toBe('昨天')
    expect(formatAgo('2026-10-20T09:00:00Z', now)).toBe('3 天前')
    expect(formatAgo('garbage', now)).toBe('')
  })

  test('budget share counts reservations and clamps', () => {
    expect(budgetPercent('500', '500', '2000')).toBe(50)
    expect(budgetPercent('3000', '0', '2000')).toBe(100)
    expect(budgetPercent('1', '0', '0')).toBe(0)
  })

  test('OCV5-1681: quote errors are distinct from balance, input and login failures', () => {
    for (const [code, reason] of [
      ['FLOW_POOL_QUOTE_UNREADABLE', '未能读取'],
      ['FLOW_POOL_QUOTE_OVER_CAP', '超过'],
      ['FLOW_POOL_QUOTE_CHANGED', '发生变化'],
    ] as const) {
      const text = workflowFailureText(code + ': provider debug')
      expect(text).toBe(workflowFailureText(code))
      expect(text).toContain(reason)
      expect(text).toContain('未提交生成')
      expect(text).not.toMatch(/provider debug|余额不足|上传|登录|首尾帧/)
    }
  })

  test('OCV5-1590: pre-submit failures are not evidence of a bad model or a failed login', () => {
    const preflight = workflowFailureText('FLOW_POOL_PREFLIGHT: provider debug')
    expect(preflight).toContain('未提交生成')
    expect(preflight).toContain('上传和首尾帧绑定')
    expect(preflight).not.toMatch(/provider debug|切换模型/)
    expect(workflowFailureText('FLOW_POOL_BUSY: provider debug')).toContain('管理员核查')
    expect(workflowFailureText('FLOW_POOL_RESUME_TIMEOUT: browser resume hung 45s')).toBe(
      'Flow 浏览器启动或恢复超时，未提交生成，请稍后重试。',
    )
    expect(workflowFailureText('FLOW_POOL_RESUME_TIMEOUT')).toBe(
      'Flow 浏览器启动或恢复超时，未提交生成，请稍后重试。',
    )
    expect(workflowFailureText('FLOW_POOL_UNAVAILABLE: provider debug')).toContain('暂无可用通道')
    expect(workflowFailureText('FLOW_POOL_LOGIN: provider debug')).toContain('无需登录 Google')
    expect(workflowFailureText('FLOW_POOL_UNCERTAIN: provider debug')).toContain('不要重复提交')
    expect(workflowFailureText('IMAGE_REQUEST_IN_PROGRESS: another Image 2 request is already running')).toContain('避免重复提交')
    expect(workflowFailureText('IMAGE_CONCURRENCY_LIMIT')).toContain('并发上限')
    expect(workflowFailureText('WORKFLOW_NODE_FAILED: ECONNRESET /opt/worker')).toBe(workflowFailureText())
    expect(workflowFailureText('WORKFLOW_NODE_FAILED: 请先上传参考图。')).toBe('请先上传参考图。')
    expect(workflowFailureText('FLOW_CLI_EXIT_3: Google Flow 需要验证账号。')).toBe('Google Flow 需要验证账号。')
  })
})
