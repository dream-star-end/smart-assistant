import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CanonicalProtocolError,
  type CanonicalRequest,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type ExternalProtocol,
  aggregateCanonicalStream,
  createClientSseEncoder,
  decodeAnthropicRequest,
  decodeGeminiRequest,
  decodeOpenAiChatRequest,
  decodeOpenAiResponsesRequest,
  encodeToAnthropicRequest,
  encodeToGeminiRequest,
  encodeToOpenAiChatRequest,
  encodeToOpenAiResponsesRequest,
  estimateCanonicalInputTokens,
  extractAuditSummary,
  formatClientJsonResponse,
  formatProtocolError,
  parseAnthropicJson,
  parseAnthropicStream,
  parseGeminiJson,
  parseGeminiStream,
  parseOpenAiChatJson,
  parseOpenAiChatStream,
  parseOpenAiResponsesJson,
  parseOpenAiResponsesStream,
  splitSseFrames,
  wrapGeminiV1InternalEnvelope,
} from '../index.js'

const SAMPLE_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk'

async function* chunksFromString(text: string, chunkSize: number): AsyncGenerator<Uint8Array> {
  const bytes = Buffer.from(text, 'utf8')
  for (let i = 0; i < bytes.length; i += chunkSize) {
    yield bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
  }
}

async function* eventsFromArray(
  events: CanonicalStreamEvent[],
): AsyncGenerator<CanonicalStreamEvent> {
  for (const e of events) yield e
}

async function collectEvents(
  gen: AsyncIterable<CanonicalStreamEvent>,
): Promise<CanonicalStreamEvent[]> {
  const out: CanonicalStreamEvent[] = []
  for await (const e of gen) out.push(e)
  return out
}

