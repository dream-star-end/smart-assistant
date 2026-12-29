import { describe, expect, it } from 'vitest'
import { userFacingError } from '../userErrorView'
import { diagnosticErrorText, displayErrorText } from './errorText'

describe('纯文本错误展示与结构化错误的边界', () => {
  const fallback = '操作未完成，请稍后再试。'

  it.each([
    ['  文件超过 25 MB（追踪号 req-demo） ', '文件超过 25 MB'],
    ['参数 max_tokens 不能大于 8192', '参数 max_tokens 不能大于 8192'],
    ['当前 tech stack 暂不支持自动导入', '当前 tech stack 暂不支持自动导入'],
    ['单次最多返回 500 条记录', '单次最多返回 500 条记录'],
    ['Webhook 校验返回 error', 'Webhook 校验返回 error'],
    ['Repository not found', 'Repository not found'],
    ['Invalid AppSecret', 'Invalid AppSecret'],
    ['请检查 /workspace/config.json 或参考 https://docs.clarvy.ai/help', '请检查 /workspace/config.json 或参考 https://docs.clarvy.ai/help'],
    [null, fallback],
    [undefined, fallback],
    ['保存失败：HTTP 503', fallback],
    ['上游异常：ECONNREFUSED', fallback],
    ['任务出错：SESSION_COMPACT_IN_PROGRESS', fallback],
    ['访问失败：https://127.0.0.1:8080/internal', fallback],
    ['访问失败：https://user:pass@example.com/api', fallback],
    ['认证失败 Bearer secret123', fallback],
  ] as const)('普通错误 %s 在两条展示路径一致', (value, expected) => {
    expect(displayErrorText(value, fallback)).toBe(expected)
    expect(userFacingError(value, fallback)).toBe(expected)
    expect(displayErrorText(value)).toBe(expected === fallback ? '' : expected)
  })

  it('诊断层保留真实接口错误，同时剥离凭证、宿主机路径、节点名、HTML 与堆栈', () => {
    expect(diagnosticErrorText('[invalid_request_error] max_tokens must be <= 4096', fallback)).toBe(
      '[invalid_request_error] max_tokens must be <= 4096',
    )
    expect(
      diagnosticErrorText(
        'CUDA out of memory while allocating 2.1 GiB (worker gpu-h3-02)\n  at run (/srv/worker/main.ts:10:2)',
        fallback,
      ),
    ).toBe('CUDA out of memory while allocating 2.1 GiB')
    expect(diagnosticErrorText('Auth failed Bearer secret123 token=abc sk-abcdefghij', fallback)).toBe(
      'Auth failed Bearer [已脱敏] token=[已脱敏] [已脱敏]',
    )
    expect(diagnosticErrorText('<html><body>502 Bad Gateway</body></html>', fallback)).toBe(fallback)
    expect(diagnosticErrorText('Read failed at /home/agent/secret.txt', fallback)).toBe(
      'Read failed at [内部路径]',
    )
  })

  it('纯文本层不读取错误对象，结构化路径保留业务提示和目录回退', () => {
    const userError = { code: 'expired', message: '链接已过期', actions: [] }
    const structured = { message: '请求失败：HTTP 500', body: { userError } }
    const readable = { message: '文件不能为空', body: { userError } }
    expect(displayErrorText(readable, fallback)).toBe(fallback)
    expect(displayErrorText(structured, fallback)).toBe(fallback)
    expect(userFacingError(readable, fallback)).toBe(readable.message)
    expect(userFacingError(structured, fallback)).toBe(userError.message)
    expect(structured.message).toBe('请求失败：HTTP 500')
  })
})
