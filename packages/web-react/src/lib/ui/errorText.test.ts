import { describe, expect, it } from 'vitest'
import { userFacingError } from '../userErrorView'
import { displayErrorText } from './errorText'

describe('纯文本错误展示与结构化错误的边界', () => {
  const fallback = '操作未完成，请稍后再试。'

  it.each([
    ['  文件超过 25 MB（追踪号 req-demo） ', '文件超过 25 MB'],
    [null, fallback],
    [undefined, fallback],
    ['保存失败：HTTP 503', fallback],
    ['上游异常：ECONNREFUSED', fallback],
  ] as const)('普通错误 %s 在两条展示路径一致', (value, expected) => {
    expect(displayErrorText(value, fallback)).toBe(expected)
    expect(userFacingError(value, fallback)).toBe(expected)
    expect(displayErrorText(value)).toBe(expected === fallback ? '' : expected)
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
