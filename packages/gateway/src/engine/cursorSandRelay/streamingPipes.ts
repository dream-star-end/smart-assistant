import { randomBytes } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { createLogger } from '../../logger.js'
import {
  type CursorSandBoxConnection,
  type CursorSandBoxResolver,
  cursorSandBoxTicketError,
  isCursorSandBoxError,
} from '../cursorSandBox.js'
import {
  CURSOR_SAND_UPSTREAM_STALLED,
  type CursorSandServeResult,
  type TerminalSession,
  type ToolRecoveryDefinition,
  addRetryUsage,
  classifyUpstreamReadFailure,
  errorMessage,
  looksLikeInvalidToolIntent,
  parseEndTrailer,
  recoverXmlToolCalls,
  usageBlock,
  usageSnapshot,
} from '../relayTerminalClassifier.js'
import {
  type JsonObject,
  PING_MS,
  type StreamState,
  type ToolStreamState,
  applyInferenceFrame,
  decodeFrame,
  emitSse,
  emitStreamFailureSse,
  formatPublicMessage,
  initialStreamState,
  markNonRetryableHeader,
  mergeToolPart,
  nextToolIndex,
  resolveStreamErrorType,
  sseChunk,
  startBlock,
  stopBlock,
} from './typesAndProto.js'

const log = createLogger({ module: 'cursorSandRelay' })

export async function consumeInferenceFrames(args: {
  response: Response
  upstreamStallMs: number
  boxResponses: WeakMap<Response, CursorSandBoxConnection>
  boxResolver?: CursorSandBoxResolver
  traceFields: { traceId?: string }
  onFrame: (frame: JsonObject) => void | Promise<void>
  onEndError: (message: string) => void
}): Promise<void> {
  const { response, upstreamStallMs, boxResponses, boxResolver, traceFields, onFrame, onEndError } =
    args
  const reader = response.body!.getReader()
  let buffer = Buffer.alloc(0)
  let stalled = false
  let stallTimer: NodeJS.Timeout | null = null
  const armStall = (): void => {
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      stalled = true
      void reader.cancel(new Error(CURSOR_SAND_UPSTREAM_STALLED)).catch((err: unknown) => {
        log.debug('cursor sand stall cancel ignored', {
          error: err instanceof Error ? err.message : String(err),
          ...traceFields,
        })
      })
    }, upstreamStallMs)
    stallTimer.unref()
  }
  const startedAt = Date.now()
  let lastFrameAt = startedAt
  let frames = 0
  try {
    armStall()
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        chunk = await reader.read()
      } catch (error) {
        const code = classifyUpstreamReadFailure(error, stalled)
        log.warn('cursor sand upstream read failed', {
          code,
          frames,
          elapsedMs: Date.now() - startedAt,
          sinceLastFrameMs: Date.now() - lastFrameAt,
          raw: error instanceof Error ? error.message : String(error),
          ...traceFields,
        })
        throw new Error(code)
      }
      const { done, value } = chunk
      if (done) {
        if (stalled) throw new Error(CURSOR_SAND_UPSTREAM_STALLED)
        break
      }
      armStall()
      lastFrameAt = Date.now()
      frames++
      buffer = Buffer.concat([buffer, Buffer.from(value)])
      while (buffer.length >= 5) {
        const flags = buffer[0]!
        const length = buffer.readUInt32BE(1)
        if (buffer.length < 5 + length) break
        const payload = buffer.subarray(5, 5 + length)
        buffer = buffer.subarray(5 + length)
        if ((flags & 0x02) !== 0) {
          const error = parseEndTrailer(payload)
          if (error) {
            const box = boxResponses.get(response)
            const code = box
              ? (JSON.parse(payload.toString('utf8')) as { error?: { code?: unknown } }).error?.code
              : undefined
            const ticket = box ? cursorSandBoxTicketError(error, code) : null
            if (ticket && box) boxResolver?.invalidate(box)
            onEndError(ticket ?? error)
          }
        } else {
          const frame = decodeFrame(payload)
          const box = boxResponses.get(response)
          const ticket =
            box && frame.response === 'error'
              ? cursorSandBoxTicketError(
                  errorMessage(frame.error),
                  (frame.error as JsonObject | undefined)?.code ??
                    (frame.error as JsonObject | undefined)?.errorType,
                )
              : null
          if (ticket && box) {
            boxResolver?.invalidate(box)
            onEndError(ticket)
          } else {
            await onFrame(frame)
          }
        }
      }
    }
    if (buffer.length !== 0) throw new Error('CURSOR_SAND_TRUNCATED_FRAME')
  } finally {
    if (stallTimer) clearTimeout(stallTimer)
    await reader.cancel().catch((err: unknown) => {
      log.debug('cursor sand reader teardown cancel ignored', {
        error: err instanceof Error ? err.message : String(err),
        ...traceFields,
      })
    })
  }
}