describe('Canonical IR decoders', () => {
  it('decodes OpenAI Chat request with system/developer, vision, tools, reasoning, response_format', () => {
    const req = decodeOpenAiChatRequest({
      model: 'gpt-6.2-astra',
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 4096,
      temperature: 0.4,
      top_p: 0.9,
      stop: ['END'],
      reasoning_effort: 'xhigh',
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'Answer',
          schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
        },
      },
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Fetch weather',
            parameters: { type: 'object', properties: { city: { type: 'string' } } },
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'get_weather' } },
      messages: [
        { role: 'system', content: 'Be helpful.' },
        { role: 'developer', content: [{ type: 'text', text: 'Use tools carefully.' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at these images' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${SAMPLE_BASE64}` } },
            { type: 'image_url', image_url: { url: 'https://example.com/pic.jpg' } },
          ],
        },
        {
          role: 'assistant',
          reasoning_content: 'Need weather first.',
          content: 'Checking...',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' },
              thought_signature: 'sig_abc',
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: '{"temp":22}',
        },
      ],
    })

    assert.equal(req.model, 'gpt-6.2-astra')
    assert.deepEqual(req.system, ['Be helpful.', 'Use tools carefully.'])
    assert.equal(req.stream, true)
    assert.equal(req.streamIncludeUsage, true)
    assert.equal(req.maxTokens, 4096)
    assert.equal(req.temperature, 0.4)
    assert.equal(req.topP, 0.9)
    assert.deepEqual(req.stopSequences, ['END'])
    assert.deepEqual(req.thinking, { enabled: true, effort: 'xhigh' })
    assert.deepEqual(req.responseFormat, {
      type: 'json_schema',
      name: 'Answer',
      schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    })
    assert.deepEqual(req.toolChoice, { type: 'tool', name: 'get_weather' })
    assert.equal(req.tools.length, 1)

    assert.equal(req.messages.length, 3)
    assert.deepEqual(req.messages[0], {
      role: 'user',
      content: [
        { type: 'text', text: 'Look at these images' },
        { type: 'image', mediaType: 'image/png', data: SAMPLE_BASE64 },
        { type: 'image_url', url: 'https://example.com/pic.jpg' },
      ],
    })
    assert.deepEqual(req.messages[1], {
      role: 'assistant',
      content: [
        { type: 'thinking', text: 'Need weather first.' },
        { type: 'text', text: 'Checking...' },
        {
          type: 'tool_use',
          id: 'call_1',
          name: 'get_weather',
          input: { city: 'Tokyo' },
          thoughtSignature: 'sig_abc',
        },
      ],
    })
    assert.deepEqual(req.messages[2], {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolUseId: 'call_1',
          name: 'get_weather',
          content: '{"temp":22}',
        },
      ],
    })
  })

  it('decodes OpenAI Responses request with string input and structured input items', () => {
    const simple = decodeOpenAiResponsesRequest({
      model: 'gpt-6.2-astra',
      instructions: 'System prompt',
      input: 'Hello responses',
      stream: false,
    })
    assert.deepEqual(simple.system, ['System prompt'])
    assert.deepEqual(simple.messages, [
      { role: 'user', content: [{ type: 'text', text: 'Hello responses' }] },
    ])

    const rich = decodeOpenAiResponsesRequest({
      model: 'gpt-6.2-astra',
      instructions: 'You are a coder.',
      max_output_tokens: 2048,
      reasoning: { effort: 'high' },
      tools: [
        {
          type: 'function',
          name: 'run_sql',
          description: 'Execute query',
          parameters: { type: 'object', properties: { sql: { type: 'string' } } },
        },
      ],
      tool_choice: 'required',
      stream: true,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'Check table' },
            { type: 'input_image', image_url: `data:image/jpeg;base64,${SAMPLE_BASE64}` },
          ],
        },
        {
          type: 'function_call',
          call_id: 'fc_1',
          name: 'run_sql',
          arguments: '{"sql":"SELECT 1"}',
        },
        {
          type: 'function_call_output',
          call_id: 'fc_1',
          output: '1',
        },
      ],
    })

    assert.equal(rich.maxTokens, 2048)
    assert.deepEqual(rich.thinking, { enabled: true, effort: 'high' })
    assert.deepEqual(rich.toolChoice, { type: 'any' })
    assert.equal(rich.messages.length, 3)
    assert.deepEqual(rich.messages[0].content[1], {
      type: 'image',
      mediaType: 'image/jpeg',
      data: SAMPLE_BASE64,
    })
    assert.deepEqual(rich.messages[1].content[0], {
      type: 'tool_use',
      id: 'fc_1',
      name: 'run_sql',
      input: { sql: 'SELECT 1' },
    })
    assert.deepEqual(rich.messages[2].content[0], {
      type: 'tool_result',
      toolUseId: 'fc_1',
      name: 'run_sql',
      content: '1',
    })
  })

  it('decodes Anthropic request with thinking, images, tool_use, tool_result, output_config', () => {
    const req = decodeAnthropicRequest({
      model: 'claude-sonnet-4-6',
      max_tokens: 8192,
      stream: true,
      system: [
        { type: 'text', text: 'System A' },
        { type: 'text', text: 'System B' },
      ],
      thinking: { type: 'enabled', budget_tokens: 4000 },
      output_config: { effort: 'high' },
      stop_sequences: ['STOP'],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          input_schema: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
      tool_choice: { type: 'auto' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: SAMPLE_BASE64 },
            },
            {
              type: 'image',
              source: { type: 'url', url: 'https://example.com/a.webp' },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Let me read it', signature: 'sig_claude_1' },
            { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: '/a.txt' } },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              is_error: true,
              content: [{ type: 'text', text: 'ENOENT' }],
            },
          ],
        },
      ],
    })

    assert.deepEqual(req.system, ['System A', 'System B'])
    assert.deepEqual(req.thinking, { enabled: true, budgetTokens: 4000, effort: 'high' })
    assert.deepEqual(req.stopSequences, ['STOP'])
    assert.deepEqual(req.messages[1].content[0], {
      type: 'thinking',
      text: 'Let me read it',
      signature: 'sig_claude_1',
    })
    assert.deepEqual(req.messages[2].content[0], {
      type: 'tool_result',
      toolUseId: 'toolu_1',
      name: 'read_file',
      content: [{ type: 'text', text: 'ENOENT' }],
      isError: true,
    })
  })

  it('decodes Gemini request preserving thoughtSignature, inlineData, functionCall/Response, thinkingConfig', () => {
    const req = decodeGeminiRequest(
      {
        systemInstruction: { parts: [{ text: 'Gemini system' }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Analyze image' },
              { inlineData: { mimeType: 'image/png', data: SAMPLE_BASE64 } },
              { fileData: { fileUri: 'https://example.com/f.png', mimeType: 'image/png' } },
            ],
          },
          {
            role: 'model',
            parts: [
              { text: 'Thinking deeply...', thought: true, thoughtSignature: 'ts_think' },
              {
                functionCall: { name: 'search', args: { q: 'cats' }, id: 'fc_g1' },
                thoughtSignature: 'ts_call_1',
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'search',
                  id: 'fc_g1',
                  response: { output: 'Found 3 cats' },
                },
              },
            ],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'search',
                description: 'Web search',
                parameters: { type: 'object', properties: { q: { type: 'string' } } },
              },
            ],
          },
        ],
        toolConfig: {
          functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['search'] },
        },
        generationConfig: {
          maxOutputTokens: 1024,
          temperature: 0.2,
          topP: 0.85,
          stopSequences: ['###'],
          thinkingConfig: { thinkingLevel: 'HIGH', thinkingBudget: 2048 },
          responseMimeType: 'application/json',
          responseSchema: { type: 'object' },
        },
      },
      'gemini-4-neon',
      true,
    )

    assert.equal(req.model, 'gemini-4-neon')
    assert.equal(req.stream, true)
    assert.deepEqual(req.system, ['Gemini system'])
    assert.deepEqual(req.toolChoice, { type: 'tool', name: 'search' })
    assert.deepEqual(req.thinking, { enabled: true, budgetTokens: 2048, effort: 'high' })
    assert.deepEqual(req.responseFormat, { type: 'json_schema', schema: { type: 'object' } })
    assert.deepEqual(req.messages[1].content, [
      { type: 'thinking', text: 'Thinking deeply...', signature: 'ts_think' },
      {
        type: 'tool_use',
        id: 'fc_g1',
        name: 'search',
        input: { q: 'cats' },
        thoughtSignature: 'ts_call_1',
      },
    ])
    assert.deepEqual(req.messages[2].content, [
      { type: 'tool_result', toolUseId: 'fc_g1', name: 'search', content: 'Found 3 cats' },
    ])
  })

  it('rejects invalid requests with CanonicalProtocolError(400)', () => {
    assert.throws(
      () => decodeOpenAiChatRequest({ messages: [{ role: 'user', content: 'hi' }] }),
      (err: unknown) => err instanceof CanonicalProtocolError && err.status === 400,
    )
    assert.throws(
      () => decodeOpenAiResponsesRequest({ model: 'gpt-6.2', input: 123 }),
      (err: unknown) => err instanceof CanonicalProtocolError && err.status === 400,
    )
    assert.throws(
      () => decodeAnthropicRequest({ model: 'claude', messages: [] }),
      (err: unknown) => err instanceof CanonicalProtocolError && err.status === 400,
    )
    assert.throws(
      () => decodeGeminiRequest({ contents: [] }, 'gemini-4-neon', false),
      (err: unknown) => err instanceof CanonicalProtocolError && err.status === 400,
    )
  })
})

