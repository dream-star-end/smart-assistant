type BailianVisionCompatResult = {
  body: Buffer
  promotedImageCount: number
}

/**
 * Alibaba Token Plan accepts Responses `input_image` content in a user message,
 * but ignores the Codex app-server shape that nests the same content inside a
 * `function_call_output.output` array. Keep the native tool result intact and
 * add the provider-supported companion message immediately after it.
 */
export function promoteBailianCodexVisionToolOutputs(body: Buffer): BailianVisionCompatResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return { body, promotedImageCount: 0 }
  }
  if (!parsed || typeof parsed !== 'object') return { body, promotedImageCount: 0 }
  const request = parsed as { input?: unknown }
  if (!Array.isArray(request.input)) return { body, promotedImageCount: 0 }

  const input: unknown[] = []
  let promotedImageCount = 0
  for (const item of request.input) {
    input.push(item)
    if (!item || typeof item !== 'object') continue
    const output = (item as { type?: unknown; output?: unknown }).output
    if ((item as { type?: unknown }).type !== 'function_call_output' || !Array.isArray(output)) continue
    const images = output.filter((part): part is Record<string, unknown> => (
      Boolean(part)
      && typeof part === 'object'
      && (part as { type?: unknown }).type === 'input_image'
      && typeof (part as { image_url?: unknown }).image_url === 'string'
      && ((part as { image_url: string }).image_url).startsWith('data:image/')
    ))
    if (images.length === 0) continue
    input.push({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: 'The image below is the result returned by the preceding image-view tool call.',
        },
        ...images,
      ],
    })
    promotedImageCount += images.length
  }
  if (promotedImageCount === 0) return { body, promotedImageCount: 0 }
  request.input = input
  return { body: Buffer.from(JSON.stringify(parsed)), promotedImageCount }
}
