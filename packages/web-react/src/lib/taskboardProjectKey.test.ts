import { describe, expect, test } from 'vitest'
import { PROJECT_KEY_RE } from './taskboardModel'
import { projectKeyProblem, suggestProjectKey } from './taskboardProjectKey'

describe('taskboardProjectKey', () => {
  test('英文项目名取大写字母前缀，中文项目名生成稳定的 P+短哈希', () => {
    expect(suggestProjectKey('OpenClaude V5')).toBe('OCV5')
    expect(suggestProjectKey('alpha')).toBe('ALPH')
    expect(suggestProjectKey('  ')).toBe('')

    const zh1 = suggestProjectKey('季度复盘')
    const zh2 = suggestProjectKey('季度复盘')
    const zhOther = suggestProjectKey('官网改版')
    expect(zh1).toBe(zh2)
    expect(zh1).toMatch(/^P[A-Z0-9]{3}$/)
    expect(PROJECT_KEY_RE.test(zh1)).toBe(true)
    expect(zh1).not.toBe(zhOther)
  })

  test('与已有标识冲突时自动顺延序号且不超长', () => {
    const taken = new Set(['OCV5', 'OCV52'])
    expect(suggestProjectKey('OpenClaude V5', taken)).toBe('OCV53')

    const longTaken = new Set(['ABCDEFGHIJKL'])
    const next = suggestProjectKey('A B C D E F G H I J K L', longTaken)
    expect(next.length).toBeLessThanOrEqual(12)
    expect(PROJECT_KEY_RE.test(next)).toBe(true)
    expect(longTaken.has(next)).toBe(false)
  })

  test('projectKeyProblem 返回友好中文提示', () => {
    expect(projectKeyProblem('OCV5')).toBeNull()
    expect(projectKeyProblem('中文')).toMatch(/英文字母和数字/)
    expect(projectKeyProblem('1ABC')).toMatch(/英文字母开头/)
    expect(projectKeyProblem('A')).toMatch(/至少需要 2/)
    expect(projectKeyProblem('A'.repeat(13))).toMatch(/最多 12/)
    expect(projectKeyProblem('OCV5', new Set(['OCV5']))).toMatch(/已被其他项目使用/)
  })
})
