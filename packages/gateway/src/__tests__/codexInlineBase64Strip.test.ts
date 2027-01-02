import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  CODEX_INLINE_BASE64_STRIP_THRESHOLD,
  CodexAppServerRunner,
  _stringifyItemBounded,
  _stripInlineBase64Media,
} from '../engine/codexAppServerRunner.js'
import { getCodexNativeGeneration } from '../engine/codexNativeGeneration.js'

const LARGE_PNG_B64 = `iVBORw0KGgo${'A'.repeat(84_889)}` // 84,900 chars (~85KB)
const SMALL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z9KAAAAAASUVORK5CYII='

function makeVideoViewItem() {
  const frames = Array.from({ length: 9 }, (_, i) => ({
    type: 'image',
    data: LARGE_PNG_B64,
    mimeType: 'image/png',
    frameIndex: i,
    timestampSec: i * 5,
  }))
  const innerPayload = {
    content: [
      {
        type: 'text',
        text: 'Video duration: 45.2s; sampled 9 frames at 0s, 5s, 10s, 15s, 20s, 25s, 30s, 35s, 40s.',
      },
      ...frames,
    ],
    structuredContent: {
      durationSec: 45.2,
      fps: 0.2,
      timestamps: frames.map((f) => f.timestampSec),
    },
  }
  return {
    id: 'mcp-video-1',
    type: 'mcpToolCall',
    server: 'video_understanding',
    tool: 'video_view',
    status: 'completed',
    result: {
      content: [
        {
          type: 'text',
          text: JSON.stringify(innerPayload),
        },
      ],
      structuredContent: { durationSec: 45.2, frameCount: 9 },
    },
  }
}

function makeRunnerHarness() {
  const runner = new CodexAppServerRunner({
    sessionKey: 'agent:main:webchat:dm:base64-strip-test',
    agentId: 'main',
    cwd: '/',
  })
  const messages: Array<Record<string, any>> = []
  const runtimeEvents: Array<Record<string, any>> = []
  const proc = { stdin: { write: () => true } }
  Object.assign(runner, {
    proc,
    threadId: 'thread-b64-1',
    activeTurnId: 'turn-b64-1',
    spawnedNativeGeneration: getCodexNativeGeneration(),
    currentTurnCompleter: { resolve() {}, reject() {} },
  })
  runner.on('message', (msg) => messages.push(msg as Record<string, any>))
  runner.on('runtime_event', (ev) => runtimeEvents.push(ev as Record<string, any>))
  return {
    runner,
    messages,
    runtimeEvents,
    feed(payload: Record<string, unknown>) {
      ;(runner as any).handleLine(JSON.stringify(payload))
    },
  }
}