describe('extractAuditSummary & estimateCanonicalInputTokens', () => {
  it('truncates multi-byte UTF-8 (CJK & 4-byte emoji) cleanly without U+FFFD', () => {
    const text = '你好世界😀🚀测试' // 3+3+3+3+4+4+3+3 = 26 bytes
    for (let maxBytes = 0; maxBytes <= 28; maxBytes++) {
      const summary = extractAuditSummary(
        'openai_chat',
        {
          stream: true,
          tools: [{ type: 'function', function: { name: 't' } }],
          messages: [
            { role: 'user', content: 'older' },
            { role: 'assistant', content: 'reply' },
            { role: 'user', content: text },
          ],
        },
        maxBytes,
      )
      assert.equal(summary.messageCount, 3)
      assert.equal(summary.toolCount, 1)
      assert.equal(summary.stream, true)
      assert.ok(summary.lastUserMessage.text !== null)
      const out = summary.lastUserMessage.text
      assert.ok(!out.includes('\uFFFD'), `replacement char found at maxBytes=${maxBytes}`)
      assert.ok(Buffer.byteLength(out, 'utf8') <= maxBytes)
      assert.equal(summary.lastUserMessage.truncated, maxBytes < Buffer.byteLength(text, 'utf8'))
    }
  })

  it('extracts last user message across all 4 protocols', () => {
    assert.equal(
      extractAuditSummary('openai_responses', { input: 'direct prompt', stream: false })
        .lastUserMessage.text,
      'direct prompt',
    )
    assert.equal(
      extractAuditSummary('anthropic', {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'claude prompt' }] }],
      }).lastUserMessage.text,
      'claude prompt',
    )
    assert.equal(
      extractAuditSummary('gemini', {
        contents: [
          { role: 'user', parts: [{ text: 'first' }] },
          { role: 'model', parts: [{ text: 'answer' }] },
          { role: 'user', parts: [{ text: 'gemini prompt' }] },
        ],
        tools: [{ functionDeclarations: [{ name: 'a' }, { name: 'b' }] }],
      }).toolCount,
      2,
    )
  })

  it('estimates input tokens deterministically and monotonically', () => {
    const base: CanonicalRequest = {
      model: 'm',
      system: ['Be concise.'],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello world' }] }],
      tools: [],
      stream: false,
    }
    const t1 = estimateCanonicalInputTokens(base)
    const t2 = estimateCanonicalInputTokens(base)
    assert.equal(t1, t2)
    assert.ok(t1 > 0)

    const withImageAndTool: CanonicalRequest = {
      ...base,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Hello world 中文更多内容' },
            { type: 'image', mediaType: 'image/png', data: SAMPLE_BASE64 },
          ],
        },
      ],
      tools: [{ name: 'fn', description: 'desc', inputSchema: { type: 'object' } }],
    }
    assert.ok(estimateCanonicalInputTokens(withImageAndTool) > t1 + 250)
  })
})

