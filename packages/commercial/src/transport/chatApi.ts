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
export async function feishuBotId(auth: string) {
  const info = await fetch('https://open.feishu.cn/open-apis/bot/v3/info/', {
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + auth },
  })
  const ownId = ((await info.json()) as { bot?: { open_id: string } }).bot?.open_id
  return ownId
}
