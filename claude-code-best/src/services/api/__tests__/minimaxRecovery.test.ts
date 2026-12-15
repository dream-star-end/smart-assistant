import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEmptyToolPermissionContext } from '../../../Tool.js'
import { createUserMessage } from '../../../utils/messages.js'
import { asSystemPrompt } from '../../../utils/systemPromptType.js'
import { queryModelWithStreaming } from '../claude.js'

const keys = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_TEST_FIXTURES_ROOT', 'VCR_RECORD', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK'] as const
const saved = new Map(keys.map(key => [key, process.env[key]] as const))
let stop: (() => void) | undefined
const macros = globalThis as unknown as { MACRO?: { VERSION: string } }
const originalMacros = macros.MACRO
afterEach(() => {
  if (originalMacros === undefined) delete macros.MACRO
  else macros.MACRO = originalMacros
  stop?.()
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

// Exercise the actual SDK stream reader. Count outgoing bodies, not just a
// fallback flag: the implicit JSON replay omits "stream" on the wire.
async function runM4(response: () => Response) {
  macros.MACRO ??= { VERSION: '0.0.0-test' }
  process.env.ANTHROPIC_API_KEY = 'test-m4-placeholder'
  const streams: unknown[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { stream?: boolean }
      streams.push(body.stream ?? 'omitted')
      return response()
    },
  })
  const dir = mkdtempSync(join(tmpdir(), 'm4-stream-'))
  stop = () => {
    void server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
  process.env.CLAUDE_CODE_TEST_FIXTURES_ROOT = dir
  process.env.VCR_RECORD = '1'
  process.env.ANTHROPIC_BASE_URL = server.url.origin
  delete process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK
  const results = []
  for await (const event of queryModelWithStreaming({
    messages: [createUserMessage({ content: 'ping' })],
    systemPrompt: asSystemPrompt(['test']),
    thinkingConfig: { type: 'adaptive' },
    tools: [],
    signal: AbortSignal.timeout(5000),
    options: {
      model: 'MiniMax-M4',
      isNonInteractiveSession: true,
      querySource: 'sdk',
      getToolPermissionContext: async () => getEmptyToolPermissionContext(),
      agents: [],
      hasAppendSystemPrompt: false,
      mcpTools: [],
    },
  })) {
    if (event.type === 'assistant') results.push(event)
  }
  return { streams, results }
}

const start = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_test","type":"message","role":"assistant","model":"MiniMax-M4","content":[],"usage":{"input_tokens":200,"output_tokens":0}}}\n\n'
const sse = (body: string) => new Response(start + body, { headers: { 'content-type': 'text/event-stream' } })

test('M4: HTTP 200 then EOF before content is a single failed stream, not a second model call', async () => {
  const { streams, results } = await runM4(() => sse(''))
  expect(streams).toEqual([true])
  expect(results.at(-1)?.isApiErrorMessage).toBe(true)
})

test('M4: 404 at stream creation does not replay the prompt as JSON', async () => {
  const { streams, results } = await runM4(() => new Response('not found', { status: 404 }))
  expect(streams).toEqual([true])
  expect(results.at(-1)?.isApiErrorMessage).toBe(true)
})

test('M4: 503 is handed back to the turn owner without internal retries', async () => {
  const { streams, results } = await runM4(() => new Response('unavailable', { status: 503 }))
  expect(streams).toEqual([true])
  expect(results.at(-1)?.isApiErrorMessage).toBe(true)
})

test('M4: EOF after a closed thinking block is not an answer', async () => {
  const { streams, results } = await runM4(() => sse([
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"partial"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    '',
  ].join('\n\n')))
  expect(streams).toEqual([true])
  expect(results[0]).toMatchObject({ message: { content: [{ type: 'thinking' }] } })
  expect(results.at(-1)?.isApiErrorMessage).toBe(true)
})

test('M4: normal streaming answer still completes once', async () => {
  const { streams, results } = await runM4(() => sse([
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"pong"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
    '',
  ].join('\n\n')))
  expect(streams).toEqual([true])
  expect(results.at(-1)).toMatchObject({ message: { content: [{ type: 'text', text: 'pong' }] } })
})