describe('Canonical IR encoders', () => {
  const sampleReq: CanonicalRequest = {
    model: 'public-model',
    system: ['Follow rules.'],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Check this image' },
          { type: 'image', mediaType: 'image/png', data: SAMPLE_BASE64 },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', text: 'signed thought', signature: 'sig_1' },
          { type: 'thinking', text: 'unsigned thought' },
          {
            type: 'tool_use',
            id: 'call_abc',
            name: 'lookup',
            input: { id: 7 },
            thoughtSignature: 'gem_sig_7',
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolUseId: 'call_abc',
            name: 'lookup',
            content: 'ok',
          },
        ],
      },
    ],
    tools: [
      {
        name: 'lookup',
        description: 'Lookup item',
        inputSchema: { type: 'object', properties: { id: { type: 'number' } } },
      },
    ],
    toolChoice: { type: 'auto' },
    stream: false,
    maxTokens: 2000,
    temperature: 0.5,
    topP: 0.95,
    stopSequences: ['STOP'],
    thinking: { enabled: true, effort: 'high' },
  }

  it('encodes to OpenAI Chat with stream_options, vision data URI, tools, and maxTokensCap', () => {
    const body = encodeToOpenAiChatRequest(sampleReq, 'gpt-upstream', {
      stream: true,
      maxTokensCap: 1024,
    })
    assert.equal(body.model, 'gpt-upstream')
    assert.equal(body.stream, true)
    assert.deepEqual(body.stream_options, { include_usage: true })
    assert.equal(body.max_tokens, 1024)
    assert.equal(body.reasoning_effort, 'high')
    const msgs = body.messages as Record<string, unknown>[]
    assert.equal(msgs[0].role, 'system')
    assert.equal(msgs[3].role, 'tool')
    assert.equal(msgs[3].tool_call_id, 'call_abc')
  })

  it('encodes to OpenAI Responses for Codex backend vs standard backend', () => {
    const noSysReq: CanonicalRequest = { ...sampleReq, system: [] }
    const codex = encodeToOpenAiResponsesRequest(noSysReq, 'gpt-codex', {
      codexBackend: true,
      instructionsFallback: 'Codex default instructions.',
    })
    assert.equal(codex.store, false)
    assert.equal(codex.stream, true)
    assert.equal(codex.instructions, 'Codex default instructions.')
    assert.deepEqual(codex.reasoning, { effort: 'high' })
    // Codex backend omits unsupported parameters
    assert.equal('max_output_tokens' in codex, false)
    assert.equal('temperature' in codex, false)
    assert.equal('top_p' in codex, false)
    const input = codex.input as Record<string, unknown>[]
    assert.ok(input.some((i) => i.type === 'function_call' && i.call_id === 'call_abc'))
    assert.ok(input.some((i) => i.type === 'function_call_output' && i.call_id === 'call_abc'))

    const standard = encodeToOpenAiResponsesRequest(sampleReq, 'gpt-5', {
      codexBackend: false,
      stream: false,
    })
    assert.equal(standard.stream, false)
    assert.equal(standard.max_output_tokens, 2000)
    assert.equal(standard.temperature, 0.5)
    assert.equal(standard.top_p, 0.95)
  })

  it('encodes to Anthropic preserving signed thinking and dropping unsigned thinking', () => {
    const body = encodeToAnthropicRequest(sampleReq, 'claude-sonnet-4-6', { stream: true })
    assert.equal(body.model, 'claude-sonnet-4-6')
    assert.equal(body.max_tokens, 2000)
    assert.equal(body.system, 'Follow rules.')
    assert.deepEqual(body.output_config, { effort: 'high' })
    const msgs = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    const assistantBlocks = msgs[1].content
    assert.equal(
      assistantBlocks.filter((b) => b.type === 'thinking').length,
      1,
      'only signed thinking block should be preserved',
    )
    assert.equal(assistantBlocks[0].signature, 'sig_1')
  })

  it('encodes to Gemini preserving thoughtSignature and wraps v1internal envelope', () => {
    const gemini = encodeToGeminiRequest(sampleReq)
    const contents = gemini.contents as Array<{
      role: string
      parts: Array<Record<string, unknown>>
    }>
    assert.equal(contents[0].parts[1].inlineData !== undefined, true)
    assert.equal(contents[1].parts[0].thoughtSignature, 'gem_sig_7')
    assert.deepEqual((gemini.generationConfig as Record<string, unknown>).thinkingConfig, {
      includeThoughts: true,
      thinkingLevel: 'HIGH',
    })

    const env = wrapGeminiV1InternalEnvelope(gemini, {
      upstreamModel: 'gemini-4-neon',
      project: 'proj-1',
      requestId: 'req-123',
      sessionId: 'sess-456',
      requestType: 'agent',
    })
    assert.equal(env.project, 'proj-1')
    assert.equal(env.requestId, 'req-123')
    assert.equal(env.model, 'gemini-4-neon')
    assert.equal(env.userAgent, 'antigravity')
    assert.equal(env.requestType, 'agent')
    assert.equal((env.request as Record<string, unknown>).sessionId, 'sess-456')
    assert.ok(Array.isArray((env.request as Record<string, unknown>).contents))
  })

  it('encodes canonical media parts for Gemini inlineData and OpenAI Responses input_audio', () => {
    const mediaReq: CanonicalRequest = {
      model: 'public-model',
      system: [],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'media', mediaType: 'video/mp4', data: 'AAAAIGZ0eXA=' },
            { type: 'media', mediaType: 'audio/wav', data: 'UklGRgAAAABXQVZF' },
            { type: 'text', text: 'Review video and audio' },
          ],
        },
      ],
      tools: [],
      stream: false,
    }

    const gemini = encodeToGeminiRequest(mediaReq)
    const geminiContents = gemini.contents as Array<{
      role: string
      parts: Array<Record<string, unknown>>
    }>
    assert.deepEqual(geminiContents[0]?.parts, [
      { inlineData: { mimeType: 'video/mp4', data: 'AAAAIGZ0eXA=' } },
      { inlineData: { mimeType: 'audio/wav', data: 'UklGRgAAAABXQVZF' } },
      { text: 'Review video and audio' },
    ])

    const responses = encodeToOpenAiResponsesRequest(mediaReq, 'gpt-6.3-astra', {
      codexBackend: true,
    })
    const inputItems = responses.input as Array<{
      type: string
      role: string
      content: Array<Record<string, unknown>>
    }>
    assert.deepEqual(inputItems[0]?.content, [
      { type: 'input_audio', audio_url: 'data:audio/wav;base64,UklGRgAAAABXQVZF' },
      { type: 'input_text', text: 'Review video and audio' },
    ])

    // OpenAI Chat & Anthropic ignore media parts cleanly without throwing.
    const chat = encodeToOpenAiChatRequest(mediaReq, 'gpt-4o', { stream: false })
    assert.equal((chat.messages as Array<{ content: unknown }>)[0]?.content, 'Review video and audio')
    const anth = encodeToAnthropicRequest(mediaReq, 'claude-sonnet-4-6', { stream: false })
    assert.deepEqual((anth.messages as Array<{ content: unknown }>)[0]?.content, [
      { type: 'text', text: 'Review video and audio' },
    ])
  })
})