export interface CollectedInferenceResult {
  state: StreamState
  thinkingSignature: string
  streamError: string | null
}

export interface StreamingPipeHooks {
  upstreamLabel: string
  consumeFrames: (
    response: Response,
    onFrame: (frame: JsonObject) => void | Promise<void>,
    onEndError: (message: string) => void,
  ) => Promise<void>
  collectInference: (upstream: Response, into?: StreamState) => Promise<CollectedInferenceResult>
  onRawTextForTest?: (text: string, attempt: number) => void
}

export async function runNativeStreamingPipe(
  args: {
    upstream: Response
    model: string
    echoModel: string
    allowedTools: readonly ToolRecoveryDefinition[]
    res: ServerResponse
    retryInvalidTool: (invalidResponse: string) => Promise<Response>
    terminal: TerminalSession
  },
  hooks: StreamingPipeHooks,
): Promise<CursorSandServeResult> {
  const { upstream, model, echoModel, allowedTools, res, retryInvalidTool, terminal } = args
  const state = initialStreamState()
  const messageId = `msg_${randomBytes(16).toString('hex')}`
  let streamError: string | null = null
  let pendingText = ''
  let textStreaming = false
  res.statusCode = 200
  res.setHeader('content-type', 'text/event-stream; charset=utf-8')
  res.setHeader('cache-control', 'no-cache, no-transform')
  res.setHeader('connection', 'keep-alive')
  const ping = setInterval(() => {
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
      res.write(sseChunk('ping', { type: 'ping' }))
    }
  }, PING_MS)
  ping.unref()

  const closeThinking = async (): Promise<void> => {
    if (state.thinkingIndex === null) return
    const index = state.thinkingIndex
    state.thinkingIndex = null
    await stopBlock(res, index)
  }
  const closeText = async (): Promise<void> => {
    if (state.textIndex === null) return
    const index = state.textIndex
    state.textIndex = null
    await stopBlock(res, index)
  }
  const shouldHoldText = (value: string): boolean => {
    const text = value.trimStart()
    if (!text) return true
    return (
      text.startsWith('{') ||
      text.startsWith('<tool') ||
      /^tool[_ ]?call\s*:/i.test(text) ||
      /^:\s*[A-Za-z][A-Za-z0-9_.-]*\s*(?:\n|$)/.test(text)
    )
  }
  const emitText = async (value: string): Promise<void> => {
    if (!value) return
    await closeThinking()
    if (state.textIndex === null) {
      state.textIndex = state.nextIndex++
      await startBlock(res, state.textIndex, { type: 'text', text: '' })
    }
    await emitSse(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: state.textIndex,
      delta: { type: 'text_delta', text: value },
    })
  }
  const openTool = async (tool: ToolStreamState): Promise<void> => {
    if (tool.opened || !tool.name) return
    await closeThinking()
    await closeText()
    tool.contentIndex = state.nextIndex++
    tool.opened = true
    await startBlock(res, tool.contentIndex, {
      type: 'tool_use',
      id: tool.id,
      name: tool.name,
      input: {},
    })
  }
  const finishTool = async (tool: ToolStreamState): Promise<void> => {
    await openTool(tool)
    if (tool.contentIndex === null) return
    await emitSse(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: tool.contentIndex,
      delta: { type: 'input_json_delta', partial_json: tool.args || '{}' },
    })
    await stopBlock(res, tool.contentIndex)
    tool.contentIndex = null
    tool.closed = true
  }

  try {
    await emitSse(res, 'message_start', {
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: echoModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        // Inference usage arrives after content; message_delta below carries
        // the authoritative totals.
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })
    await hooks.consumeFrames(
      upstream,
      async (frame) => {
        let text = ''
        let thinking = ''
        let signature = ''
        let toolPart: JsonObject | null = null
        applyInferenceFrame(state, frame, {
          text: (value) => {
            text = value
          },
          thinking: (value, valueSignature) => {
            thinking = value
            signature = valueSignature
          },
          tool: (part) => {
            toolPart = part
          },
          error: (message) => {
            streamError ??= message
          },
        })
        if (thinking || signature) {
          await closeText()
          if (state.thinkingIndex === null) {
            state.thinkingIndex = state.nextIndex++
            await startBlock(res, state.thinkingIndex, {
              type: 'thinking',
              thinking: '',
              signature: '',
            })
          }
          if (thinking) {
            await emitSse(res, 'content_block_delta', {
              type: 'content_block_delta',
              index: state.thinkingIndex,
              delta: { type: 'thinking_delta', thinking },
            })
          }
          if (signature) {
            await emitSse(res, 'content_block_delta', {
              type: 'content_block_delta',
              index: state.thinkingIndex,
              delta: { type: 'signature_delta', signature },
            })
          }
        }
        if (text) {
          if (textStreaming) {
            await emitText(text)
          } else {
            pendingText += text
            if (!shouldHoldText(pendingText)) {
              textStreaming = true
              await emitText(pendingText)
              pendingText = ''
            }
          }
        }
        const currentToolPart = toolPart as JsonObject | null
        if (currentToolPart) {
          const tool = mergeToolPart(state.tools, currentToolPart)
          await openTool(tool)
          if (currentToolPart.isComplete === true) await finishTool(tool)
        }
      },
      (message) => {
        streamError ??= message
      },
    )
    hooks.onRawTextForTest?.(state.text, 1)
    if (pendingText) {
      let recovered = recoverXmlToolCalls(pendingText, allowedTools)
      if (
        !state.failed &&
        !streamError &&
        allowedTools.length > 0 &&
        recovered.tools.length === 0 &&
        looksLikeInvalidToolIntent(pendingText, allowedTools)
      ) {
        const retry = await retryInvalidTool(pendingText)
        const retryState = initialStreamState()
        let collected: CollectedInferenceResult
        try {
          collected = await hooks.collectInference(retry, retryState)
        } catch (err) {
          addRetryUsage(state, retryState)
          throw err
        }
        hooks.onRawTextForTest?.(collected.state.text, 2)
        addRetryUsage(state, collected.state)
        streamError ??= collected.streamError
        if (collected.state.thinking) {
          await closeText()
          if (state.thinkingIndex === null) {
            state.thinkingIndex = state.nextIndex++
            await startBlock(res, state.thinkingIndex, {
              type: 'thinking',
              thinking: '',
              signature: '',
            })
          }
          await emitSse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: state.thinkingIndex,
            delta: { type: 'thinking_delta', thinking: collected.state.thinking },
          })
          if (collected.thinkingSignature) {
            await emitSse(res, 'content_block_delta', {
              type: 'content_block_delta',
              index: state.thinkingIndex,
              delta: { type: 'signature_delta', signature: collected.thinkingSignature },
            })
          }
        }
        for (const retryTool of collected.state.tools.values()) {
          const index = nextToolIndex(state.tools)
          state.tools.set(index, {
            ...retryTool,
            index,
            contentIndex: null,
            opened: false,
            closed: false,
          })
        }
        recovered = recoverXmlToolCalls(collected.state.text, allowedTools)
        pendingText = recovered.text
        if (
          !collected.state.failed &&
          !streamError &&
          collected.state.tools.size === 0 &&
          recovered.tools.length === 0 &&
          looksLikeInvalidToolIntent(collected.state.text, allowedTools)
        ) {
          state.failed = true
          streamError = `${hooks.upstreamLabel} tool protocol remained invalid after one correction`
        }
      } else {
        pendingText = recovered.text
      }
      for (const recoveredTool of recovered.tools) {
        const index = nextToolIndex(state.tools)
        state.tools.set(index, {
          index,
          contentIndex: null,
          id: recoveredTool.id,
          name: recoveredTool.name,
          args: JSON.stringify(recoveredTool.input),
          opened: false,
          closed: false,
        })
        state.recoveredToolCount++
      }
      if (pendingText) {
        textStreaming = true
        await emitText(pendingText)
        pendingText = ''
      }
    }
    await closeThinking()
    await closeText()
    for (const tool of state.tools.values()) {
      if (!tool.closed || tool.contentIndex !== null) await finishTool(tool)
    }
    if (state.failed || streamError) {
      const reason = streamError ?? `${hooks.upstreamLabel} inference failed`
      await terminal.notify(state, 'failed', reason)
      await emitSse(res, 'error', {
        type: 'error',
        error: {
          type: resolveStreamErrorType(streamError),
          message: formatPublicMessage(hooks.upstreamLabel, streamError),
        },
      })
      return { kind: 'failed', reason, usage: usageSnapshot(state) }
    }
    await terminal.notify(state, 'completed')
    const toolCount = [...state.tools.values()].filter((tool) => tool.name).length
    await emitSse(res, 'message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: toolCount > 0 ? 'tool_use' : 'end_turn',
        stop_sequence: null,
      },
      usage: usageBlock(state),
    })
    await emitSse(res, 'message_stop', { type: 'message_stop' })
    return { kind: 'completed', upstreamModel: model, usage: usageSnapshot(state) }
  } catch (error) {
    // Must run before the `finally` below ends the response: previously the
    // stream was closed cleanly here and the SSE `error` frame in start()'s
    // catch never went out, so CCB saw a truncated-but-"successful" message
    // (half-open tool_use → tool never executed → turn marked completed).
    await terminal.notifyCatch(state, error)
    await emitStreamFailureSse(res, hooks.upstreamLabel, error)
    throw error
  } finally {
    clearInterval(ping)
    if (!res.writableEnded) res.end()
  }
}

