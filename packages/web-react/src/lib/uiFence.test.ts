import { describe, expect, test } from 'vitest'
import { uiFencesToMarkdown } from '../components/iui/toMarkdown'
import { nextPredictionOf } from './inputPrediction'
import { neutralizeUiFenceLanguagesForRender, normalizeInlineUiFences } from './uiFence'

// 2026-10-17 商业发布门里官方 DeepSeek 的真实回答(deepseek-v4-flash,OCV5-482)。
const GATE_RAW = '2```ui{"type":"next","text":"2+2等于几?"}\n```'

describe('normalizeInlineUiFences(OCV5-482)', () => {
  test('贴在正文后的 ui 块挪到单独一行,JSON 离开围栏行', () => {
    expect(normalizeInlineUiFences(GATE_RAW)).toBe(
      '2\n```ui\n{"type":"next","text":"2+2等于几?"}\n```',
    )
  })

  test('收围栏也贴在 JSON 后面', () => {
    expect(normalizeInlineUiFences('好的。```ui {"type":"next","text":"继续"}```')).toBe(
      '好的。\n```ui\n{"type":"next","text":"继续"}\n```',
    )
  })

  test('行首围栏上直接写 JSON', () => {
    expect(normalizeInlineUiFences('答案\n\n```ui{"type":"next","text":"再来"}\n```')).toBe(
      '答案\n\n```ui\n{"type":"next","text":"再来"}\n```',
    )
  })

  test('标准写法、正文里提到 ```ui 写法、其它代码块里的 ```ui 都不动', () => {
    const standard = '答案\n\n```ui\n{"type":"next","text":"x"}\n```'
    expect(normalizeInlineUiFences(standard)).toBe(standard)
    const prose = '用 ```ui fences 写组件'
    expect(normalizeInlineUiFences(prose)).toBe(prose)
    const code = '```md\n示例:2```ui{"type":"next"}\n```'
    expect(normalizeInlineUiFences(code)).toBe(code)
    expect(normalizeInlineUiFences('没有组件')).toBe('没有组件')
  })

  test('缩进代码块里的 ```ui 示例不动,后续正文保留(Codex r1)', () => {
    const indented = '示例:\n\n    ```ui\n    {"type":"next","text":"继续"}\n    ```\n\n后续回答。'
    expect(normalizeInlineUiFences(indented)).toBe(indented)
    const indentedGlued = '    示例 2```ui{"type":"next"}\n    ```\n\n后续回答。'
    expect(normalizeInlineUiFences(indentedGlued)).toBe(indentedGlued)
  })

  test('输入预测与 Markdown 转换都认得贴行的块', () => {
    expect(nextPredictionOf(GATE_RAW)).toBe('2+2等于几?')
    expect(uiFencesToMarkdown(GATE_RAW).trim()).toBe('2')
  })

  test('闭合围栏后紧贴正文/错误时拆行，避免整块失效', () => {
    expect(normalizeInlineUiFences('```ui\n{"type":"next","text":"继续"}\n```API Error: 409 conflict')).toBe(
      '```ui\n{"type":"next","text":"继续"}\n```\nAPI Error: 409 conflict',
    )
    expect(normalizeInlineUiFences('```ui\n{"type":"next","text":"继续"}```后续说明')).toBe(
      '```ui\n{"type":"next","text":"继续"}\n```\n后续说明',
    )
    const embeddedCode = '```ui\n{"type":"draft","variants":[{"text":"用 ```{\\"ok\\":true}``` 表示 JSON 示例。"}]}\n```'
    expect(normalizeInlineUiFences(embeddedCode)).toBe(embeddedCode)
    expect(normalizeInlineUiFences('```ui\n{"type":"next","text":"半截\n```API Error: 409')).toBe(
      '```ui\n{"type":"next","text":"半截\n```\nAPI Error: 409',
    )
  })

  test('openui 与 openui-lang 粘连围栏同样拆行且不误伤正文与字符串内反引号', () => {
    expect(normalizeInlineUiFences('结论如下。```openui\nroot = Col([Text("好")])\n```')).toBe(
      '结论如下。\n```openui\nroot = Col([Text("好")])\n```',
    )
    expect(normalizeInlineUiFences('结论如下。```openui root = Col([Text("好")])```后续说明')).toBe(
      '结论如下。\n```openui\nroot = Col([Text("好")])\n```\n后续说明',
    )
    expect(normalizeInlineUiFences('```openui $n = 3\nroot = Col([Metric("人数",$n)])```')).toBe(
      '```openui\n$n = 3\nroot = Col([Metric("人数",$n)])\n```',
    )
    expect(normalizeInlineUiFences('演示：```openui-lang\nroot = Col([Text("ok")])\n```补充')).toBe(
      '演示：\n```openui-lang\nroot = Col([Text("ok")])\n```\n补充',
    )
    expect(normalizeInlineUiFences('结论。~~~openui root = Col([Text("ok")])~~~')).toBe(
      '结论。\n~~~openui\nroot = Col([Text("ok")])\n~~~',
    )
    const embeddedBackticks = '```openui\nroot = Col([Text("用 ```code``` 表示示例")])\n```'
    expect(normalizeInlineUiFences(embeddedBackticks)).toBe(embeddedBackticks)
    const embeddedWithGluedClose = '```openui\nroot = Col([Text("用 ```code``` 表示")])```后续'
    expect(normalizeInlineUiFences(embeddedWithGluedClose)).toBe(
      '```openui\nroot = Col([Text("用 ```code``` 表示")])\n```\n后续',
    )
    const prose = '用 ```openui 写交互组件，或 ```openui-lang 语法'
    expect(normalizeInlineUiFences(prose)).toBe(prose)
    const quoted = '```md\n结论。```openui\nroot = Col([Text("ok")])\n```\n```'
    expect(normalizeInlineUiFences(quoted)).toBe(quoted)
    const indented = '    示例：```openui\n    root = Col([Text("ok")])\n    ```'
    expect(normalizeInlineUiFences(indented)).toBe(indented)
  })

  test('neutralizeUiFenceLanguagesForRender 同时中和 ui / openui / openui-lang', () => {
    expect(neutralizeUiFenceLanguagesForRender('```openui\nroot = Col([Text("x")])\n```')).toBe(
      '```json\nroot = Col([Text("x")])\n```',
    )
    expect(neutralizeUiFenceLanguagesForRender('~~~openui-lang\nroot = Col([Text("x")])\n~~~')).toBe(
      '~~~json\nroot = Col([Text("x")])\n~~~',
    )
  })
})
