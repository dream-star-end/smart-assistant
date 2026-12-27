/**
 * Loopback HTTP Remote-Relay transport helpers for desktop `remote-driver-v4` lanes.
 *
 * Activated ONLY when `OPENCLAUDE_REMOTE_RELAY_URL` is set to a valid loopback URL
 * (`http://127.0.0.1:<port>[/prefix]`). Unset env keeps Linux Docker AF_UNIX `relay.sock`
 * and root-owned local JSON reads 100% untouched.
 */
import type { RequestOptions } from 'node:http'
import { requestRelay } from '../transport/relayHttp.js'
import { parseAuthorityKeyring, type AuthorityKeyring } from '@openclaude/protocol'
import { assertRemotePoolBinding, remotePoolNeed, type RemotePoolBinding } from './types.js'

const LANE_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const CONTROL_PATH_RE = /^\/[A-Za-z0-9/_-]{1,128}$/
const MAX_BINDING_RESPONSE_BYTES = 128 * 1024
const DEFAULT_BINDING_TIMEOUT_MS = 30_000

export const REMOTE_RELAY_URL_ENV = 'OPENCLAUDE_REMOTE_RELAY_URL'
export const REMOTE_LOCAL_BRIDGE_HEADER = 'x-openclaude-local-bridge'
export const REMOTE_LOCAL_BRIDGE_TOKEN_ENV = 'OPENCLAUDE_LOCAL_BRIDGE_TOKEN'

export interface RemotePoolHttpTarget {
  readonly kind: 'http'
  readonly baseUrl: string
  readonly operationId: string
  readonly bridgeToken?: string
}

export type RemotePoolTransportTarget = string | RemotePoolHttpTarget

export interface RemoteRelayHttpConfig {
  readonly baseUrl: string
  readonly bridgeToken?: string
}

export interface ParsedRemoteRelayBaseUrl {
  readonly baseUrl: string
  readonly hostname: '127.0.0.1'
  readonly port: number
  readonly basePath: string
}

export function isRemotePoolHttpTarget(
  target: RemotePoolTransportTarget,
): target is RemotePoolHttpTarget {
  return typeof target === 'object' && target !== null && target.kind === 'http'
}

/**
 * Strictly validates that `raw` is a loopback HTTP URL (`http://127.0.0.1:<port>[/path]`)
 * with no credentials, query string, fragment, or path traversal segments.
 */
export function parseRemoteRelayHttpBaseUrl(raw: string | undefined): ParsedRemoteRelayBaseUrl | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  if (
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    /%2e%2e/i.test(trimmed)
  ) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:') return null
  if (parsed.hostname !== '127.0.0.1') return null
  if (parsed.username || parsed.password) return null
  if (parsed.search || parsed.hash) return null
  if (!/^[1-9][0-9]{0,4}$/.test(parsed.port)) return null
  const port = Number.parseInt(parsed.port, 10)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null
  const rawPath = parsed.pathname.replace(/\/+$/, '')
  if (rawPath.includes('..') || rawPath.includes('\\') || rawPath.includes('\0')) return null
  const basePath = rawPath === '/' ? '' : rawPath
  return {
    baseUrl: `http://127.0.0.1:${port}${basePath}`,
    hostname: '127.0.0.1',
    port,
    basePath,
  }
}

/**
 * Resolves HTTP remote-relay config from an explicit `env` map.
 * - Unset / empty `OPENCLAUDE_REMOTE_RELAY_URL` → `null` (AF_UNIX mode unchanged).
 * - Non-empty but malformed / non-loopback URL → fails closed (`REMOTE_RELAY_URL_INVALID`).
 */
export function resolveRemoteRelayHttpConfig(
  env: NodeJS.ProcessEnv,
): RemoteRelayHttpConfig | null {
  const raw = env[REMOTE_RELAY_URL_ENV]
  if (raw === undefined || raw.trim().length === 0) return null
  const parsed = parseRemoteRelayHttpBaseUrl(raw)
  remotePoolNeed(parsed !== null, 'REMOTE_RELAY_URL_INVALID')
  const rawToken = env[REMOTE_LOCAL_BRIDGE_TOKEN_ENV]?.trim()
  return {
    baseUrl: parsed.baseUrl,
    ...(rawToken ? { bridgeToken: rawToken } : {}),
  }
}

export function buildRemoteRelayHttpTarget(
  config: RemoteRelayHttpConfig,
  operationId: string,
): RemotePoolHttpTarget {
  const parsed = parseRemoteRelayHttpBaseUrl(config.baseUrl)
  remotePoolNeed(parsed !== null, 'REMOTE_RELAY_URL_INVALID')
  remotePoolNeed(LANE_UUID_RE.test(operationId), 'REMOTE_BINDING_PATH_INVALID')
  return {
    kind: 'http',
    baseUrl: parsed.baseUrl,
    operationId,
    ...(config.bridgeToken ? { bridgeToken: config.bridgeToken } : {}),
  }
}