describe('codex inline base64 media stripping', () => {
  test('real video_view double-encoded JSON shrinks from >750KB to <5KB while keeping metadata & valid JSON', async () => {
    const item = makeVideoViewItem()
    const rawJson = JSON.stringify(item)
    assert.ok(rawJson.length > 750_000, `expected >750KB raw payload, got ${rawJson.length}`)

    // 1. Direct _stringifyItemBounded path
    const bounded = _stringifyItemBounded(item)
    assert.ok(bounded.length < 5_000, `expected <5KB stripped payload, got ${bounded.length}`)
    const parsedOuter = JSON.parse(bounded)
    assert.equal(parsedOuter.id, 'mcp-video-1')
    assert.equal(parsedOuter.tool, 'video_view')
    assert.deepEqual(parsedOuter.result.structuredContent, { durationSec: 45.2, frameCount: 9 })

    const innerJsonText = parsedOuter.result.content[0].text as string
    const parsedInner = JSON.parse(innerJsonText)
    assert.equal(
      parsedInner.content[0].text,
      'Video duration: 45.2s; sampled 9 frames at 0s, 5s, 10s, 15s, 20s, 25s, 30s, 35s, 40s.',
    )
    assert.deepEqual(parsedInner.structuredContent, {
      durationSec: 45.2,
      fps: 0.2,
      timestamps: [0, 5, 10, 15, 20, 25, 30, 35, 40],
    })
    for (let i = 1; i <= 9; i++) {
      const frame = parsedInner.content[i]
      assert.equal(frame.type, 'image')
      assert.equal(frame.mimeType, 'image/png')
      assert.equal(frame.frameIndex, i - 1)
      assert.equal(frame.timestampSec, (i - 1) * 5)
      assert.equal(frame.data, `[omitted image/png base64, ${LARGE_PNG_B64.length} chars]`)
    }

    // Original object must NOT be mutated
    const origInner = JSON.parse(item.result.content[0]!.text)
    assert.equal(origInner.content[1].data.length, LARGE_PNG_B64.length)

    // 2. Full CodexAppServerRunner handleLine -> tool_result + orphan tool_use + runtime_event
    const h = makeRunnerHarness()
    h.feed({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: 'thread-b64-1', turnId: 'turn-b64-1', item },
    })
    h.feed({
      jsonrpc: '2.0',
      method: 'rawResponseItem/completed',
      params: {
        threadId: 'thread-b64-1',
        turnId: 'turn-b64-1',
        item: {
          type: 'function_call_output',
          call_id: 'mcp-video-1',
          output: [
            { type: 'input_text', text: 'video summary' },
            { type: 'input_image', image_url: `data:image/png;base64,${LARGE_PNG_B64}` },
          ],
        },
      },
    })
    await new Promise((r) => setImmediate(r))

    const toolUse = h.messages.find(
      (m) => m.type === 'assistant' && m.message?.content?.[0]?.type === 'tool_use',
    )
    const toolResult = h.messages.find(
      (m) => m.type === 'user' && m.message?.content?.[0]?.type === 'tool_result',
    )
    assert.ok(toolUse, 'orphan tool_use must be emitted')
    assert.ok(toolResult, 'tool_result must be emitted')

    const toolUseSerialized = JSON.stringify(toolUse)
    const toolResultContent = toolResult.message.content[0].content as string
    assert.ok(toolUseSerialized.length < 5_000, `tool_use too big: ${toolUseSerialized.length}`)
    assert.ok(toolResultContent.length < 5_000, `tool_result too big: ${toolResultContent.length}`)
    assert.equal(JSON.parse(toolResultContent).tool, 'video_view')

    assert.equal(h.runtimeEvents.length, 2)
    for (const ev of h.runtimeEvents) {
      const evJson = JSON.stringify(ev)
      assert.ok(evJson.length < 5_000, `runtime_event too big: ${evJson.length}`)
      assert.ok(evJson.includes(`[omitted image/png base64, ${LARGE_PNG_B64.length} chars]`))
    }
    const rawResp = h.runtimeEvents[1]
    assert.equal(rawResp.params.item.output[0].text, 'video summary')
    assert.equal(
      rawResp.params.item.output[1].image_url,
      `[omitted image/png base64, ${LARGE_PNG_B64.length} chars]`,
    )
  })

  test('strips data URI strings, imageView, Anthropic source.base64, and imageGeneration raw base64', () => {
    const jpegB64 = `/9j/${'B'.repeat(6_000)}`
    const input = {
      dataUriField: `prefix data:image/jpeg;base64,${jpegB64} suffix`,
      imageView: { type: 'imageView', id: 'iv-1', path: '/tmp/a.png', data: LARGE_PNG_B64 },
      anthropicBlock: {
        type: 'image',
        source: { type: 'base64', media_type: 'image/webp', data: `UklGR${'C'.repeat(5_000)}` },
      },
      imageGen: {
        type: 'imageGeneration',
        id: 'ig-1',
        status: 'completed',
        result: LARGE_PNG_B64,
      },
    }
    const stripped = _stripInlineBase64Media(input)
    assert.equal(
      stripped.dataUriField,
      `prefix [omitted image/jpeg base64, ${jpegB64.length} chars] suffix`,
    )
    assert.equal(stripped.imageView.path, '/tmp/a.png')
    assert.equal(
      stripped.imageView.data,
      `[omitted image/png base64, ${LARGE_PNG_B64.length} chars]`,
    )
    assert.equal(
      stripped.anthropicBlock.source.data,
      `[omitted image/webp base64, ${5_005} chars]`,
    )
    assert.equal(
      stripped.imageGen.result,
      `[omitted image/png base64, ${LARGE_PNG_B64.length} chars]`,
    )
  })

  test('does not alter small base64 images, normal long text, or normal JSON strings', () => {
    assert.ok(SMALL_PNG_B64.length < CODEX_INLINE_BASE64_STRIP_THRESHOLD)
    const normalLongText = '这是一段很长的普通文本，包含引号 "data" 和括号 {}。'.repeat(300)
    const normalJsonStr = JSON.stringify({
      data: 'ordinary prose with spaces '.repeat(300),
      items: Array.from({ length: 50 }, (_, i) => ({ id: i, note: `row-${i}` })),
    })
    const input = {
      id: 'mcp-ok',
      type: 'mcpToolCall',
      smallImage: { type: 'image', mimeType: 'image/png', data: SMALL_PNG_B64 },
      smallDataUri: `data:image/png;base64,${SMALL_PNG_B64}`,
      longText: normalLongText,
      longJsonText: normalJsonStr,
      emojiText: '😀'.repeat(3000),
    }
    const out = _stripInlineBase64Media(input)
    // Copy-on-write: unchanged object returns the exact same reference
    assert.equal(out, input)
    assert.equal(_stringifyItemBounded(input), JSON.stringify(input))
  })
})