export async function runBufferedStreamingPipe(
  args: {
    upstream: Response
    model: string
    echoModel: string
    allowedTools: readonly ToolRecoveryDefinition[]
    res: ServerResponse
    retryInvalidTool: (invalidResponse: string) => Promise<Response>
    terminal: TerminalSession
  },
  hooks: StreamingPipeHooks,
): Promise<CursorSandServeResult> {
  const { upstream, model, echoModel, allowedTools, res, retryInvalidTool, terminal } = args
  let state = initialStreamState()
  const messageId = `msg_${randomBytes(16).toString('hex')}`
  let streamError: string | null = null
  let thinkingSignature = ''
  res.statusCode = 200
  res.setHeader('content-type', 'text/event-stream; charset=utf-8')
  res.setHeader('cache-control', 'no-cache, no-transform')
  res.setHeader('connection', 'keep-alive')
  const ping = setInterval(() => {
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
      res.write(sseChunk('ping', { type: 'ping' }))
    }
  }, PING_MS)
  ping.unref()
  try {
    let collected = await hooks.collectInference(upstream, state)
    hooks.onRawTextForTest?.(collected.state.text, 1)
    state = collected.state
    streamError = collected.streamError
    thinkingSignature = collected.thinkingSignature
    let recovered = recoverXmlToolCalls(state.text, allowedTools)
    if (
      !state.failed &&
      !streamError &&
      allowedTools.length > 0 &&
      state.tools.size === 0 &&
      recovered.tools.length === 0 &&
      looksLikeInvalidToolIntent(state.text, allowedTools)
    ) {
      const firstInput = state.inputTokens
      const firstOutput = state.outputTokens
      const firstCacheRead = state.cacheReadTokens
      const firstCacheWrite = state.cacheWriteTokens
      const firstUsageSeen = state.usageSeen
      const retry = await retryInvalidTool(state.text)
      const retryState = initialStreamState()
      try {
        collected = await hooks.collectInference(retry, retryState)
      } catch (err) {
        addRetryUsage(state, retryState)
        throw err
      }
      hooks.onRawTextForTest?.(collected.state.text, 2)
      state = collected.state
      state.inputTokens += firstInput
      state.outputTokens += firstOutput
      state.cacheReadTokens += firstCacheRead
      state.cacheWriteTokens += firstCacheWrite
      state.usageSeen = state.usageSeen || firstUsageSeen
      streamError = collected.streamError
      thinkingSignature = collected.thinkingSignature
      recovered = recoverXmlToolCalls(state.text, allowedTools)
      if (
        !state.failed &&
        !streamError &&
        state.tools.size === 0 &&
        recovered.tools.length === 0 &&
        looksLikeInvalidToolIntent(state.text, allowedTools)
      ) {
        state.failed = true
        streamError = `${hooks.upstreamLabel} tool protocol remained invalid after one correction`
      }
    }
    if (state.failed || streamError) {
      // Nothing has been written yet on this path (collectInference buffers
      // the whole upstream stream first), so the retry hint can still ride
      // as a header alongside the SSE error body.
      markNonRetryableHeader(res, streamError)
      const reason = streamError ?? `${hooks.upstreamLabel} inference failed`
      await terminal.notify(state, 'failed', reason)
      await emitSse(res, 'error', {
        type: 'error',
        error: {
          type: resolveStreamErrorType(streamError),
          message: formatPublicMessage(hooks.upstreamLabel, streamError),
        },
      })
      return { kind: 'failed', reason, usage: usageSnapshot(state) }
    }

    await emitSse(res, 'message_start', {
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: echoModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: usageBlock(state, { output_tokens: 0 }),
      },
    })

    if (state.thinking) {
      const index = state.nextIndex++
      await startBlock(res, index, { type: 'thinking', thinking: '', signature: '' })
      await emitSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: state.thinking },
      })
      if (thinkingSignature) {
        await emitSse(res, 'content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'signature_delta', signature: thinkingSignature },
        })
      }
      await stopBlock(res, index)
    }

    const visibleText = allowedTools.length > 0 ? recovered.text : state.text
    if (visibleText) {
      const index = state.nextIndex++
      await startBlock(res, index, { type: 'text', text: '' })
      await emitSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: visibleText },
      })
      await stopBlock(res, index)
    }

    for (const tool of state.tools.values()) {
      const index = state.nextIndex++
      await startBlock(res, index, { type: 'tool_use', id: tool.id, name: tool.name, input: {} })
      await emitSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: tool.args || '{}' },
      })
      await stopBlock(res, index)
    }
    for (const tool of recovered.tools) {
      const index = state.nextIndex++
      await startBlock(res, index, { type: 'tool_use', id: tool.id, name: tool.name, input: {} })
      await emitSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) },
      })
      await stopBlock(res, index)
      state.recoveredToolCount++
    }

    await terminal.notify(state, 'completed')
    await emitSse(res, 'message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: state.tools.size + state.recoveredToolCount > 0 ? 'tool_use' : 'end_turn',
        stop_sequence: null,
      },
      usage: usageBlock(state),
    })
    await emitSse(res, 'message_stop', { type: 'message_stop' })
    return { kind: 'completed', upstreamModel: model, usage: usageSnapshot(state) }
  } catch (error) {
    await terminal.notifyCatch(state, error)
    await emitStreamFailureSse(res, hooks.upstreamLabel, error)
    throw error
  } finally {
    clearInterval(ping)
    if (!res.writableEnded) res.end()
  }
}

