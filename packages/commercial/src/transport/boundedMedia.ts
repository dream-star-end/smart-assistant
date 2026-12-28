// Only complete nonempty bodies; enforce the budget on actual decoded bytes
// even if Content-Length was omitted or understated. Stop reading on overflow.
export async function readBoundedMedia(response: Response, limit: number): Promise<Buffer> {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    await response.body?.cancel().catch(() => {})
    throw new RangeError()
  }
  if (response.status !== 200 || !response.body || response.redirected) {
    await response.body?.cancel().catch(() => {})
    throw new Error('Media unavailable')
  }
  const reader = response.body.getReader()
  let size = 0
  const chunks: Uint8Array[] = []
  try {
    if (Number(response.headers.get('content-length')) > limit) throw new RangeError()
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new RangeError()
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  if (!size) throw new Error('Empty media')
  return Buffer.concat(chunks, size)
}
