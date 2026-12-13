import { readFileSync } from 'node:fs'
import {
  type IncomingMessage,
  type ServerResponse,
  createServer as createHttpServer,
} from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { pathToFileURL } from 'node:url'
import { NonceReplayCache, sha256Hex, verifySiteDbRequest } from './auth.js'
import { PgSiteDbManager } from './pgPoolManager.js'
import {
  SITE_DB_DEFAULT_PORT,
  SITE_DB_MAX_JSON_BODY_BYTES,
  SITE_DB_MAX_RESTORE_BYTES,
  SiteDbAgentError,
  type SiteDbManager,
} from './types.js'

export interface SiteDbAgentServerOptions {
  bind: string
  port: number
  secret: string
  manager: SiteDbManager
  tlsCertPath?: string
  tlsKeyPath?: string
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return
  const buf = Buffer.from(JSON.stringify(payload), 'utf8')
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Length', String(buf.length))
  res.end(buf)
}

async function readBodyLimited(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const raw of req) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    total += buf.length
    if (total > maxBytes) {
      throw new SiteDbAgentError('PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`, 413)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function parseJsonBody(buf: Buffer): Record<string, unknown> {
  if (buf.length === 0) return {}
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SiteDbAgentError('INVALID_INPUT', '请求体必须是 JSON 对象', 400)
    }
    return parsed as Record<string, unknown>
  } catch (err) {
    if (err instanceof SiteDbAgentError) throw err
    throw new SiteDbAgentError('INVALID_INPUT', '非法 JSON 请求体', 400)
  }
}

