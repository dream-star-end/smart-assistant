/**
 * Ephemeral 127.0.0.1 loopback HTTP callback server for Native Browser OAuth PKCE (RFC 8252).
 *
 * Security invariants:
 *   - Always binds exclusively to `127.0.0.1` on an OS-assigned ephemeral port (`0`).
 *   - Accepts ONLY `GET /auth/callback` with bounded `(code, state)` or `(error, state)`.
 *   - Auto-closes immediately after a single valid callback OR after `timeoutMs` (default 5 min).
 *   - Never reflects untrusted query parameters into HTML (static self-contained pages only).
 */
import http from 'node:http'

export const DEFAULT_LOOPBACK_TIMEOUT_MS = 5 * 60 * 1000
const LOOPBACK_HOST = '127.0.0.1'
const CALLBACK_PATH = '/auth/callback'
const AUTH_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/
const AUTH_STATE_PATTERN = /^nat_[0-9a-f]{32}$/
const AUTH_ERROR_PATTERN = /^[a-z_]{1,48}$/
const MAX_PROFILE_HINT_LENGTH = 256
const MAX_REQUEST_URL_LENGTH = 4096
// biome-ignore lint/suspicious/noControlCharactersInRegex: URL validation intentionally rejects ASCII controls.
const URL_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

const SECURITY_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
  connection: 'close',
})

const SUCCESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>从简桌面端 · 授权成功</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #faf9f6;
        --card: #ffffff;
        --text: #18181b;
        --muted: #5c5a54;
        --border: rgba(28, 25, 23, 0.1);
        --accent: #156e42;
        --accent-soft: rgba(21, 110, 66, 0.12);
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #141416;
          --card: #1b1b1f;
          --text: #f2f0ec;
          --muted: #9e9b95;
          --border: rgba(242, 240, 236, 0.12);
          --accent: #42c282;
          --accent-soft: rgba(66, 194, 130, 0.14);
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 24px;
        background: var(--bg);
        color: var(--text);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
      }
      main {
        width: min(420px, 100%);
        padding: 32px 28px;
        border-radius: 18px;
        border: 1px solid var(--border);
        background: var(--card);
        text-align: center;
        box-shadow: 0 14px 36px -8px rgba(0, 0, 0, 0.12);
      }
      .badge {
        width: 48px;
        height: 48px;
        margin: 0 auto 16px;
        border-radius: 999px;
        display: grid;
        place-items: center;
        background: var(--accent-soft);
        color: var(--accent);
        font-size: 24px;
        font-weight: 700;
      }
      h1 {
        margin: 0 0 10px;
        font-size: 19px;
        font-weight: 650;
        letter-spacing: -0.01em;
      }
      p {
        margin: 0;
        font-size: 14px;
        line-height: 1.6;
        color: var(--muted);
      }
    </style>
  </head>
  <body>
    <main>
      <div class="badge" aria-hidden="true">✓</div>
      <h1>已授权登录从简桌面端</h1>
      <p>已授权登录从简桌面端，可关闭此标签页并返回应用继续使用。</p>
    </main>
  </body>
</html>`

const ERROR_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>从简桌面端 · 授权未完成</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #faf9f6;
        --card: #ffffff;
        --text: #18181b;
        --muted: #5c5a54;
        --border: rgba(28, 25, 23, 0.1);
        --danger: #b4232c;
        --danger-soft: rgba(180, 35, 44, 0.12);
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #141416;
          --card: #1b1b1f;
          --text: #f2f0ec;
          --muted: #9e9b95;
          --border: rgba(242, 240, 236, 0.12);
          --danger: #f06e75;
          --danger-soft: rgba(240, 110, 117, 0.14);
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 24px;
        background: var(--bg);
        color: var(--text);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
      }
      main {
        width: min(420px, 100%);
        padding: 32px 28px;
        border-radius: 18px;
        border: 1px solid var(--border);
        background: var(--card);
        text-align: center;
        box-shadow: 0 14px 36px -8px rgba(0, 0, 0, 0.12);
      }
      .badge {
        width: 48px;
        height: 48px;
        margin: 0 auto 16px;
        border-radius: 999px;
        display: grid;
        place-items: center;
        background: var(--danger-soft);
        color: var(--danger);
        font-size: 24px;
        font-weight: 700;
      }
      h1 {
        margin: 0 0 10px;
        font-size: 19px;
        font-weight: 650;
      }
      p {
        margin: 0;
        font-size: 14px;
        line-height: 1.6;
        color: var(--muted);
      }
    </style>
  </head>
  <body>
    <main>
      <div class="badge" aria-hidden="true">!</div>
      <h1>桌面端授权未完成</h1>
      <p>授权已取消或发生错误，可关闭此标签页并在从简桌面端重新发起登录。</p>
    </main>
  </body>
</html>`

/**
 * Strict RFC 8252 loopback callback URI check:
 *   `http://127.0.0.1:<1024..65535>/auth/callback` (no credentials, query, or hash).
 */
export function isLoopbackOAuthRedirectUri(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false
  if (URL_CONTROL_CHARACTERS.test(value)) return false
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  if (parsed.hostname !== LOOPBACK_HOST) return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.pathname !== CALLBACK_PATH) return false
  if (parsed.search !== '' || parsed.hash !== '') return false
  if (!/^[1-9]\d{3,4}$/.test(parsed.port)) return false
  const portNum = Number.parseInt(parsed.port, 10)
  return Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535
}