describe('Stream & JSON parsers + UTF-8 chunk boundary safety', () => {
  it('handles 1-byte UTF-8 chunks across SSE boundaries and enforces MAX_SSE_EVENT_BYTES', async () => {
    const sse =
      'data: {"id":"c1","model":"m","choices":[{"delta":{"reasoning_content":"思考中🚀","content":"你好世界"},"finish_reason":null}]}\n\n' +
      'data: {"id":"c1","model":"m","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"echo","arguments":"{\\"x\\":"}}]},"finish_reason":null}]}\n\n' +
      'data: {"id":"c1","model":"m","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"中文\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
      'data: {"id":"c1","model":"m","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens_details":{"reasoning_tokens":10}}}\n\n' +
      'data: [DONE]\n\n'

    // 1 byte per chunk guarantees multi-byte UTF-8 chars are split across chunk boundaries!
    const resp = await aggregateCanonicalStream(
      parseOpenAiChatStream(chunksFromString(sse, 1), 'fallback'),
      'fallback',
    )
    assert.equal(resp.id, 'c1')
    assert.equal(resp.stopReason, 'tool_use')
    assert.deepEqual(resp.content, [
      { type: 'thinking', text: '思考中🚀' },
      { type: 'text', text: '你好世界' },
      { type: 'tool_use', id: 'call_1', name: 'echo', input: { x: '中文' } },
    ])
    assert.deepEqual(resp.usage, {
      inputTokens: 60,
      outputTokens: 30,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
      thoughtsTokens: 10,
    })

    // Oversized frame guard
    await assert.rejects(
      async () => {
        for await (const _ of splitSseFrames(
          chunksFromString(`data: ${'a'.repeat(200)}\n\n`, 32),
          64,
        )) {
          // should throw
        }
      },
      (err: unknown) => err instanceof CanonicalProtocolError && err.status === 502,
    )
  })

  it('parses OpenAI Responses stream including reasoning, text, function_call, and cached usage', async () => {
    const sse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"gpt-6.2"}}\n\n',
      'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Plan: "}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello!"}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_item_1","type":"function_call","call_id":"call_r1","name":"calc"}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_item_1","output_index":1,"delta":"{\\"n\\":42}"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":1,"item":{"id":"fc_item_1","type":"function_call","call_id":"call_r1","name":"calc","arguments":"{\\"n\\":42}"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":120,"output_tokens":45,"input_tokens_details":{"cached_tokens":20,"cache_write_tokens":10},"output_tokens_details":{"reasoning_tokens":15}}}}\n\n',
    ].join('')

    const resp = await aggregateCanonicalStream(
      parseOpenAiResponsesStream(chunksFromString(sse, 7), 'fallback'),
      'fallback',
    )
    assert.equal(resp.id, 'resp_1')
    assert.equal(resp.model, 'gpt-6.2')
    assert.equal(resp.stopReason, 'tool_use')
    assert.deepEqual(resp.content, [
      { type: 'thinking', text: 'Plan: ' },
      { type: 'text', text: 'Hello!' },
      { type: 'tool_use', id: 'call_r1', name: 'calc', input: { n: 42 } },
    ])
    assert.deepEqual(resp.usage, {
      inputTokens: 90,
      outputTokens: 45,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      thoughtsTokens: 15,
    })
  })

  it('parses Anthropic stream merging message_start and message_delta usage + signature_delta', async () => {
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_a1","model":"claude-sonnet-4-6","usage":{"input_tokens":80,"cache_read_input_tokens":20,"cache_creation_input_tokens":10,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_xyz"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":55}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')

    const resp = await aggregateCanonicalStream(
      parseAnthropicStream(chunksFromString(sse, 11), 'fallback'),
      'fallback',
    )
    assert.equal(resp.id, 'msg_a1')
    assert.equal(resp.stopReason, 'stop')
    assert.deepEqual(resp.content, [
      { type: 'thinking', text: 'Step 1', signature: 'sig_xyz' },
      { type: 'text', text: 'Done' },
    ])
    assert.deepEqual(resp.usage, {
      inputTokens: 80,
      outputTokens: 55,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      thoughtsTokens: 0,
    })
  })

  it('parses Gemini stream in both v1beta and v1internal modes preserving thoughtSignature and thoughtsTokenCount', async () => {
    const v1InternalSse = [
      'data: {"response":{"responseId":"g_1","modelVersion":"gemini-4-neon","candidates":[{"content":{"role":"model","parts":[{"text":"Reasoning...","thought":true}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"read","args":{"p":"/x"},"id":"fc_1"},"thoughtSignature":"ts_999"}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":200,"candidatesTokenCount":30,"thoughtsTokenCount":20,"cachedContentTokenCount":50}}}\n\n',
    ].join('')

    const resp = await aggregateCanonicalStream(
      parseGeminiStream(chunksFromString(v1InternalSse, 5), 'fallback', { unwrapV1Internal: true }),
      'fallback',
    )
    assert.equal(resp.id, 'g_1')
    assert.equal(resp.model, 'gemini-4-neon')
    assert.equal(resp.stopReason, 'tool_use')
    assert.deepEqual(resp.content, [
      { type: 'thinking', text: 'Reasoning...' },
      {
        type: 'tool_use',
        id: 'fc_1',
        name: 'read',
        input: { p: '/x' },
        thoughtSignature: 'ts_999',
      },
    ])
    assert.deepEqual(resp.usage, {
      inputTokens: 150,
      outputTokens: 50,
      cacheReadTokens: 50,
      cacheWriteTokens: 0,
      thoughtsTokens: 20,
    })

    // Also verify non-streaming JSON unwrap
    const jsonResp = parseGeminiJson(
      {
        response: {
          responseId: 'g_json',
          modelVersion: 'gemini-4-neon',
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Plain answer' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        },
      },
      'fallback',
      { unwrapV1Internal: true },
    )
    assert.equal(jsonResp.id, 'g_json')
    assert.deepEqual(jsonResp.content, [{ type: 'text', text: 'Plain answer' }])
    assert.equal(jsonResp.usage.inputTokens, 10)
    assert.equal(jsonResp.usage.outputTokens, 5)
  })

  it('propagates stream error events as CanonicalProtocolError in aggregateCanonicalStream', async () => {
    const errStream = eventsFromArray([
      { type: 'message_start', id: 'm1', model: 'x' },
      { type: 'error', code: 'rate_limit_error', message: 'Slow down', status: 429 },
    ])
    await assert.rejects(
      () => aggregateCanonicalStream(errStream, 'x'),
      (err: unknown) =>
        err instanceof CanonicalProtocolError &&
        err.status === 429 &&
        err.code === 'rate_limit_error',
    )
  })
})