export async function runNonStreamingPipe(
  args: {
    upstream: Response
    model: string
    echoModel: string
    allowedTools: readonly ToolRecoveryDefinition[]
    res: ServerResponse
    terminal: TerminalSession
  },
  hooks: Pick<StreamingPipeHooks, 'upstreamLabel' | 'consumeFrames'>,
): Promise<CursorSandServeResult> {
  const { upstream, model, echoModel, allowedTools, res, terminal } = args
  const state = initialStreamState()
  const tools = new Map<number, ToolStreamState>()
  let error: string | null = null
  try {
    await hooks.consumeFrames(
      upstream,
      (frame) =>
        applyInferenceFrame(state, frame, {
          text: () => {},
          thinking: () => {},
          tool: (part) => {
            mergeToolPart(tools, part)
          },
          error: (message) => {
            error = message
          },
        }),
      (message) => {
        error = message
      },
    )
    if (error) {
      await terminal.notify(state, 'failed', error)
      res.statusCode = isCursorSandBoxError(error) ? 400 : 502
      res.setHeader('content-type', 'application/json')
      markNonRetryableHeader(res, error)
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: resolveStreamErrorType(error),
            message: formatPublicMessage(hooks.upstreamLabel, error),
          },
        }),
      )
      return { kind: 'rejected', status: res.statusCode, reason: error, written: true }
    }
    await terminal.notify(state, 'completed')
    const content: JsonObject[] = []
    const recovered = recoverXmlToolCalls(state.text, allowedTools)
    if (state.thinking) content.push({ type: 'thinking', thinking: state.thinking, signature: '' })
    if (recovered.text) content.push({ type: 'text', text: recovered.text })
    for (const tool of [...tools.values()].sort((a, b) => a.index - b.index)) {
      let input: unknown = {}
      try {
        input = tool.args ? JSON.parse(tool.args) : {}
      } catch {
        input = {}
      }
      content.push({ type: 'tool_use', id: tool.id, name: tool.name, input })
    }
    for (const tool of recovered.tools) {
      content.push({ type: 'tool_use', id: tool.id, name: tool.name, input: tool.input })
    }
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        id: `msg_${randomBytes(16).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        model: echoModel,
        content,
        stop_reason: tools.size + recovered.tools.length > 0 ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: usageBlock(state),
      }),
    )
    return { kind: 'completed', upstreamModel: model, usage: usageSnapshot(state) }
  } catch (err) {
    await terminal.notifyCatch(state, err)
    throw err
  }
}