function sendText(res, statusCode, body, extraHeaders = {}) {
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'content-type': 'text/plain; charset=utf-8',
    ...extraHeaders,
  })
  res.end(body)
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'content-type': 'text/html; charset=utf-8',
  })
  res.end(html)
}

function parseCallbackQuery(searchParams, expectedState) {
  const keys = [...searchParams.keys()]
  const uniqueKeys = new Set(keys)
  if (uniqueKeys.size !== keys.length) return null

  const state = searchParams.get('state')
  if (typeof state !== 'string' || !AUTH_STATE_PATTERN.test(state)) return null
  if (expectedState && state !== expectedState) return null

  const hasCode = uniqueKeys.has('code')
  const hasError = uniqueKeys.has('error')
  if (hasCode === hasError) return null

  const allowedKeys = hasError
    ? new Set(['error', 'state', 'profile_hint'])
    : new Set(['code', 'state', 'profile_hint'])
  for (const key of uniqueKeys) {
    if (!allowedKeys.has(key)) return null
  }

  let profileHint
  if (uniqueKeys.has('profile_hint')) {
    const rawHint = searchParams.get('profile_hint')
    if (
      typeof rawHint !== 'string' ||
      rawHint.length === 0 ||
      rawHint.length > MAX_PROFILE_HINT_LENGTH ||
      URL_CONTROL_CHARACTERS.test(rawHint)
    ) {
      return null
    }
    profileHint = rawHint
  }

  if (hasError) {
    const error = searchParams.get('error')
    if (typeof error !== 'string' || !AUTH_ERROR_PATTERN.test(error)) return null
    return {
      kind: 'error',
      state,
      error,
      ...(profileHint ? { profileHint } : {}),
    }
  }

  const code = searchParams.get('code')
  if (typeof code !== 'string' || !AUTH_CODE_PATTERN.test(code)) return null
  return {
    kind: 'code',
    state,
    code,
    ...(profileHint ? { profileHint } : {}),
  }
}

/**
 * Start an ephemeral 127.0.0.1:0 loopback callback server for a single Native OAuth flow.
 * Closes automatically after the first valid callback or `timeoutMs` (default 5 minutes).
 */
export async function startOAuthLoopbackServer({
  timeoutMs = DEFAULT_LOOPBACK_TIMEOUT_MS,
  expectedState,
  onCallback,
  onTimeout,
  onFocusWindow,
} = {}) {
  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_LOOPBACK_TIMEOUT_MS

  let closed = false
  let settled = false
  let closePromise = null
  let timer = null

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET') {
      sendText(res, 405, 'Method Not Allowed', { allow: 'GET' })
      return
    }

    const rawUrl = typeof req.url === 'string' ? req.url : ''
    if (rawUrl.length === 0 || rawUrl.length > MAX_REQUEST_URL_LENGTH || URL_CONTROL_CHARACTERS.test(rawUrl)) {
      sendText(res, 400, 'Bad Request')
      return
    }

    let parsedUrl
    try {
      parsedUrl = new URL(rawUrl, `http://${LOOPBACK_HOST}`)
    } catch {
      sendText(res, 400, 'Bad Request')
      return
    }

    if (parsedUrl.pathname !== CALLBACK_PATH) {
      sendText(res, 404, 'Not Found')
      return
    }

    if (settled) {
      sendText(res, 410, 'Callback already processed')
      return
    }

    const callbackPayload = parseCallbackQuery(parsedUrl.searchParams, expectedState)
    if (!callbackPayload) {
      sendText(res, 400, 'Invalid callback parameters')
      return
    }

    settled = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }

    const html = callbackPayload.kind === 'code' ? SUCCESS_HTML : ERROR_HTML
    res.once('finish', () => {
      server.closeIdleConnections?.()
    })
    sendHtml(res, 200, html)

    // Immediately stop accepting new connections; active response finishes cleanly.
    void close()

    try {
      onFocusWindow?.()
    } catch {
      /* window focus is best-effort */
    }
    if (typeof onCallback === 'function') {
      Promise.resolve(onCallback(callbackPayload)).catch(() => {
        /* caller handles auth errors via onAuthError */
      })
    }
  })

  function close() {
    if (closePromise) return closePromise
    closed = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    closePromise = new Promise((resolve) => {
      try {
        server.close(() => resolve())
        server.closeIdleConnections?.()
      } catch {
        resolve()
      }
    })
    return closePromise
  }

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, LOOPBACK_HOST)
  })

  const address = server.address()
  const port = address && typeof address === 'object' ? address.port : 0
  const redirectUri = `http://${LOOPBACK_HOST}:${port}${CALLBACK_PATH}`
  if (!isLoopbackOAuthRedirectUri(redirectUri)) {
    await close()
    throw new Error('Failed to bind ephemeral loopback OAuth port')
  }

  timer = setTimeout(() => {
    timer = null
    if (settled || closed) return
    settled = true
    void close().then(() => {
      try {
        onTimeout?.()
      } catch {
        /* ignore timeout observer errors */
      }
    })
  }, effectiveTimeoutMs)
  timer.unref?.()

  return {
    port,
    redirectUri,
    close,
    isClosed: () => closed,
  }
}
