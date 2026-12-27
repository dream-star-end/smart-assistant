import type { Dispatcher } from 'undici'

// Keep the outbox retry and truncation rules out of the wire protocol.
export function postTelegramAlert(url: string, chatId: string, text: string, signal: AbortSignal) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    signal,
  })
}

export function postWecomAlert(
  url: string, content: string, signal: AbortSignal, dispatcher?: Dispatcher, injected?: typeof fetch,
) {
  const request: RequestInit & { dispatcher?: Dispatcher } = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }),
    signal,
    ...(dispatcher ? { dispatcher } : {}),
  }
  return injected ? injected(url, request) : fetch(url, request)
}

// Legacy sender uses Markdown, unlike the outbox's plain-text request.
export function postLegacyTelegramAlert(url: string, chatId: string, text: string) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown', disable_web_page_preview: true }),
  })
}
