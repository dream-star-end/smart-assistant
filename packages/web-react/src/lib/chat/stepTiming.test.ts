import { describe, expect, test } from 'vitest'
import type { ChatMessage } from './model'
import {
  activeRunningTools,
  activeToolWaveStart,
  combineStepTimings,
  computeStepTimings,
  formatStepDuration,
} from './stepTiming'

function row(
  id: string,
  role: ChatMessage['role'],
  ts: number,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return { id, role, text: '', ts, ...extra } as ChatMessage
}

describe('OCV5-367 步骤耗时', () => {
  test('历史轮(turn tape):工具按 ts+durationMs 结束,思考到下一行开始;各步之和 = 整轮', () => {
    // 形态取自真实 tape(g367-tape-ts-sample.log):工具 ts=arrivedAt,durationMs 是执行时长。
    const rows = [
      row('think', 'thinking', 81_522),
      row('say', 'assistant', 82_153),
      row('t1', 'tool', 86_186, { _completed: true, durationMs: 2_205 }),
      row('t2', 'tool', 88_452, { _completed: true, durationMs: 100 }),
      row('t3', 'tool', 119_065, { _completed: true, durationMs: 11_741 }),
    ]
    const timings = computeStepTimings(rows, {
      turnStartedAt: 60_000,
      turnEndedAt: 140_000,
      active: false,
    })
    expect(timings.get('think')).toEqual({ ms: 82_153 - 60_000 })
    expect(timings.get('say')).toEqual({ ms: 86_186 - 82_153 })
    expect(timings.get('t1')).toEqual({ ms: 88_391 - 86_186, executionMs: 2_205 })
    expect(timings.get('t2')).toEqual({ ms: 88_552 - 88_391, executionMs: 100 })
    // 模型写这条命令的 30 秒算在这一步里,不算到上一条工具头上。
    expect(timings.get('t3')).toEqual({ ms: 130_806 - 88_552, executionMs: 11_741 })
    const sum = [...timings.values()].reduce((acc, t) => acc + (t.ms ?? 0), 0)
    expect(sum).toBe(130_806 - 60_000)
  })

  test('实时:工具以结果到达时刻(completedAt)结束;仍在跑的工具从上一步结束起计时', () => {
    const rows = [
      row('t1', 'tool', 1_000, { _completed: true, completedAt: 4_000 }),
      row('t2', 'tool', 9_000, { _completed: false }),
    ]
    const timings = computeStepTimings(rows, { turnStartedAt: 500, active: true })
    expect(timings.get('t1')).toEqual({ ms: 3_500 })
    expect(timings.get('t2')).toEqual({ runningSince: 4_000 })
  })

  test('新 tape 带 completedAt:参数流式生成的时间算在这一步里,与实时一致(Codex r1)', () => {
    // 卡片 2000ms 出现,参数写到 62000ms,63000ms 出结果;durationMs 只含执行的 1000ms。
    const rows = [
      row('prev', 'tool', 500, { _completed: true, completedAt: 1_000 }),
      row('write', 'tool', 2_000, { _completed: true, durationMs: 1_000, completedAt: 63_000 }),
    ]
    expect(computeStepTimings(rows, { active: false }).get('write')).toEqual({ ms: 62_000, executionMs: 1_000 })
    // 旧 tape 没有 completedAt:只剩下界 ts+durationMs,长参数的时间落到下一步。
    const legacy = [rows[0]!, row('write', 'tool', 2_000, { _completed: true, durationMs: 1_000 })]
    expect(computeStepTimings(legacy, { active: false }).get('write')).toEqual({ ms: 2_000, executionMs: 1_000 })
  })

  test('并行工具:被上一步完全覆盖的一步显示自身时长,不出现 0 或负数', () => {
    const rows = [
      row('slow', 'tool', 1_000, { _completed: true, completedAt: 10_000 }),
      row('fast', 'tool', 1_100, { _completed: true, completedAt: 3_000 }),
      row('next', 'tool', 12_000, { _completed: true, completedAt: 12_500 }),
    ]
    const timings = computeStepTimings(rows, { active: false })
    expect(timings.get('slow')).toEqual({ ms: 9_000 })
    expect(timings.get('fast')).toEqual({ ms: 1_900 })
    expect(timings.get('next')).toEqual({ ms: 2_500 })
  })

  test('没有可信时间就不给:live-units 行、历史末行无终点、非进行中的未完成工具', () => {
    const rows = [
      row('unit', 'tool', 5_000, { _liveUnit: true, _completed: true }),
      row('t1', 'tool', 6_000, { _completed: true, durationMs: 500 }),
      row('dangling', 'thinking', 7_000),
    ]
    const timings = computeStepTimings(rows, { active: false })
    expect(timings.has('unit')).toBe(false)
    expect(timings.get('t1')).toEqual({ ms: 500, executionMs: 500 })
    expect(timings.has('dangling')).toBe(false)
    expect(computeStepTimings([row('x', 'tool', 0)], { active: true }).size).toBe(0)
  })

  test('轮起点晚于首步或相隔超过一天(不同时钟)时不用,改从首步开始算', () => {
    const rows = [row('t1', 'tool', 10_000, { _completed: true, durationMs: 1_000 })]
    expect(computeStepTimings(rows, { turnStartedAt: 20_000, active: false }).get('t1')).toEqual({
      ms: 1_000, executionMs: 1_000,
    })
    expect(
      computeStepTimings(rows, { turnStartedAt: 10_000 - 25 * 3600_000, active: false }).get('t1'),
    ).toEqual({ ms: 1_000, executionMs: 1_000 })
  })

  test('合并的思考组:各段相加;末段进行中则整体从累计值往上跳', () => {
    const timings = new Map([
      ['a', { ms: 2_000 }],
      ['b', { runningSince: 10_000 }],
    ] as const)
    expect(combineStepTimings(timings, ['a'])).toEqual({ ms: 2_000 })
    expect(combineStepTimings(timings, ['a', 'b'])).toEqual({ runningSince: 8_000 })
    expect(combineStepTimings(timings, ['a', 'missing'])).toBeUndefined()
    expect(combineStepTimings(null, ['a'])).toBeUndefined()
  })

  test('#1234: 7m43s generation wait is separate from the 1.548s file execution', () => {
    const rows = [
      row('prev', 'tool', 1_000, { _completed: true, completedAt: 3_237 }),
      row('write', 'tool', 466_266, { _completed: true, completedAt: 467_814, durationMs: 1_548 }),
    ]
    const timings = computeStepTimings(rows, { active: false })
    expect(timings.get('write')).toEqual({ ms: 464_577, executionMs: 1_548 })
    expect(combineStepTimings(timings, ['write'])).toEqual({ ms: 464_577, executionMs: 1_548 })
    for (const durationMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, 999_999, undefined]) {
      expect(computeStepTimings([{ ...rows[1]!, durationMs }], { active: false }).get('write')).toEqual({ ms: 1_548 })
    }
    expect(computeStepTimings([{ ...rows[1]!, durationMs: 0 }], { active: false }).get('write')).toEqual({ ms: 1_548, executionMs: 0 })
  })

  test('OCV5-1729: 前序悬空工具接入活跃波次，不再持续跳表或吃掉后续步骤耗时边界', () => {
    const rows = [
      row('ghost', 'tool', 1_000, { _completed: false }),
      row('think', 'thinking', 5_000),
      row('bash', 'tool', 6_000, { _completed: true, completedAt: 8_000, durationMs: 1_500 }),
      row('cur', 'tool', 9_000, { _completed: false }),
    ]
    const timings = computeStepTimings(rows, { turnStartedAt: 500, active: true })
    // ghost 在 thinking 之前，不属于活跃波次，不再出现 runningSince，也不捏造耗时或卡死后续边界
    expect(timings.get('ghost')).toBeUndefined()
    expect(timings.get('think')).toEqual({ ms: 1_000 })
    // bash 的耗时从 think 结束（6_000）算到 8_000，不被 ghost 卡死边界
    expect(timings.get('bash')).toEqual({ ms: 2_000, executionMs: 1_500 })
    expect(timings.get('cur')).toEqual({ runningSince: 8_000 })
  })

  test('OCV5-1729: 并发波次中 T1 仍在跑、T2 先完结、T3 晚到并快速完结时保留 T1 在活跃波次', () => {
    const rows = [
      row('t1-bash', 'tool', 1_000, { _completed: false }),
      row('t2-read', 'tool', 1_002, { _completed: true, completedAt: 1_010, durationMs: 8 }),
      row('t3-read', 'tool', 1_020, { _completed: true, completedAt: 1_030, durationMs: 10 }),
    ]
    expect(activeToolWaveStart(rows)).toBe(0)
    expect(activeRunningTools(rows).map((m) => m.id)).toEqual(['t1-bash'])
    const timings = computeStepTimings(rows, { turnStartedAt: 900, active: true })
    expect(timings.get('t1-bash')).toEqual({ runningSince: 900 })
    expect(timings.get('t2-read')).toEqual({ ms: 110, executionMs: 8 })
    expect(timings.get('t3-read')).toEqual({ ms: 20, executionMs: 10 })
  })

  test.each([
    [0, '<0.1 秒'],
    [420, '0.4 秒'],
    [9_949, '9.9 秒'],
    [12_400, '12 秒'],
    [185_000, '3 分 05 秒'],
    [999_000, '16 分 39 秒'],
    [3_780_000, '1 小时 03 分'],
  ])('%i ms → %s', (ms, text) => {
    expect(formatStepDuration(ms)).toBe(text)
  })
})
