import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createLimitRegistry } from '@openclaude/kernel'
import type { Readable } from 'node:stream'

const limits = createLimitRegistry()
limits.register({
  id: 'gateway.remote_controller.buffer_bytes', domain: 'gateway.remote_controller',
  tier: 'L1_protocol', unit: 'bytes', owner: 'gateway', value: 32 * 1024 * 1024,
  rationale: 'Bound undecoded control frames before parsing, independently of the stricter commissioning cap.',
  onHit: 'fail_loud', tunable: false,
})
const MAX_BUFFER_BYTES = limits.resolve('gateway.remote_controller.buffer_bytes')

export function readJsonLines<T>(
  child: ChildProcessWithoutNullStreams,
  handle: (frame: T) => void,
  fail: (error: Error) => void,
): void {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  child.stderr.resume()
  child.stdout.on('data', (chunk: Buffer) => {
    try {
      buffer += decoder.decode(chunk, { stream: true })
      if (Buffer.byteLength(buffer, 'utf8') > MAX_BUFFER_BYTES) throw new Error('REMOTE_HOST_FRAME_OVERFLOW')
      let split: number
      while ((split = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, split)
        buffer = buffer.slice(split + 1)
        if (line.length === 0) throw new Error('REMOTE_HOST_EMPTY_FRAME')
        handle(JSON.parse(line))
      }
    } catch (err) {
      fail(err instanceof Error ? err : new Error('REMOTE_HOST_FRAME_INVALID'))
    }
  })
  child.once('error', fail)
  child.once('close', () => {
    try {
      if (buffer || decoder.decode()) fail(new Error('REMOTE_HOST_FRAME_TRUNCATED'))
    } catch {
      fail(new Error('REMOTE_HOST_FRAME_TRUNCATED'))
    }
  })
}

// Commissioning is a distinct protocol: terminal EOF is an error and a
// complete frame (even at a line boundary) does not allow the peer to close.
export function commissioningLines(
  stream: Readable,
  accept: (value: any) => void,
  failure: (error: Error) => void,
): void {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let closed = false
  function fail(error: unknown) {
    if (closed) return
    closed = true
    failure(error instanceof Error ? error : new Error('COMMISSION_WIRE_INVALID'))
  }
  stream.on('data', (chunk: Buffer) => {
    if (closed) return
    try {
      buffer += decoder.decode(chunk, { stream: true })
      if (Buffer.byteLength(buffer) > 3 * 1024 * 1024) throw new Error('COMMISSION_WIRE_LIMIT')
      let at: number
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        accept(JSON.parse(line))
      }
    } catch (err) {
      fail(err)
    }
  })
  stream.once('error', fail)
  stream.once('end', () => fail(new Error('COMMISSION_WIRE_EOF')))
}