export function createSiteDbAgentServer(opts: SiteDbAgentServerOptions) {
  const replayCache = new NonceReplayCache()

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method || 'GET').toUpperCase()
    const rawUrl = req.url || '/'
    const parsedUrl = new URL(rawUrl, 'http://localhost')
    const pathname = parsedUrl.pathname
    const pathWithQuery = `${pathname}${parsedUrl.search}`

    // Restore streams a large binary dump directly; verify signature with header-declared body hash
    // Note: restore authenticates using empty-body signature or streaming-declared SHA-256;
    // to keep streaming O(1) memory, we sign with literal "STREAM" sentinel as bodySha256.
    const restoreMatch = /^\/admin\/dbs\/([^/]+)\/restore$/.exec(pathname)
    if (method === 'POST' && restoreMatch) {
      verifySiteDbRequest({
        secret: opts.secret,
        method,
        pathWithQuery,
        headers: req.headers,
        bodySha256: sha256Hex('STREAM'),
        replayCache,
      })
      const siteId = decodeURIComponent(restoreMatch[1]!)
      const result = await opts.manager.restoreDump(siteId, req, SITE_DB_MAX_RESTORE_BYTES)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    const bodyBuf =
      method === 'GET' || method === 'HEAD'
        ? Buffer.alloc(0)
        : await readBodyLimited(req, SITE_DB_MAX_JSON_BODY_BYTES)

    // Unauthenticated minimal liveness on GET /healthz?basic=1; full report requires signature
    if (method === 'GET' && pathname === '/healthz') {
      const hasSig = Boolean(req.headers['x-oc-sitedb-sig'])
      if (hasSig) {
        verifySiteDbRequest({
          secret: opts.secret,
          method,
          pathWithQuery,
          headers: req.headers,
          bodySha256: sha256Hex(bodyBuf),
          replayCache,
        })
        const report = await opts.manager.getHealth()
        sendJson(res, report.ok ? 200 : 503, report)
        return
      }
      const report = await opts.manager.getHealth()
      sendJson(res, report.ok ? 200 : 503, {
        ok: report.ok,
        version: report.version,
        pgOk: report.pgOk,
        pgbouncerOk: report.pgbouncerOk,
        checkedAt: report.checkedAt,
      })
      return
    }

    verifySiteDbRequest({
      secret: opts.secret,
      method,
      pathWithQuery,
      headers: req.headers,
      bodySha256: sha256Hex(bodyBuf),
      replayCache,
    })

    if (method === 'GET' && pathname === '/admin/dbs') {
      const dbs = await opts.manager.listDbs()
      sendJson(res, 200, { dbs })
      return
    }

    if (method === 'POST' && pathname === '/admin/dbs') {
      const body = parseJsonBody(bodyBuf)
      const created = await opts.manager.createDb({
        siteId: String(body.siteId ?? ''),
        ...(typeof body.maxBytes === 'number' ? { maxBytes: body.maxBytes } : {}),
        ...(typeof body.maxConnections === 'number' ? { maxConnections: body.maxConnections } : {}),
        ...(typeof body.statementTimeoutMs === 'number'
          ? { statementTimeoutMs: body.statementTimeoutMs }
          : {}),
      })
      sendJson(res, created.created ? 201 : 200, created)
      return
    }

    const dbItemMatch = /^\/admin\/dbs\/([^/]+)$/.exec(pathname)
    if (method === 'DELETE' && dbItemMatch) {
      const siteId = decodeURIComponent(dbItemMatch[1]!)
      const out = await opts.manager.deleteDb(siteId)
      sendJson(res, 200, out)
      return
    }

    const freezeMatch = /^\/admin\/dbs\/([^/]+)\/freeze$/.exec(pathname)
    if (method === 'POST' && freezeMatch) {
      const siteId = decodeURIComponent(freezeMatch[1]!)
      const body = parseJsonBody(bodyBuf)
      if (typeof body.readOnly !== 'boolean') {
        throw new SiteDbAgentError('INVALID_INPUT', 'readOnly 必须是布尔值', 400)
      }
      const out = await opts.manager.setFreeze(siteId, body.readOnly)
      sendJson(res, 200, out)
      return
    }

    const rotateMatch = /^\/admin\/dbs\/([^/]+)\/rotate-token$/.exec(pathname)
    if (method === 'POST' && rotateMatch) {
      const siteId = decodeURIComponent(rotateMatch[1]!)
      const out = await opts.manager.rotateRolePassword(siteId)
      sendJson(res, 200, out)
      return
    }

    const dumpMatch = /^\/admin\/dbs\/([^/]+)\/dump$/.exec(pathname)
    if (method === 'GET' && dumpMatch) {
      const siteId = decodeURIComponent(dumpMatch[1]!)
      await opts.manager.streamDump(siteId, async (stream) => {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/octet-stream')
        res.setHeader('Cache-Control', 'no-store')
        await new Promise<void>((resolve, reject) => {
          stream.on('error', reject)
          res.on('error', reject)
          res.on('finish', resolve)
          stream.pipe(res)
        })
      })
      return
    }

    if (method === 'POST' && pathname === '/admin/backup/run') {
      const status = await opts.manager.triggerBackup()
      sendJson(res, 200, status)
      return
    }

    if (method === 'POST' && pathname === '/v1/query') {
      const body = parseJsonBody(bodyBuf)
      const out = await opts.manager.query({
        siteId: String(body.siteId ?? ''),
        sql: String(body.sql ?? ''),
        ...(Array.isArray(body.params) ? { params: body.params } : {}),
        ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
        ...(typeof body.maxRows === 'number' ? { maxRows: body.maxRows } : {}),
        ...(typeof body.readOnly === 'boolean' ? { readOnly: body.readOnly } : {}),
      })
      sendJson(res, 200, out)
      return
    }

    if (method === 'POST' && pathname === '/v1/tx') {
      const body = parseJsonBody(bodyBuf)
      const out = await opts.manager.tx({
        siteId: String(body.siteId ?? ''),
        statements: Array.isArray(body.statements)
          ? (body.statements as Array<{ sql: string; params?: unknown[] }>)
          : [],
        ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
        ...(typeof body.maxRows === 'number' ? { maxRows: body.maxRows } : {}),
        ...(typeof body.readOnly === 'boolean' ? { readOnly: body.readOnly } : {}),
      })
      sendJson(res, 200, out)
      return
    }

    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } })
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (err instanceof SiteDbAgentError) {
        sendJson(res, err.status, {
          error: {
            code: err.code,
            message: err.message,
            ...(err.pgCode ? { pgCode: err.pgCode } : {}),
          },
        })
        return
      }
      const msg = err instanceof Error ? err.message : 'Internal server error'
      sendJson(res, 500, { error: { code: 'INTERNAL', message: msg } })
    })
  }

  const useTls = Boolean(opts.tlsCertPath && opts.tlsKeyPath)
  const server = useTls
    ? createHttpsServer(
        {
          cert: readFileSync(opts.tlsCertPath!),
          key: readFileSync(opts.tlsKeyPath!),
          minVersion: 'TLSv1.2',
        },
        listener,
      )
    : createHttpServer(listener)

  return {
    server,
    useTls,
    async listen(): Promise<{ address: string; port: number; protocol: 'http' | 'https' }> {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(opts.port, opts.bind, () => resolve())
      })
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : opts.port
      const address = typeof addr === 'object' && addr ? addr.address : opts.bind
      return { address, port, protocol: useTls ? 'https' : 'http' }
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await opts.manager.close()
    },
  }
}

