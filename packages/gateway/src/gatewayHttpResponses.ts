/**
 * Pure HTTP response helpers extracted from the Gateway facade
 * (strangler-extract leaf seam; behavior unchanged).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { withUserError } from '@openclaude/protocol'
import type { Logger } from './logger.js'
import { localExecutionRejectCode, type LocalExecutionRejectCode } from './modelCatalogClient.js'
import { mapLocalExecutionRejectCodeToHttp } from './routes/autoDreamMountHandlers.js'
import { readJsonBodySafe } from './routes/skillEvalHandlers.js'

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