export function buildRemotePoolHttpRequestOptions(
  target: RemotePoolTransportTarget,
  path: string,
  method: 'GET' | 'POST',
  extraHeaders: Record<string, string | number>,
): RequestOptions {
  if (!isRemotePoolHttpTarget(target)) {
    return {
      socketPath: target,
      agent: false,
      path,
      method,
      headers: extraHeaders,
    }
  }
  const parsed = parseRemoteRelayHttpBaseUrl(target.baseUrl)
  remotePoolNeed(parsed !== null, 'REMOTE_RELAY_URL_INVALID')
  remotePoolNeed(LANE_UUID_RE.test(target.operationId), 'REMOTE_BINDING_PATH_INVALID')
  remotePoolNeed(
    CONTROL_PATH_RE.test(path) && !path.includes('..'),
    'REMOTE_CONTROL_PATH_INVALID',
  )
  const headers: Record<string, string | number> = { ...extraHeaders }
  const token = target.bridgeToken?.trim()
  if (token) {
    headers[REMOTE_LOCAL_BRIDGE_HEADER] = token
  }
  return {
    hostname: parsed.hostname,
    port: parsed.port,
    agent: false,
    path: `${parsed.basePath}/lanes/${target.operationId}${path}`,
    method,
    headers,
  }
}

export function parseRemotePoolAuthorityKeyringPayload(raw: unknown): AuthorityKeyring {
  try {
    let serialized: string | undefined
    if (typeof raw === 'string') {
      serialized = raw
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as { version?: unknown; keyring?: unknown }
      if (rec.version === 1 && typeof rec.keyring === 'string') {
        serialized = rec.keyring
      }
    }
    remotePoolNeed(typeof serialized === 'string' && serialized.length > 0, 'CC5_BRIDGE_AUTHORITY_KEYS_INVALID')
    const keys = parseAuthorityKeyring(serialized)
    remotePoolNeed(keys.size > 0, 'CC5_BRIDGE_AUTHORITY_KEYS_INVALID')
    return keys
  } catch {
    throw new Error('CC5_BRIDGE_AUTHORITY_KEYS_INVALID')
  }
}

export function validateRemotePoolBindingPayload(
  value: unknown,
  expectedOperationId: string,
  now = Date.now(),
): Readonly<RemotePoolBinding> {
  try {
    assertRemotePoolBinding(value)
    remotePoolNeed(
      value.expiresAt > now && value.operationId === expectedOperationId,
      'REMOTE_BINDING_INVALID',
    )
    return Object.freeze({ ...value })
  } catch {
    throw new Error('REMOTE_BINDING_INVALID')
  }
}

function parseHttpErrorCode(text: string, statusCode: number): Error {
  try {
    const parsed = JSON.parse(text) as { error?: unknown }
    if (typeof parsed.error === 'string' && /^[A-Z][A-Z0-9_]+$/.test(parsed.error)) {
      return new Error(parsed.error)
    }
    if (parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)) {
      const code = (parsed.error as { code?: unknown }).code
      if (typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code)) {
        return new Error(code)
      }
    }
  } catch {
    /* fall through to HTTP status mapping */
  }
  if (statusCode === 403) return new Error('REMOTE_BINDING_FORBIDDEN')
  if (statusCode === 404) return new Error('REMOTE_BINDING_NOT_FOUND')
  return new Error('REMOTE_BINDING_INVALID')
}

/**
 * Fetches `GET ${baseUrl}/lanes/${operationId}/binding` over loopback HTTP,
 * verifying `{ ok: true, binding, authorityKeyring }` with the exact same
 * `assertRemotePoolBinding` and `parseAuthorityKeyring` invariants as Docker containers.
 */
export function fetchRemotePoolBindingAndKeyringHttp(
  target: RemotePoolHttpTarget,
  now = Date.now(),
  timeoutMs = DEFAULT_BINDING_TIMEOUT_MS,
): Promise<{
  readonly binding: Readonly<RemotePoolBinding>
  readonly keyring: AuthorityKeyring
}> {
  const reqOpts = buildRemotePoolHttpRequestOptions(target, '/binding', 'GET', {
    accept: 'application/json',
  })
  return new Promise((resolve, reject) => {
    const req = requestRelay(reqOpts, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BINDING_RESPONSE_BYTES) {
          req.destroy(new Error('REMOTE_CONTROL_RESPONSE_LIMIT'))
        } else {
          chunks.push(chunk)
        }
      })
      res.on('error', reject)
      res.on('aborted', () => reject(new Error('REMOTE_CONTROL_RESPONSE_UNKNOWN')))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const status = res.statusCode ?? 0
        if (status !== 200) {
          reject(parseHttpErrorCode(text, status))
          return
        }
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(text) as Record<string, unknown>
        } catch {
          reject(new Error('REMOTE_BINDING_INVALID'))
          return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.ok !== true) {
          reject(new Error('REMOTE_BINDING_INVALID'))
          return
        }
        try {
          const binding = validateRemotePoolBindingPayload(parsed.binding, target.operationId, now)
          const keyring = parseRemotePoolAuthorityKeyringPayload(parsed.authorityKeyring)
          resolve({ binding, keyring })
        } catch (err) {
          reject(err instanceof Error ? err : new Error('REMOTE_BINDING_INVALID'))
        }
      })
    })
    const timer = setTimeout(
      () => req.destroy(new Error('REMOTE_CONTROL_DELIVERY_UNKNOWN')),
      timeoutMs,
    )
    timer.unref()
    req.once('close', () => clearTimeout(timer))
    req.once('error', reject)
    req.end()
  })
}