async function runCliEntry(): Promise<void> {
  const env = process.env
  const secret = (env.OC_SITEDB_AGENT_SECRET || '').trim()
  if (secret.length < 32) {
    console.error('[site-db-agent] OC_SITEDB_AGENT_SECRET must be set (>= 32 chars)')
    process.exit(1)
  }
  const bind = (env.OC_SITEDB_AGENT_BIND || '0.0.0.0').trim()
  const port = Number.parseInt(env.OC_SITEDB_AGENT_PORT || String(SITE_DB_DEFAULT_PORT), 10)
  const dataDir = (env.OC_SITEDB_DATA_DIR || '/var/lib/openclaude-site-db').trim()
  const manager = new PgSiteDbManager({
    nodeName: env.OC_SITEDB_NODE_NAME?.trim() || undefined,
    region: env.OC_SITEDB_REGION?.trim() || undefined,
    secret,
    dataDir,
    adminPgHost: (env.OC_SITEDB_PG_HOST || '127.0.0.1').trim(),
    adminPgPort: Number.parseInt(env.OC_SITEDB_PG_PORT || '5432', 10),
    adminPgUser: (env.OC_SITEDB_PG_ADMIN_USER || 'oc_sitedb_admin').trim(),
    adminPgPassword: (env.OC_SITEDB_PG_ADMIN_PASSWORD || '').trim(),
    pgbouncerHost: (env.OC_SITEDB_PGBOUNCER_HOST || '127.0.0.1').trim(),
    pgbouncerPort: Number.parseInt(env.OC_SITEDB_PGBOUNCER_PORT || '6432', 10),
    backupScriptPath: env.OC_SITEDB_BACKUP_SCRIPT?.trim() || undefined,
    backupStatusPath: env.OC_SITEDB_BACKUP_STATUS?.trim() || undefined,
  })
  const agent = createSiteDbAgentServer({
    bind,
    port,
    secret,
    manager,
    tlsCertPath: env.OC_SITEDB_TLS_CERT?.trim() || undefined,
    tlsKeyPath: env.OC_SITEDB_TLS_KEY?.trim() || undefined,
  })
  const addr = await agent.listen()
  console.log(
    `[site-db-agent] listening on ${addr.protocol}://${addr.address}:${addr.port} node=${env.OC_SITEDB_NODE_NAME || 'auto'} region=${env.OC_SITEDB_REGION || 'default'}`,
  )
  const shutdown = () => {
    void agent.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

const isDirectEntry =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href

if (isDirectEntry) {
  void runCliEntry()
}
