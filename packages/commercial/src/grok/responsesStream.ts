// The Responses terminal object remains the authority for final text and usage. Deltas are previews.
export interface ResponsesSource {
  headers?: Record<string, string | string[] | undefined>
  body: {
    text(): Promise<string>
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>
  }
}

export class ResponsesStreamError extends Error {}
export class ResponsesDeltaError extends Error {
  constructor(readonly original: unknown) {
    super('could not deliver response delta')
  }
}

type Frame = Record<string, unknown>
type Handler = (value: Frame) => Promise<{ response: unknown } | null>

async function readJsonEvents(
  source: ResponsesSource,
  signal: AbortSignal | undefined,
  handle: Handler,
  terminal: string,
): Promise<unknown> {
  signal?.throwIfAborted()
  const contentType = source.headers?.['content-type']
  if (!String(contentType ?? '').includes('text/event-stream')) {
    try {
      return JSON.parse(await source.body.text())
    } catch (err) {
      if (err instanceof SyntaxError) throw new ResponsesStreamError('invalid JSON')
      throw err
    }
  }
  if (!source.body[Symbol.asyncIterator]) throw new ResponsesStreamError('missing stream body')
  const decoder = new TextDecoder()
  let buffered = ''
  const event = async (block: string): Promise<{ response: unknown } | null> => {
    const data = block.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    if (!data || data === '[DONE]') return null
    let value: Record<string, unknown>
    try {
      value = JSON.parse(data)
    } catch {
      throw new ResponsesStreamError('invalid SSE data')
    }
    if (!value || typeof value !== 'object') throw new ResponsesStreamError('invalid SSE event')
    signal?.throwIfAborted()
    if (value.type === 'error') throw new ResponsesStreamError('upstream did not complete')
    return handle(value)
  }
  const body = source.body as AsyncIterable<Uint8Array>
  for await (const chunk of body) {
    signal?.throwIfAborted()
    buffered += decoder.decode(chunk, { stream: true })
    for (;;) {
      const separator = /\r?\n\r?\n/.exec(buffered)
      if (!separator) break
      const block = buffered.slice(0, separator.index)
      buffered = buffered.slice(separator.index + separator[0].length)
      const done = await event(block)
      if (done) return done.response
    }
  }
  buffered += decoder.decode()
  if (buffered.trim()) {
    const done = await event(buffered)
    if (done) return done.response
  }
  throw new ResponsesStreamError('stream ended without ' + terminal)
}

type Delta = (delta: string) => Promise<void>

async function deliver(onDelta: Delta | undefined, text: unknown) {
  if (onDelta && typeof text === 'string' && text.length) {
    try {
      await onDelta(text)
    } catch (err) {
      throw new ResponsesDeltaError(err)
    }
  }
}

export function readResponses(source: ResponsesSource, onDelta?: Delta, signal?: AbortSignal) {
  return readJsonEvents(source, signal, async value => {
    if (value.type === 'response.output_text.delta') await deliver(onDelta, value.delta)
    if (value.type === 'response.completed') return { response: value.response }
    if (value.type === 'response.failed' || value.type === 'response.incomplete')
      throw new ResponsesStreamError('upstream did not complete')
    return null
  }, 'response.completed')
}

// Kimi speaks Messages, not Responses. Preserve the exact upstream counters and require a
// real terminal event before accepting its draft. Never include thinking or tool input as text.
export function readDirectorMessages(source: ResponsesSource, onDelta?: Delta, signal?: AbortSignal) {
  let text = ''
  let started = false
  let ended = false
  const usage: Frame = {}
  return readJsonEvents(source, signal, async value => {
    if (value.type === 'message_start') {
      if (started) throw new ResponsesStreamError('duplicate message_start')
      started = true
      Object.assign(usage, (value.message as Frame | undefined)?.usage)
    } else if (value.type === 'content_block_start' || value.type === 'content_block_delta') {
      const block = (value.content_block ?? value.delta) as Frame | undefined
      if ((block?.type === 'text' || block?.type === 'text_delta') && typeof block.text === 'string') {
        text += block.text
        await deliver(onDelta, block.text)
      }
    } else if (value.type === 'message_delta') {
      Object.assign(usage, value.usage)
      const reason = (value.delta as Frame | undefined)?.stop_reason
      if (reason) ended = reason === 'end_turn' || reason === 'stop_sequence'
    } else if (value.type === 'message_stop') {
      if (!started || !ended || typeof usage.output_tokens !== 'number' || usage.output_tokens <= 0)
        throw new ResponsesStreamError('incomplete director message')
      return { response: { content: [{ type: 'text', text }], usage } }
    }
    return null
  }, 'message_stop')
}
