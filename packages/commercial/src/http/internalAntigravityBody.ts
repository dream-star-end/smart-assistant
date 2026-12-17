import type { IncomingMessage } from 'node:http'

export class AntigravityBodyTooLargeError extends Error {}

// A terminal read can precede Node's queued ECONNRESET (aborted -> error -> close).
// Keep only this stateless guard, never a closure retaining the body buffers.
function ignoreLateBodyError(): void {}

export function readLimited(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Identity/route lookup is asynchronous: the stream may have closed before
    // any reader was attached, so waiting for another terminal event would hang.
    if (req.destroyed || req.aborted) {
      req.on('error', ignoreLateBodyError)
      reject(new Error('request body already closed'))
      return
    }
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const settle = (err?: Error): void => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('aborted', onAborted)
      req.off('close', onClose)
      req.off('error', onError)
      req.on('error', ignoreLateBodyError)
      const body = err ? undefined : Buffer.concat(chunks, total)
      chunks.length = 0
      if (err) {
        // Stop buffering immediately. Do not destroy the socket or await drain:
        // the handler must get its 413 onto the wire before Connection: close.
        req.pause()
        reject(err)
      } else resolve(body!)
    }
    const onData = (chunk: Buffer): void => {
      total += chunk.length
      if (total > maxBytes) {
        settle(new AntigravityBodyTooLargeError('body too large'))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = (): void => settle()
    const onError = (err: Error): void => settle(err)
    const onAborted = (): void => settle(new Error('request body aborted'))
    const onClose = (): void => {
      if (!req.complete) settle(new Error('request body incomplete'))
    }
    req.once('end', onEnd)
    req.once('aborted', onAborted)
    req.once('close', onClose)
    req.once('error', onError)
    req.on('data', onData)
  })
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

/**
 * Incremental SSE scanner: keeps the last `usageMetadata` seen. Cloud Code
 * wraps each event as `{"response": {..., "usageMetadata": {...}}}`; the last
 * one of a stream carries the call's final counts.
 */
export class AntigravityUsageTap {
  private pending = ''
  private truncated = false
  private noticeText = ''
  private normalResult = false

  /** Hold only a possible upstream retirement banner, never a normal answer. */
  get mayBeRetirementNotice(): boolean {
    if (this.normalResult) return false
    const text = this.noticeText.trimStart()
    return ['Sonnet 4.6', 'Opus 4.6', 'Sonnet 5.5', 'Opus 5.5'].some((name) => {
      const lead = `Claude ${name} is no longer available. Please switch to Claude `
      return lead.startsWith(text) || text.startsWith(lead)
    })
  }

  get retired(): boolean {
    return (
      !this.normalResult &&
      /^Claude (?:Sonnet|Opus) [0-9.]+ is no longer available\. Please switch to Claude (?:Sonnet|Opus) [0-9.]+\.$/.test(
        this.noticeText.trim(),
      )
    )
  }
  usage: { prompt: number; candidates: number; thoughts: number; cached: number } | null = null

  /** `sse` for streamGenerateContent, `json` for one generateContent response body. */
  constructor(private readonly mode: 'sse' | 'json' = 'sse') {}

  push(chunk: Buffer | string): void {
    this.pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (this.mode === 'json') {
      // Keep the tail: usageMetadata is the last field of the response.
      if (this.pending.length > 16 * 1024 * 1024) {
        this.pending = this.pending.slice(-1024 * 1024)
        this.truncated = true
      }
      return
    }
    let nl: number
    while ((nl = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, nl).trim()
      this.pending = this.pending.slice(nl + 1)
      this.scanLine(line)
    }
    if (this.pending.length > 4 * 1024 * 1024) this.pending = ''
  }

  end(): void {
    if (this.mode === 'json') {
      const body = this.pending.trim()
      this.pending = ''
      if (!this.truncated) {
        this.scanPayload(body)
        if (this.usage) return
      }
      const all = [...body.matchAll(/"usageMetadata"\s*:\s*(\{[^{}]*\})/g)]
      const last = all.at(-1)?.[1]
      if (last) this.scanPayload(`{"usageMetadata":${last}}`)
      return
    }
    this.scanLine(this.pending.trim())
    this.pending = ''
  }

  private scanLine(line: string): void {
    if (!line.startsWith('data:')) return
    this.scanPayload(line.slice(5).trim())
  }

  private scanPayload(payload: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    const outer = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
    const inner =
      outer?.response && typeof outer.response === 'object'
        ? (outer.response as Record<string, unknown>)
        : outer
    const candidates = inner?.candidates
    if (Array.isArray(candidates)) {
      for (const candidate of candidates) {
        if (!candidate || typeof candidate !== 'object') continue
        if (candidate.finishReason) this.normalResult = true
        const parts = candidate.content?.parts
        if (!Array.isArray(parts)) continue
        for (const part of parts) {
          if (part.thought || part.functionCall || part.inlineData) this.normalResult = true
          if (typeof part.text === 'string' && !part.thought) {
            this.noticeText += part.text
            if (this.noticeText.length > 512) {
              this.normalResult = true
              this.noticeText = this.noticeText.slice(0, 512)
            }
          }
        }
      }
    }
    const meta = inner?.usageMetadata
    if (!meta || typeof meta !== 'object') return
    const m = meta as Record<string, unknown>
    this.usage = {
      prompt: count(m.promptTokenCount),
      candidates: count(m.candidatesTokenCount),
      thoughts: count(m.thoughtsTokenCount),
      cached: count(m.cachedContentTokenCount),
    }
  }
}
