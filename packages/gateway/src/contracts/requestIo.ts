// Shared request/response semantics: neither the runtime nor other routes load the skill hub.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { withUserError } from '@openclaude/protocol/userErrorCatalog'
import type { Logger } from '../logger.js'
import { localExecutionRejectCode, type LocalExecutionRejectCode } from './executionRejection.js'

export async function readJsonBodySafe<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const raw = Buffer.concat(chunks).toString('utf-8')
  if (!raw) return {} as T
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new Error('invalid json body')
  }
}

export function mapLocalExecutionRejectCodeToHttp(
  code: LocalExecutionRejectCode | undefined,
  err: unknown,
  log: Logger,
): { code: LocalExecutionRejectCode; httpStatus: number; message: string } | undefined {
  if (!code) return undefined
  const detail = err instanceof Error ? err.message : String(err)
  log.warn('local_execution_rejected', { code, detail })
  switch (code) {
    case 'DELEGATE_CODEX_UNSUPPORTED':
      return { code, httpStatus: 409, message: `DELEGATE_CODEX_UNSUPPORTED: ${detail}` }
    case 'MODEL_NOT_AVAILABLE':
      return { code, httpStatus: 403, message: `MODEL_NOT_AVAILABLE: ${detail}` }
    case 'MODEL_CATALOG_UNAVAILABLE':
      return { code, httpStatus: 503, message: `MODEL_CATALOG_UNAVAILABLE: ${detail}` }
    case 'DELEGATE_MODEL_UNKNOWN':
    case 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED':
      return { code, httpStatus: 400, message: `${code}: ${detail}` }
  }
}

export function sendGatewayJson(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(withUserError(body, code)))
}

export function sendGatewayError(res: ServerResponse, code: number, message: string): void {
  sendGatewayJson(res, code, { error: message })
}

export function mapLocalExecutionErrorToHttp(
  err: unknown,
  log: Logger,
): { code: LocalExecutionRejectCode; httpStatus: number; message: string } | undefined {
  return mapLocalExecutionRejectCodeToHttp(localExecutionRejectCode(err), err, log)
}

export function sendGatewayInternalError(log: Logger, res: ServerResponse, err: unknown): void {
  log.error('internal error', undefined, err)
  sendGatewayJson(res, 500, { error: 'internal error' })
}

export function readGatewayJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  return readJsonBodySafe<T>(req)
}
