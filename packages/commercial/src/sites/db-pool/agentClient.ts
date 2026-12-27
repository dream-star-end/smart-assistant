import { siteRequestOver } from '../../transport/siteHttp.js'
import { sha256Hex, signSiteDbRequest } from '../db-agent/auth.js'
import type {
  CreateSiteDbResult,
  NodeBackupStatus,
  NodeHealthReport,
  SiteDbInfo,
  SiteSqlQueryResult,
  SiteSqlTxResult,
} from '../db-agent/types.js'
import { SiteDbPoolError } from './types.js'

export interface SiteDbAgentEndpoint {
  agentUrl: string
  agentSecret: string
  tlsCertPem?: string | null
}

const DEFAULT_TIMEOUT_MS = 15_000
const BACKUP_TIMEOUT_MS = 120_000
const MIGRATION_TIMEOUT_MS = 180_000
const MAX_AGENT_JSON_BYTES = 5 * 1024 * 1024

function mapAgentHttpError(status: number, text: string): SiteDbPoolError {
  let code: string | undefined
  let msg = text.slice(0, 300) || `节点代理返回 HTTP ${status}`
  let pgCode: string | undefined
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: string; message?: string; pgCode?: string }
    }
    if (parsed?.error?.code) code = parsed.error.code
    if (parsed?.error?.message) msg = parsed.error.message
    if (parsed?.error?.pgCode) pgCode = parsed.error.pgCode
  } catch {
    /* keep raw text */
  }
  if (code === 'READ_ONLY') return new SiteDbPoolError('READ_ONLY', msg, 503, pgCode)
  if (code === 'QUOTA_EXCEEDED') return new SiteDbPoolError('QUOTA_EXCEEDED', msg, 413, pgCode)
  if (code === 'TIMEOUT') return new SiteDbPoolError('TIMEOUT', msg, 504, pgCode)
  if (code === 'NOT_FOUND') return new SiteDbPoolError('NOT_FOUND', msg, 404, pgCode)
  if (code === 'SQL_ERROR')
    return new SiteDbPoolError(
      'SQL_ERROR',
      msg,
      status >= 400 && status < 500 ? status : 400,
      pgCode,
    )
  if (status === 401 || status === 403) {
    return new SiteDbPoolError('HOST_UNREACHABLE', `节点鉴权失败: ${msg}`, 502)
  }
  return new SiteDbPoolError('INTERNAL', msg, status >= 400 && status < 600 ? status : 502, pgCode)
}

function sendAgentJson<T>(
  ep: SiteDbAgentEndpoint,
  method: 'GET' | 'POST' | 'DELETE',
  pathWithQuery: string,
  bodyObj?: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const url = new URL(pathWithQuery, ep.agentUrl)
  const payload =
    bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : Buffer.alloc(0)
  const sigHeaders = signSiteDbRequest({
    secret: ep.agentSecret,
    method,
    pathWithQuery,
    body: payload,
  })
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...sigHeaders,
    ...(bodyObj !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    ...(payload.length > 0 ? { 'content-length': String(payload.length) } : {}),
  }

  return new Promise<T>((resolve, reject) => {
    const isHttps = url.protocol === 'https:'
    const mod = siteRequestOver(isHttps)
    const req = mod(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        method,
        path: url.pathname + url.search,
        headers,
        timeout: timeoutMs,
        ...(isHttps && ep.tlsCertPem ? { ca: ep.tlsCertPem } : {}),
      },
      (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (c: Buffer) => {
          total += c.length
          if (total > MAX_AGENT_JSON_BYTES) {
            req.destroy(new Error('RESPONSE_TOO_LARGE'))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          const status = res.statusCode ?? 502
          const text = Buffer.concat(chunks).toString('utf8')
          if (status < 200 || status >= 300) {
            reject(mapAgentHttpError(status, text))
            return
          }
          try {
            resolve(JSON.parse(text) as T)
          } catch {
            reject(new SiteDbPoolError('HOST_UNREACHABLE', '节点代理返回了非法 JSON', 502))
          }
        })
        res.on('error', (err) => {
          reject(new SiteDbPoolError('HOST_UNREACHABLE', `节点响应异常: ${err.message}`, 502))
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error('AGENT_TIMEOUT'))
    })
    req.on('error', (err) => {
      if (err.message === 'AGENT_TIMEOUT') {
        reject(new SiteDbPoolError('TIMEOUT', '连接数据库节点超时', 504))
      } else if (err.message === 'RESPONSE_TOO_LARGE') {
        reject(new SiteDbPoolError('QUOTA_EXCEEDED', '数据库节点返回体超过上限', 413))
      } else {
        reject(new SiteDbPoolError('HOST_UNREACHABLE', `无法连接数据库节点: ${err.message}`, 502))
      }
    })
    if (payload.length > 0) req.write(payload)
    req.end()
  })
}

