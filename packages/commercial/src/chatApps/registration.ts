import { createDecipheriv, randomBytes } from 'node:crypto'
import {
  fetchIlinkQrcode,
  pollIlinkQrcodeStatus,
  extractConfirmed,
} from '@openclaude/channel-wechat'
import { type Platform, type Bot, post } from './protocol.js'

// Client only sees an expiring scan URL. Keep QQ's AES key, Feishu device code
// and iLink poll token on this master and scoped to the active user's attempt.
export interface Scan {
  url: string
  poll: () => Promise<Bot | 'wait' | 'expired'>
  interval: number
}
const feishu = 'https://accounts.feishu.cn/oauth/v1/app/registration'
export async function begin(p: Platform): Promise<Scan> {
  if (p === 'wechat') {
    const q = await fetchIlinkQrcode()
    return {
      url: q.qrcode_img_content,
      interval: 1200,
      poll: async () => {
        const r = await pollIlinkQrcodeStatus(q.qrcode).catch((error: unknown) => {
          if (error instanceof Error && error.name === 'AbortError') return { status: 'wait' }
          throw error
        })
        const b = extractConfirmed(r)
        if (b) return { id: b.account_id, secret: b.bot_token }
        return ['expired', 'blocked', 'canceled', 'cancelled'].includes(r?.status)
          ? 'expired'
          : 'wait'
      },
    }
  }
  if (p === 'qq') {
    const key = randomBytes(32)
    const task = await post('https://q.qq.com/lite/create_bind_task', {
      key: key.toString('base64'),
    })
    const id = task.data?.task_id
    if (task.retcode !== 0 || !id) throw new Error('qq unavailable')
    const url =
      'https://q.qq.com/qqbot/openclaw/connect.html?task_id=' +
      encodeURIComponent(id) +
      '&source=clarvy&_wv=2'
    return {
      url,
      interval: 2500,
      poll: async () => {
        const result = await post('https://q.qq.com/lite/poll_bind_result', { task_id: id })
        const b = result.data
        if (result.retcode !== 0 || b?.status === 3) return 'expired'
        if (b?.status !== 2) return 'wait'
        const data = Buffer.from(b.bot_encrypt_secret, 'base64')
        const aes = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
        aes.setAuthTag(data.subarray(-16))
        const secret = Buffer.concat([aes.update(data.subarray(12, -16)), aes.final()]).toString(
          'utf8',
        )
        key.fill(0)
        return { id: String(b.bot_appid ?? ''), secret }
      },
    }
  }
  if (p !== 'feishu') throw new Error('manual registration')
  const q = await post(
    feishu,
    {
      action: 'begin',
      archetype: 'PersonalAgent',
      auth_method: 'client_secret',
      request_user_info: 'open_id',
    },
    undefined,
    true,
  )
  const url = new URL(q.verification_uri_complete)
  if (!q.device_code || url.origin !== 'https://open.feishu.cn')
    throw new Error('feishu unavailable')
  url.searchParams.set('source', 'clarvy')
  url.searchParams.set('name', '从简助手')
  url.searchParams.set('tp', 'sdk')
  const scan: Scan = {
    url: url.toString(),
    interval: Math.max(3000, (q.interval || 5) * 1000),
    poll: async () => {
      const r = await post(feishu, { action: 'poll', device_code: q.device_code }, undefined, true)
      if (r.client_id && r.client_secret) return { id: r.client_id, secret: r.client_secret }
      if (r.error === 'slow_down') scan.interval += 5000
      return r.error && !['authorization_pending', 'slow_down'].includes(r.error)
        ? 'expired'
        : 'wait'
    },
  }
  return scan
}
