import { InvalidBot, requestChatJson } from './chatApi.js'

const api = 'https://api.dingtalk.com/v1.0/'
type Endpoint =
  | 'card/ai/instances/createAndDeliver'
  | 'card/ai/instances/update'
  | 'robot/messageFiles/download'
  | 'robot/oToMessages/batchSend'
  | 'robot/groupMessages/send'

// This client and its short-lived token belong to one connection only.
export function dingClient(bot: { id: string; secret: string }) {
  let token = ''
  let expires = 0
  async function access(signal: AbortSignal) {
    signal.throwIfAborted()
    if (token && Date.now() < expires) return token
    const auth = await requestChatJson(
      `${api}oauth2/accessToken`,
      { appKey: bot.id, appSecret: bot.secret },
      { signal },
    )
    if (typeof auth.accessToken !== 'string' || !auth.accessToken) throw new InvalidBot()
    token = auth.accessToken
    expires = Number.isFinite(auth.expireIn) ? Date.now() + (auth.expireIn - 60) * 1000 : 0
    return token
  }

  async function request(endpoint: Endpoint, payload: object, signal: AbortSignal) {
    const current = await access(signal)
    try {
      return await requestChatJson(`${api}${endpoint}`, payload, {
        method: endpoint === 'card/ai/instances/update' ? 'PUT' : 'POST',
        dingTalkToken: current,
        signal,
      })
    } catch (error) {
      if (error instanceof InvalidBot && token === current) token = ''
      throw error
    }
  }

  async function upload(
    kind: 'image' | 'file' | 'voice' | 'video',
    file: { content: Buffer; filename: string; mimeType: string },
    signal: AbortSignal,
  ) {
    const current = await access(signal)
    signal.throwIfAborted()
    const form = new FormData()
    form.set(
      'media',
      new Blob([new Uint8Array(file.content)], { type: file.mimeType }),
      file.filename,
    )
    // The legacy upload endpoint requires a query token. Do not forward errors
    // containing its URL, follow redirects, or reuse the token at the CDN.
    const query = new URLSearchParams({ access_token: current, type: kind })
    try {
      const res = await fetch(`https://oapi.dingtalk.com/media/upload?${query}`, {
        method: 'POST',
        body: form,
        signal,
        redirect: 'error',
      })
      if (!res.ok) {
        await res.body?.cancel()
        throw new Error('upload rejected')
      }
      const ack = (await res.json()) as { media_id?: string; errcode?: number }
      if (ack.errcode !== 0 || !ack.media_id || typeof ack.media_id !== 'string')
        throw new Error('missing media ID')
      return ack.media_id
    } catch {
      if (token === current) token = ''
      throw new Error('DingTalk media upload failed')
    }
  }
  return { request, upload }
}
