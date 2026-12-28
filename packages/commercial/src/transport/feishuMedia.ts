import { isRecord } from '@openclaude/kernel'
import { readBoundedMedia } from './boundedMedia.js'

const root = 'https://open.feishu.cn/open-apis/im/v1'

// A key is a path component, never a URL. In particular, dot segments must
// not normalize away the message ID to which the caller bound this resource.
function resourceId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value))
    throw new Error('Invalid Feishu resource identifier')
  return value
}

export function feishuMediaApi(token: string, signal: AbortSignal) {
  async function request(path: string, body?: FormData) {
    signal.throwIfAborted()
    return fetch(`${root}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal,
      redirect: 'error',
      body,
    })
  }
  async function json(response: Response) {
    const result: unknown = JSON.parse(
      (await readBoundedMedia(response, 512 * 1024)).toString('utf8'),
    )
    if (!isRecord(result) || result.code !== 0 || !isRecord(result.data))
      throw new Error('Feishu media request failed')
    return result.data
  }
  return {
    async download(id: string, key: string, image: boolean, limit: number) {
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError()
      const type = image ? 'image' : 'file'
      const response = await request(
        `/messages/${resourceId(id)}/resources/${resourceId(key)}?type=${type}`,
      )
      const bytes = await readBoundedMedia(response, limit)
      const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      // Avoid treating an API error as a binary resource. A user-supplied
      // JSON document with a content disposition remains a valid file.
      if (
        mime === 'application/json' &&
        !response.headers.has('content-disposition') &&
        bytes.length < 65536
      ) {
        let data: unknown
        try {
          data = JSON.parse(bytes.toString('utf8'))
        } catch {
          /* not an API envelope */
        }
        if (
          isRecord(data) &&
          typeof data.code === 'number' &&
          data.code !== 0 &&
          typeof data.msg === 'string'
        )
          throw new Error('Feishu resource unavailable')
      }
      return { bytes, mime }
    },
    async parent(id: string) {
      const data = await json(await request(`/messages/${resourceId(id)}?user_id_type=open_id`))
      if (!Array.isArray(data.items) || data.items.length !== 1 || !isRecord(data.items[0]))
        throw new Error('Feishu reply unavailable')
      return data.items[0]
    },
    async upload(form: FormData, image: boolean) {
      const data = await json(await request(image ? '/images' : '/files', form))
      return resourceId(image ? data.image_key : data.file_key)
    },
  }
}
