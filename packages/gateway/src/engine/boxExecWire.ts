// Connect frame contract. Deliberately does not import the CLI, runner or
// gateway package. The strict reader accepts exactly one event per record.
export interface BoxCcExecRequest {
  command: string
  args: string[]
  cwd: string
  environment: Record<string, string>
}

export interface ExecFrame {
  kind: 'stdout' | 'stderr' | 'exit' | 'end'
  data?: string
  code?: number
}

const own = (value: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

function parseExecEvent(record: Record<string, unknown>): ExecFrame {
  for (const [camel, snake] of [
    ['stdoutEvent', 'stdout_event'], ['stderrEvent', 'stderr_event'], ['exitEvent', 'exit_event'],
  ]) {
    if (own(record, camel) && own(record, snake)) throw new Error('BOX_EXEC_FRAME_ALIAS_CONFLICT')
  }
  const stdout = record.stdoutEvent ?? record.stdout_event
  const stderr = record.stderrEvent ?? record.stderr_event
  const exit = record.exitEvent ?? record.exit_event
  const variants = Number(stdout !== undefined) + Number(stderr !== undefined) + Number(exit !== undefined)
  if (variants !== 1) throw new Error('BOX_EXEC_FRAME_VARIANT_INVALID')
  if (stdout !== undefined || stderr !== undefined) {
    const value = stdout ?? stderr
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof (value as { data?: unknown }).data !== 'string') {
      throw new Error('BOX_EXEC_FRAME_DATA_INVALID')
    }
    return {
      kind: stdout !== undefined ? 'stdout' : 'stderr',
      data: (value as { data: string }).data,
    }
  }
  return parseExitEvent(exit)
}

function parseExitEvent(exit: unknown): ExecFrame {
  if (!exit || typeof exit !== 'object' || Array.isArray(exit)) {
    throw new Error('BOX_EXEC_FRAME_EXIT_INVALID')
  }
  if (own(exit as Record<string, unknown>, 'exitCode')
    && own(exit as Record<string, unknown>, 'exit_code')) {
    throw new Error('BOX_EXEC_FRAME_ALIAS_CONFLICT')
  }
  const code = (exit as { exitCode?: unknown; exit_code?: unknown }).exitCode
    ?? (exit as { exit_code?: unknown }).exit_code
  // Proto3 JSON omits scalar defaults: the real Box emits exitEvent:{}
  // for a successful exit 0. A non-empty object without a numeric code
  // is not that canonical default and must not be treated as success.
  const normalizedCode = code === undefined && Object.keys(exit).length === 0 ? 0 : code
  if (!Number.isSafeInteger(normalizedCode) || Number(normalizedCode) < 0 || Number(normalizedCode) > 255) {
    throw new Error('BOX_EXEC_FRAME_EXIT_INVALID')
  }
  return { kind: 'exit', code: normalizedCode as number }
}

/** Strict decoder for paid Box model API traffic. The older CLI bridge keeps
 * its permissive parser for compatibility; this variant never silently drops
 * a malformed frame and then treats a later exit=0 as a complete response.
 */
export function parseExecFramesStrict(buffer: Buffer): { events: ExecFrame[]; rest: Buffer } {
  const events: ExecFrame[] = []
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  let offset = 0
  while (offset + 5 <= buffer.length) {
    const flag = buffer[offset]
    const length = buffer.readUInt32BE(offset + 1)
    if (length < 2 || length > 8 * 1024 * 1024) throw new Error('BOX_EXEC_FRAME_LENGTH_INVALID')
    if (offset + 5 + length > buffer.length) break
    let record: Record<string, unknown>
    try {
      const value: unknown = JSON.parse(utf8.decode(buffer.subarray(offset + 5, offset + 5 + length)))
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid')
      record = value as Record<string, unknown>
    } catch { throw new Error('BOX_EXEC_FRAME_JSON_INVALID') }
    offset += 5 + length
    if (flag === 2) {
      // Connect streaming end envelope. The real Box currently emits `{}`;
      // error/metadata variants must be explicitly understood before use.
      if (Object.keys(record).length !== 0) throw new Error('BOX_EXEC_END_INVALID')
      events.push({ kind: 'end' })
      continue
    }
    if (flag !== 0) throw new Error('BOX_EXEC_FRAME_FLAGS_INVALID')
    events.push(parseExecEvent(record))
  }
  return { events, rest: buffer.subarray(offset) }
}

export function encodeExecRequest(body: BoxCcExecRequest): Buffer {
  const payload = Buffer.from(JSON.stringify(body))
  const out = Buffer.alloc(5 + payload.length)
  out[0] = 0
  out.writeUInt32BE(payload.length, 1)
  payload.copy(out, 5)
  return out
}
