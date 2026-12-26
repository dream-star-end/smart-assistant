/**
 * Shared gateway HTTP helpers for the mcp-memory subprocess and the one-shot
 * `oc-memory` CLI. Auth is file-first (`OPENCLAUDE_GATEWAY_TOKEN_FILE`) then
 * `OPENCLAUDE_GATEWAY_TOKEN`; the gateway is loopback
 * `OPENCLAUDE_GATEWAY_PORT` (default 18789). Same scheme as the historical
 * inline helpers in index.ts — do not invent a second token path.
 */
import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import {
  delegateContextFile,
  gatewayFallbackToken,
  gatewayPortSetting,
  gatewayTokenFile,
} from './memoryRuntimeSettings.js'

export function readGatewayToken(env?: NodeJS.ProcessEnv): string {
  const file = gatewayTokenFile(env)
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim()
    } catch (err: any) {
      process.stderr.write(
        `[mcp-memory] OPENCLAUDE_GATEWAY_TOKEN_FILE unreadable (${file}), falling back to env: ${err?.message ?? err}\n`,
      )
    }
  }
  return gatewayFallbackToken(env)
}

export function gatewayBaseUrl(env?: NodeJS.ProcessEnv): string {
  const gatewayPort = gatewayPortSetting(env)
  return `http://127.0.0.1:${gatewayPort}`
}

export function gatewayAuthHeaders(env?: NodeJS.ProcessEnv): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${readGatewayToken(env)}`,
  }
}

/** Opaque per-turn caller binding. Identity is inside the token; env must not override it. */
export const DELEGATE_CONTEXT_HEADER = 'x-openclaude-delegate-context'
export const CONSULT_INVOCATION_HEADER = 'x-openclaude-consult-invocation'

export function readDelegateContextTokenFromFile(env?: NodeJS.ProcessEnv): string {
  const file = delegateContextFile(env)
  if (!file) return ''
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

export function gatewayDelegateHeaders(env?: NodeJS.ProcessEnv): Record<string, string> {
  const headers = gatewayAuthHeaders(env)
  const token = readDelegateContextTokenFromFile(env)
  if (token) headers[DELEGATE_CONTEXT_HEADER] = token
  return headers
}

/**
 * node:http surfaces the real transport failure on `err.code` (ECONNREFUSED,
 * ECONNRESET, socket timeout…). Fold the code into the message so delegation
 * failures are diagnosable instead of the opaque dead-end the old fetch path
 * produced.
 */
export function describeDelegateTransportError(err: any): string {
  const code = err?.code || err?.cause?.code
  const base = err?.message ?? String(err)
  return code ? `${base} (${code})` : base
}

/**
 * POST JSON to the in-container gateway over node:http. We deliberately avoid
 * global fetch / undici here: the only knob we need is "wait long enough for the
 * gateway to answer", and a socket-inactivity timeout gives exactly that without
 * pulling in undici's separate 5min headersTimeout (the original bug) or a new
 * runtime dependency for this spawned MCP subprocess.
 */
function requestGatewayJson(
  method: 'GET' | 'POST',
  url: string,
  opts: { headers: Record<string, string>; body?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers: opts.headers, signal: opts.signal }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(chunk as Buffer))
      res.on('end', () =>
        resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      )
      res.on('error', reject)
    })
    req.on('error', reject)
    req.setTimeout(opts.timeoutMs, () => {
      const err: any = new Error(
        `delegate client timeout after ${Math.round(opts.timeoutMs / 1000)}s`,
      )
      err.code = 'ETIMEDOUT'
      req.destroy(err)
    })
    req.end(opts.body)
  })
}

export function postJsonToGateway(
  url: string,
  opts: { headers: Record<string, string>; body: string; timeoutMs: number; signal?: AbortSignal },
): Promise<{ statusCode: number; body: string }> {
  return requestGatewayJson('POST', url, opts)
}

export function getJsonFromGateway(
  url: string,
  opts: { headers: Record<string, string>; timeoutMs: number },
): Promise<{ statusCode: number; body: string }> {
  return requestGatewayJson('GET', url, opts)
}
