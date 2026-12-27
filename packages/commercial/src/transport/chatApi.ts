export class InvalidBot extends Error {}
export function post(url: string, data: unknown, token?: string, form = false) {
  return requestChatJson(url, data, { token, form })
}

interface ChatJsonOptions {
  method?: 'POST' | 'PATCH' | 'PUT'
  token?: string
  dingTalkToken?: string
  signal?: AbortSignal
  form?: boolean
}

export async function requestChatJson(
  url: string,
  data: unknown,
  { method = 'POST', token, dingTalkToken, signal, form = false }: ChatJsonOptions = {},
) {
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(12000)
  const res = await fetch(url, {
    method,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(dingTalkToken ? { 'x-acs-dingtalk-access-token': dingTalkToken } : {}),
    },
    body: form
      ? new URLSearchParams(data as Record<string, string>).toString()
      : JSON.stringify(data),
  })
  if (res.status === 401 || res.status === 403) throw new InvalidBot()
  if (!res.ok && !(form && res.status === 400)) throw new Error('platform request failed')
  return (await res.json()) as Record<string, any>
}
export async function feishuBotId(auth: string) {
  const info = await fetch('https://open.feishu.cn/open-apis/bot/v3/info/', {
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
    headers: { Authorization: `Bearer ${auth}` },
  })
  const ownId = ((await info.json()) as { bot?: { open_id: string } }).bot?.open_id
  return ownId
}
