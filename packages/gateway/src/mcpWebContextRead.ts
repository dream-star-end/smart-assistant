/** The MCP parser must never consume a blocked or failed response. Both
 * acquisition paths use their existing pinned transport and absolute deadline. */
import {
  DEFAULT_WEB_CONTEXT_TIMEOUT_MS,
  fetchWebContextUrl,
  type WebContextFetchResult,
  type WebContextSsrfProxyOptions,
} from './webContextSafety.js'
import { detectBlockedContent } from './webContextBlockDetect.js'
import { renderWebContextUrlWithBrowser, type WebContextBrowserRenderResult } from './webContextBrowser.js'

interface ReadBudget {
  deadlineMs: number
  maxEncodedBytes: number
  maxDecodedBytes: number
  proxyOptions?: WebContextSsrfProxyOptions
}

type Page<T> = { response: T } | { failure: Record<string, unknown> }

function classify<T extends WebContextBrowserRenderResult | WebContextFetchResult>(
  url: string,
  response: T,
  mode: 'auto' | 'browser' | 'static',
  via: 'browser' | 'static',
  reason?: string,
): Page<T> {
  const blocked = detectBlockedContent(response.status, response.body)
  if (!blocked && response.status >= 200 && response.status < 300) return { response }
  return {
    failure: {
      ok: false,
      ...(blocked ? { blocked: true, blocked_reason: blocked } : { error: `HTTP ${response.status}` }),
      url,
      final_url: response.finalUrl,
      http_status: response.status,
      ...(blocked ? { content_type: response.contentType } : {}),
      mode,
      rendered_via: via,
      ...(reason ? { fallback_reason: reason } : {}),
    },
  }
}

export async function readStaticPage(url: string, options: ReadBudget & { mode: 'auto' | 'static' }) {
  const { deadlineMs, maxEncodedBytes, maxDecodedBytes, proxyOptions } = options
  const response = await fetchWebContextUrl(url, {
    timeoutMs: Math.max(1_000, Math.min(deadlineMs - Date.now(), DEFAULT_WEB_CONTEXT_TIMEOUT_MS)),
    deadlineMs,
    maxEncodedBytes,
    maxDecodedBytes,
    ...(proxyOptions?.lookup ? { lookup: proxyOptions.lookup } : {}),
    ...(proxyOptions?.connectSocket ? { connectSocket: proxyOptions.connectSocket } : {}),
  })
  return classify(url, response, options.mode, 'static')
}

export async function readRenderedPage(
  url: string,
  options: ReadBudget & { mode: 'auto' | 'browser'; onBrowserPid?: (pid: number) => void; fallbackReason?: string },
) {
  const response = await renderWebContextUrlWithBrowser(url, {
    timeoutMs: Math.max(1_000, options.deadlineMs - Date.now()),
    deadlineMs: options.deadlineMs,
    maxEncodedBytes: options.maxEncodedBytes,
    maxDecodedBytes: options.maxDecodedBytes,
    proxyOptions: options.proxyOptions,
    onBrowserPid: options.onBrowserPid,
  })
  return classify(url, response, options.mode, 'browser', options.fallbackReason)
}
