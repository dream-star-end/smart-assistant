import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatChatErrorReason } from '../chatApps/chatErrorReason.js'

test('maps known error codes to localized reasons', () => {
  assert.equal(formatChatErrorReason('RATE_LIMITED', 'ignored'), '当前请求过于频繁，请稍后重试。')
  assert.equal(formatChatErrorReason('timeout', 'ignored'), '任务执行超时，请稍后重试。')
})

test('allows clean single-line Chinese with public links and up to 240 chars, while hiding raw English', () => {
  assert.equal(formatChatErrorReason(undefined, 'Repository not found'), undefined)
  assert.equal(formatChatErrorReason(undefined, '[error] not for IM'), undefined)
  assert.equal(
    formatChatErrorReason(undefined, '请参考 https://docs.clarvy.ai/guide 检查配置。'),
    '请参考 https://docs.clarvy.ai/guide 检查配置。',
  )
  assert.equal(
    formatChatErrorReason(undefined, '[error] 应用凭证 AppSecret 校验失败，请重新配置。'),
    '应用凭证 AppSecret 校验失败，请重新配置。',
  )
  const msg200 = '请求参数校验未通过：'.padEnd(200, '请')
  assert.equal(formatChatErrorReason(undefined, msg200), msg200)
  assert.equal(formatChatErrorReason(undefined, '长'.repeat(241)), undefined)
})

test('still blocks credentials, private/loopback URLs, internal paths, HTML, SQL and stack traces', () => {
  for (const unsafe of [
    'Failed at /home/agent/secret.txt',
    'Auth failed Bearer secret_token',
    'Invalid token=abc123',
    'Key sk-1234567890abcdef rejected',
    'Reach https://127.0.0.1:8080/health failed',
    'Reach http://10.0.0.5/internal failed',
    'Reach https://user:pass@example.com/api failed',
    'Error: boom',
    'line1\nline2',
    '<html>502</html>',
    'SELECT * FROM users failed',
  ]) {
    assert.equal(formatChatErrorReason(undefined, unsafe), undefined, unsafe)
  }
})