export interface SiteDbAgentClient {
  getHealth(ep: SiteDbAgentEndpoint): Promise<NodeHealthReport>
  listDbs(ep: SiteDbAgentEndpoint): Promise<SiteDbInfo[]>
  createDb(
    ep: SiteDbAgentEndpoint,
    input: { siteId: string; maxBytes?: number; maxConnections?: number },
  ): Promise<CreateSiteDbResult>
  deleteDb(ep: SiteDbAgentEndpoint, siteKey: string): Promise<{ deleted: boolean; dbName: string }>
  setFreeze(
    ep: SiteDbAgentEndpoint,
    siteKey: string,
    readOnly: boolean,
  ): Promise<{ siteId: string; dbName: string; readOnly: boolean }>
  query(
    ep: SiteDbAgentEndpoint,
    input: {
      siteId: string
      sql: string
      params?: unknown[]
      timeoutMs?: number
      maxRows?: number
      readOnly?: boolean
    },
  ): Promise<SiteSqlQueryResult>
  tx(
    ep: SiteDbAgentEndpoint,
    input: {
      siteId: string
      statements: Array<{ sql: string; params?: unknown[] }>
      timeoutMs?: number
      maxRows?: number
      readOnly?: boolean
    },
  ): Promise<SiteSqlTxResult>
  triggerBackup(ep: SiteDbAgentEndpoint): Promise<NodeBackupStatus>
  transferDump(
    sourceEp: SiteDbAgentEndpoint,
    targetEp: SiteDbAgentEndpoint,
    siteKey: string,
    maxBytes: number,
  ): Promise<{ tableCount: number; sizeBytes: number }>
}