describe('Client SSE encoders, JSON formatters, and cross-protocol round-trips', () => {
  const canonicalEvents: CanonicalStreamEvent[] = [
    { type: 'message_start', id: 'id_rt_1', model: 'target-model' },
    { type: 'thinking_delta', text: 'Thinking step. ' },
    { type: 'thinking_signature', signature: 'sig_rt' },
    { type: 'text_delta', text: 'Hello ' },
    { type: 'text_delta', text: 'world!' },
    {
      type: 'tool_call_start',
      index: 0,
      id: 'call_rt_1',
      name: 'get_time',
      thoughtSignature: 'ts_rt_1',
    },
    { type: 'tool_call_delta', index: 0, argumentsDelta: '{"tz":' },
    { type: 'tool_call_delta', index: 0, argumentsDelta: '"UTC"}' },
    { type: 'tool_call_end', index: 0 },
    {
      type: 'usage',
      usage: {
        inputTokens: 100,
        outputTokens: 60,
        cacheReadTokens: 25,
        cacheWriteTokens: 0,
        thoughtsTokens: 15,
      },
    },
    { type: 'message_end', stopReason: 'tool_use' },
  ]

  it('round-trips CanonicalStreamEvent -> Client SSE -> StreamParser across all 4 protocols', async () => {
    const protocols: ExternalProtocol[] = ['openai_chat', 'openai_responses', 'anthropic', 'gemini']

    for (const proto of protocols) {
      const encoder = createClientSseEncoder(proto, {
        model: 'target-model',
        requestId: 'id_rt_1',
        includeUsage: true,
        geminiAltSse: true,
      })
      assert.equal(encoder.contentType, 'text/event-stream; charset=utf-8')
      const frames: string[] = []
      for (const e of canonicalEvents) frames.push(...encoder.push(e))
      frames.push(...encoder.finish())
      const wire = frames.join('')

      if (proto === 'openai_chat') {
        assert.ok(wire.includes('data: [DONE]\n\n'))
      }

      const parsedGen =
        proto === 'openai_chat'
          ? parseOpenAiChatStream(chunksFromString(wire, 19), 'fallback')
          : proto === 'openai_responses'
            ? parseOpenAiResponsesStream(chunksFromString(wire, 19), 'fallback')
            : proto === 'anthropic'
              ? parseAnthropicStream(chunksFromString(wire, 19), 'fallback')
              : parseGeminiStream(chunksFromString(wire, 19), 'fallback')

      const agg = await aggregateCanonicalStream(parsedGen, 'fallback')
      assert.equal(agg.stopReason, 'tool_use', `${proto} stopReason`)
      assert.ok(
        agg.content.some((p) => p.type === 'text' && p.text === 'Hello world!'),
        `${proto} text`,
      )
      assert.ok(
        agg.content.some((p) => p.type === 'thinking' && p.text === 'Thinking step. '),
        `${proto} thinking`,
      )
      const toolPart = agg.content.find((p) => p.type === 'tool_use')
      assert.ok(toolPart && toolPart.type === 'tool_use', `${proto} tool_use`)
      assert.equal(toolPart.id, 'call_rt_1')
      assert.equal(toolPart.name, 'get_time')
      assert.deepEqual(toolPart.input, { tz: 'UTC' })
      if (proto === 'gemini') {
        assert.equal(toolPart.thoughtSignature, 'ts_rt_1')
      }
      assert.equal(agg.usage.inputTokens, 100, `${proto} inputTokens`)
      assert.equal(agg.usage.outputTokens, 60, `${proto} outputTokens`)
      assert.equal(agg.usage.cacheReadTokens, 25, `${proto} cacheReadTokens`)
      if (proto !== 'anthropic') {
        assert.equal(agg.usage.thoughtsTokens, 15, `${proto} thoughtsTokens`)
      }
    }
  })

  it('supports Gemini non-SSE JSON array streaming when geminiAltSse is false', () => {
    const encoder = createClientSseEncoder('gemini', {
      model: 'gemini-4-neon',
      requestId: 'gem_arr_1',
      geminiAltSse: false,
    })
    assert.equal(encoder.contentType, 'application/json; charset=utf-8')
    const out: string[] = []
    out.push(...encoder.push({ type: 'text_delta', text: 'Part A' }))
    out.push(...encoder.push({ type: 'text_delta', text: 'Part B' }))
    out.push(
      ...encoder.push({
        type: 'message_end',
        stopReason: 'stop',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          thoughtsTokens: 0,
        },
      }),
    )
    out.push(...encoder.finish())
    const parsed = JSON.parse(out.join('')) as unknown[]
    assert.ok(Array.isArray(parsed))
    assert.equal(parsed.length, 3)
  })

  it('round-trips formatClientJsonResponse -> parse*Json across all 4 protocols', () => {
    const resp: CanonicalResponse = {
      id: 'resp_json_1',
      model: 'unified-model',
      content: [
        { type: 'thinking', text: 'Let me think', signature: 'sig_j' },
        { type: 'text', text: 'Answer text' },
        {
          type: 'tool_use',
          id: 'call_j1',
          name: 'do_thing',
          input: { a: 1, b: 'two' },
          thoughtSignature: 'ts_j1',
        },
      ],
      stopReason: 'tool_use',
      usage: {
        inputTokens: 75,
        outputTokens: 40,
        cacheReadTokens: 25,
        cacheWriteTokens: 0,
        thoughtsTokens: 10,
      },
    }

    const chatJson = formatClientJsonResponse('openai_chat', resp)
    const chatBack = parseOpenAiChatJson(chatJson, 'fb')
    assert.deepEqual(chatBack.usage, resp.usage)
    assert.equal(chatBack.stopReason, 'tool_use')

    const respJson = formatClientJsonResponse('openai_responses', resp)
    const respBack = parseOpenAiResponsesJson(respJson, 'fb')
    assert.deepEqual(respBack.usage, resp.usage)
    assert.equal(respBack.stopReason, 'tool_use')

    const anthJson = formatClientJsonResponse('anthropic', resp)
    const anthBack = parseAnthropicJson(anthJson, 'fb')
    assert.equal(anthBack.usage.inputTokens, 75)
    assert.equal(anthBack.usage.outputTokens, 40)
    assert.equal(anthBack.usage.cacheReadTokens, 25)
    assert.equal(anthBack.stopReason, 'tool_use')

    const gemJson = formatClientJsonResponse('gemini', resp)
    const gemBack = parseGeminiJson(gemJson, 'fb')
    assert.deepEqual(gemBack.usage, resp.usage)
    assert.equal(gemBack.stopReason, 'tool_use')
    const gemTool = gemBack.content.find((p) => p.type === 'tool_use')
    assert.ok(gemTool && gemTool.type === 'tool_use')
    assert.equal(gemTool.thoughtSignature, 'ts_j1')
  })

  it('formats standard protocol error shapes for OpenAI, Anthropic, and Gemini', () => {
    const oaErr = formatProtocolError(
      'openai_chat',
      429,
      'rate_limit_exceeded',
      'Too fast',
      'req_1',
    )
    assert.equal(oaErr.status, 429)
    assert.equal((oaErr.body.error as Record<string, unknown>).type, 'rate_limit_error')
    assert.equal((oaErr.body.error as Record<string, unknown>).code, 'rate_limit_exceeded')

    const oaRespErr = formatProtocolError(
      'openai_responses',
      401,
      'invalid_api_key',
      'Bad key',
      'req_2',
    )
    assert.equal(oaRespErr.status, 401)
    assert.equal((oaRespErr.body.error as Record<string, unknown>).type, 'authentication_error')

    const anthErr = formatProtocolError(
      'anthropic',
      400,
      'invalid_request_error',
      'Bad input',
      'req_3',
    )
    assert.equal(anthErr.status, 400)
    assert.equal(anthErr.body.type, 'error')
    assert.equal((anthErr.body.error as Record<string, unknown>).type, 'invalid_request_error')

    const gemErr = formatProtocolError('gemini', 429, 'quota_exceeded', 'Quota hit', 'req_4')
    assert.equal(gemErr.status, 429)
    assert.equal((gemErr.body.error as Record<string, unknown>).code, 429)
    assert.equal((gemErr.body.error as Record<string, unknown>).status, 'RESOURCE_EXHAUSTED')
  })

  it('parses stream events without dropping partial errors in all 4 stream parsers', async () => {
    const oaErrEvents = await collectEvents(
      parseOpenAiChatStream(
        chunksFromString('data: {"error":{"code":"server_error","message":"boom"}}\n\n', 64),
        'm',
      ),
    )
    assert.equal(oaErrEvents.at(-1)?.type, 'error')

    const respErrEvents = await collectEvents(
      parseOpenAiResponsesStream(
        chunksFromString(
          'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"failed","message":"boom"}}}\n\n',
          64,
        ),
        'm',
      ),
    )
    assert.equal(respErrEvents.at(-1)?.type, 'error')

    const anthErrEvents = await collectEvents(
      parseAnthropicStream(
        chunksFromString(
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
          64,
        ),
        'm',
      ),
    )
    assert.equal(anthErrEvents.at(-1)?.type, 'error')

    const gemErrEvents = await collectEvents(
      parseGeminiStream(
        chunksFromString(
          'data: {"error":{"code":503,"status":"UNAVAILABLE","message":"down"}}\n\n',
          64,
        ),
        'm',
      ),
    )
    assert.equal(gemErrEvents.at(-1)?.type, 'error')
  })
})
