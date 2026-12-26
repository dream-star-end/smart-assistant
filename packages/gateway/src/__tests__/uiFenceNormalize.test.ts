/**
 * OCV5-482: server-side ui fence normalization stays identical to the web rule and keeps the
 * tape invariant (segments join to text).
 * Run: npx tsx --test packages/gateway/src/__tests__/uiFenceNormalize.test.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'

import {
  normalizeAssistantOutputUiFences,
  normalizeInlineUiFences,
} from '../uiFenceNormalize.js'

/** The rule body (from LINE_FENCE to the end of normalizeInlineUiFences) of a uiFence source file. */
function ruleBody(path: URL): string {
  const src = readFileSync(path, 'utf8')
  const start = src.indexOf('const LINE_FENCE')
  const end = src.indexOf('\n}\n', src.indexOf('export function normalizeInlineUiFences'))
  assert.ok(start >= 0 && end > start, `rule anchors missing in ${path}`)
  return src.slice(start, end + 3)
}

const SAMPLES = [
  '2```ui{"type":"next","text":"那2+2呢?"}\n```',
  '2\n```ui {"type":"next","text":"x"}\n```',
  '答案是 2```ui\n{"type":"next","text":"x"}```',
  '2\n\n```ui\n{"type":"next","text":"x"}\n```',
  '```md\n2```ui{"type":"next"}\n```\n正文',
  '    2```ui{"type":"next","text":"x"}\n后续正文',
  '正文里写 ```ui 这个写法不算围栏',
  '没有任何围栏的普通回答',
]

describe('normalizeInlineUiFences (server twin)', () => {
  test('rule body is byte-identical to client-core/src/uiFence.ts', () => {
    assert.equal(
      ruleBody(new URL('../uiFenceNormalize.ts', import.meta.url)),
      ruleBody(new URL('../../../client-core/src/uiFence.ts', import.meta.url)),
    )
  })

  test('expected output on every sample', () => {
    const expected = [
      '2\n```ui\n{"type":"next","text":"那2+2呢?"}\n```',
      '2\n```ui\n{"type":"next","text":"x"}\n```',
      '答案是 2\n```ui\n{"type":"next","text":"x"}\n```',
      '2\n\n```ui\n{"type":"next","text":"x"}\n```',
      '```md\n2```ui{"type":"next"}\n```\n正文',
      '    2```ui{"type":"next","text":"x"}\n后续正文',
      '正文里写 ```ui 这个写法不算围栏',
      '没有任何围栏的普通回答',
    ]
    SAMPLES.forEach((text, i) => assert.equal(normalizeInlineUiFences(text), expected[i], JSON.stringify(text)))
  })

  test('a glued prediction fence moves onto its own line', () => {
    assert.equal(
      normalizeInlineUiFences('2```ui{"type":"next","text":"那2+2呢?"}\n```'),
      '2\n```ui\n{"type":"next","text":"那2+2呢?"}\n```',
    )
    assert.equal(
      normalizeInlineUiFences('```ui\n{"type":"next","text":"继续"}\n```API Error: 409'),
      '```ui\n{"type":"next","text":"继续"}\n```\nAPI Error: 409',
    )
    const embeddedCode = '```ui\n{"type":"draft","variants":[{"text":"用 ```{\\"ok\\":true}``` 表示 JSON 示例。"}]}\n```'
    assert.equal(normalizeInlineUiFences(embeddedCode), embeddedCode)
    assert.equal(
      normalizeInlineUiFences('```ui\n{"type":"next","text":"半截\n```API Error: 409'),
      '```ui\n{"type":"next","text":"半截\n```\nAPI Error: 409',
    )
  })

  test('glued openui and openui-lang fences normalize without breaking prose or string literals', () => {
    assert.equal(
      normalizeInlineUiFences('结论如下。```openui\nroot = Col([Text("ok")])\n```'),
      '结论如下。\n```openui\nroot = Col([Text("ok")])\n```',
    )
    assert.equal(
      normalizeInlineUiFences('结论如下。```openui root = Col([Text("ok")])```后续说明'),
      '结论如下。\n```openui\nroot = Col([Text("ok")])\n```\n后续说明',
    )
    assert.equal(
      normalizeInlineUiFences('演示：```openui-lang\n$x = 1\nroot = Col([Metric("x",$x)])\n```尾部'),
      '演示：\n```openui-lang\n$x = 1\nroot = Col([Metric("x",$x)])\n```\n尾部',
    )
    const embedded = '```openui\nroot = Col([Text("用 ```js``` 示例")])\n```'
    assert.equal(normalizeInlineUiFences(embedded), embedded)
    const prose = '用 ```openui 写交互组件'
    assert.equal(normalizeInlineUiFences(prose), prose)
  })
})

describe('normalizeAssistantOutputUiFences', () => {
  test('normalizes each segment and rebuilds text from them', () => {
    const out = normalizeAssistantOutputUiFences({
      text: '先查一下。2```ui{"type":"next","text":"x"}\n```',
      segments: [{ index: 0, text: '先查一下。', ts: 1 }, { index: 1, text: '2```ui{"type":"next","text":"x"}\n```', ts: 2 }],
    })
    assert.equal(out.segments[1]!.text, '2\n```ui\n{"type":"next","text":"x"}\n```')
    assert.equal(out.text, out.segments.map((s) => s.text).join(''))
    assert.equal(out.segments[0]!.ts, 1)

    const openuiOut = normalizeAssistantOutputUiFences({
      text: '结论。```openui root = Col([Text("ok")])```',
      segments: [{ index: 0, text: '结论。```openui root = Col([Text("ok")])```', ts: 1 }],
    })
    assert.equal(openuiOut.text, '结论。\n```openui\nroot = Col([Text("ok")])\n```')
    assert.equal(openuiOut.text, openuiOut.segments.map((s) => s.text).join(''))
  })

  test('text without segments is normalized directly; plain output is unchanged', () => {
    assert.equal(normalizeAssistantOutputUiFences({ text: '2```ui{"type":"next","text":"x"}\n```', segments: [] }).text,
      '2\n```ui\n{"type":"next","text":"x"}\n```')
    const plain = { text: '普通回答', segments: [{ index: 0, text: '普通回答', ts: 1 }] }
    assert.deepEqual(normalizeAssistantOutputUiFences(plain), plain)
  })

  test('an output whose segments do not join to its text is returned untouched', () => {
    const odd = { text: '2```ui{"type":"next","text":"x"}\n```', segments: [{ index: 0, text: 'other', ts: 1 }] }
    assert.equal(normalizeAssistantOutputUiFences(odd), odd)
  })
})