export function createSiteDbAgentClient(): SiteDbAgentClient {
  return {
    getHealth: (ep) => sendAgentJson<NodeHealthReport>(ep, 'GET', '/healthz', undefined, 8_000),
    listDbs: async (ep) =>
      (await sendAgentJson<{ dbs: SiteDbInfo[] }>(ep, 'GET', '/admin/dbs')).dbs,
    createDb: (ep, input) =>
      sendAgentJson<CreateSiteDbResult>(ep, 'POST', '/admin/dbs', input, 20_000),
    deleteDb: (ep, siteKey) =>
      sendAgentJson<{ deleted: boolean; dbName: string }>(
        ep,
        'DELETE',
        `/admin/dbs/${encodeURIComponent(siteKey)}`,
        undefined,
        20_000,
      ),
    setFreeze: (ep, siteKey, readOnly) =>
      sendAgentJson<{ siteId: string; dbName: string; readOnly: boolean }>(
        ep,
        'POST',
        `/admin/dbs/${encodeURIComponent(siteKey)}/freeze`,
        { readOnly },
        15_000,
      ),
    query: (ep, input) =>
      sendAgentJson<SiteSqlQueryResult>(
        ep,
        'POST',
        '/v1/query',
        input,
        Math.min(35_000, (input.timeoutMs ?? 8_000) + 5_000),
      ),
    tx: (ep, input) =>
      sendAgentJson<SiteSqlTxResult>(
        ep,
        'POST',
        '/v1/tx',
        input,
        Math.min(35_000, (input.timeoutMs ?? 8_000) + 5_000),
      ),
    triggerBackup: (ep) =>
      sendAgentJson<NodeBackupStatus>(ep, 'POST', '/admin/backup/run', {}, BACKUP_TIMEOUT_MS),
    transferDump(sourceEp, targetEp, siteKey, maxBytes) {
      const dumpPath = `/admin/dbs/${encodeURIComponent(siteKey)}/dump`
      // Never fall back to the legacy in-place restore, including with older agents.
      const restorePath = `/admin/dbs/${encodeURIComponent(siteKey)}/restore-new/${maxBytes}`
      const srcUrl = new URL(dumpPath, sourceEp.agentUrl)
      const dstUrl = new URL(restorePath, targetEp.agentUrl)

      return new Promise<{ tableCount: number; sizeBytes: number }>((resolve, reject) => {
        let settled = false
        const fail = (err: unknown) => {
          if (settled) return
          settled = true
          reject(
            err instanceof SiteDbPoolError
              ? err
              : new SiteDbPoolError('INTERNAL', String((err as Error)?.message || err), 502),
          )
        }

        const srcIsHttps = srcUrl.protocol === 'https:'
        const dstIsHttps = dstUrl.protocol === 'https:'
        const srcReq = siteRequestOver(srcIsHttps)(
          {
            protocol: srcUrl.protocol,
            hostname: srcUrl.hostname,
            port: srcUrl.port || (srcIsHttps ? 443 : 80),
            method: 'GET',
            path: srcUrl.pathname + srcUrl.search,
            headers: signSiteDbRequest({
              secret: sourceEp.agentSecret,
              method: 'GET',
              pathWithQuery: dumpPath,
            }),
            timeout: MIGRATION_TIMEOUT_MS,
            ...(srcIsHttps && sourceEp.tlsCertPem ? { ca: sourceEp.tlsCertPem } : {}),
          },
          (srcRes) => {
            const srcStatus = srcRes.statusCode ?? 502
            if (srcStatus < 200 || srcStatus >= 300) {
              const errChunks: Buffer[] = []
              srcRes.on('data', (c: Buffer) => errChunks.push(c))
              srcRes.on('end', () =>
                fail(mapAgentHttpError(srcStatus, Buffer.concat(errChunks).toString('utf8'))),
              )
              return
            }

            const dstReq = siteRequestOver(dstIsHttps)(
              {
                protocol: dstUrl.protocol,
                hostname: dstUrl.hostname,
                port: dstUrl.port || (dstIsHttps ? 443 : 80),
                method: 'POST',
                path: dstUrl.pathname + dstUrl.search,
                headers: {
                  'content-type': 'application/octet-stream',
                  ...signSiteDbRequest({
                    secret: targetEp.agentSecret,
                    method: 'POST',
                    pathWithQuery: restorePath,
                    bodySha256: sha256Hex('STREAM'),
                  }),
                },
                timeout: MIGRATION_TIMEOUT_MS,
                ...(dstIsHttps && targetEp.tlsCertPem ? { ca: targetEp.tlsCertPem } : {}),
              },
              (dstRes) => {
                const chunks: Buffer[] = []
                dstRes.on('data', (c: Buffer) => chunks.push(c))
                dstRes.on('end', () => {
                  const dstStatus = dstRes.statusCode ?? 502
                  const text = Buffer.concat(chunks).toString('utf8')
                  if (dstStatus < 200 || dstStatus >= 300) {
                    fail(mapAgentHttpError(dstStatus, text))
                    return
                  }
                  if (settled) return
                  settled = true
                  try {
                    const parsed = JSON.parse(text)
                    if (
                      parsed.ok !== true ||
                      parsed.siteId !== siteKey ||
                      parsed.dbName !== `site_${siteKey}` ||
                      !Number.isSafeInteger(parsed.tableCount) ||
                      parsed.tableCount < 0 ||
                      !Number.isSafeInteger(parsed.sizeBytes) ||
                      parsed.sizeBytes <= 0
                    )
                      throw new Error('invalid restore receipt')
                    resolve({ tableCount: parsed.tableCount, sizeBytes: parsed.sizeBytes })
                  } catch {
                    reject(
                      new SiteDbPoolError('HOST_UNREACHABLE', '目标节点导入返回非法 JSON', 502),
                    )
                  }
                })
                dstRes.on('error', fail)
              },
            )
            dstReq.on('timeout', () => dstReq.destroy(new Error('MIGRATION_TIMEOUT')))
            dstReq.on('error', fail)
            srcRes.on('error', (err) => {
              dstReq.destroy(err)
              fail(err)
            })
            srcRes.pipe(dstReq)
          },
        )
        srcReq.on('timeout', () => srcReq.destroy(new Error('MIGRATION_TIMEOUT')))
        srcReq.on('error', fail)
        srcReq.end()
      })
    },
  }
}
