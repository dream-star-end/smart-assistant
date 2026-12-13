import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

export const platforms = ['wechat', 'qq', 'wecom', 'feishu', 'dingtalk'] as const
export type Platform = (typeof platforms)[number]
export const labels: Record<Platform, string> = {
  wechat: '微信',
  qq: 'QQ',
  wecom: '企业微信',
  feishu: '飞书',
  dingtalk: '钉钉',
}
export interface Bot {
  id: string
  secret: string
  sender?: string
  challenge?: string
  cursor?: string
  dmToken?: string
  qqReminders?: boolean
}
export type State = 'connecting' | 'online' | 'retrying' | 'failed'
export interface Incoming {
  sender: string
  id: string
  text: string
  group?: string
  dmToken?: string
  reply: (text: string) => Promise<void>
}
export interface Channel {
  bot: Bot
  signal: AbortSignal
  state: (state: State) => void
  notify: (fn: (text: string) => Promise<void>) => void
  deliver: (message: Incoming) => Promise<void>
  cursor: (value: string) => Promise<void>
}
export type Adapter = (c: Channel) => Promise<void>
export const hash = (v: string) => createHash('sha256').update(v).digest('hex')
export class InvalidBot extends Error {}
export async function post(url: string, data: unknown, token?: string, form = false) {
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
    headers: {
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      Accept: 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: form
      ? new URLSearchParams(data as Record<string, string>).toString()
      : JSON.stringify(data),
  })
  if (res.status === 401 || res.status === 403) throw new InvalidBot()
  if (!res.ok && !(form && res.status === 400)) throw new Error('platform request failed')
  return (await res.json()) as Record<string, any>
}
export async function supervise(run: Adapter, channel: Channel) {
  let failures = 0
  while (!channel.signal.aborted) {
    const at = Date.now()
    try {
      channel.state('connecting')
      await run(channel)
    } catch (e) {
      if (channel.signal.aborted) return
      if (e instanceof InvalidBot) {
        channel.state('failed')
        return
      }
    }
    if (channel.signal.aborted) return
    if (Date.now() - at > 90000) failures = 0
    channel.state('retrying')
    await sleep(Math.min(120000, 2000 * 2 ** Math.min(failures++, 6)), undefined, {
      signal: channel.signal,
    }).catch(() => {})
  }
}
