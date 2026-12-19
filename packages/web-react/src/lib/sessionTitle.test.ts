import { describe, expect, test } from 'vitest'
import { EMPTY_SESSION_TITLE, sessionTitleFromText } from './sessionTitle'

describe('sessionTitleFromText', () => {
  test('与服务端首条消息标题规则一致', () => {
    // ST-01：空标题回退与侧栏 / 列表 / 建行统一为「新对话」，不再独自叫「新会话」。
    expect(EMPTY_SESSION_TITLE).toBe('新对话')
    expect(sessionTitleFromText('')).toBe('新对话')
    expect(sessionTitleFromText('  保留首尾空格  ')).toBe('  保留首尾空格  ')

    const fifty = '甲'.repeat(50)
    expect(sessionTitleFromText(fifty)).toBe(fifty)
    expect(sessionTitleFromText(`${fifty}乙`)).toBe(`${fifty}…`)
  })
})

test("应用开发标题使用真实需求，不占用标题长度或吞掉手写的同名词", () => {
  const text = "我的家庭记账本"
  expect(sessionTitleFromText("[应用开发模式]\n\n" + text)).toBe(text)
  expect(sessionTitleFromText("[应用开发模式]\r\n\r\n" + "测".repeat(51))).toBe("测".repeat(50) + "…")
  expect(sessionTitleFromText("[应用开发模式] 这是一个例子")).toBe("[应用开发模式] 这是一个例子")
})
