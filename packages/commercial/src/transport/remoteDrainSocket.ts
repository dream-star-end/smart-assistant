/** HTTP protocol for the local drain socket. Slot ownership, parsing limits,
 * ledger inspection and admission state belong to the process coordinator. */
import { createServer, type IncomingMessage } from 'node:http'

interface DrainControl {
  status(): object
  countPending(): Promise<number>
  readBody(req: IncomingMessage): Promise<Record<string, unknown>>
  drain(input: {
    timeoutMs?: number
    pollIntervalMs?: number
    releaseRunId?: string
    keepClosedForRestart: boolean
  }): Promise<object>
  reopen(): void
}

export function createDrainControlServer(control: DrainControl) {
  return createServer((req, res) => {
    void (async () => {
      const url = req.url ?? '/'
      if (url === '/status' && (req.method === 'GET' || req.method === 'POST')) {
        const unsettledJournals = await control.countPending()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, unsettledJournals, ...control.status() }))
        return
      }
      if (url === '/drain' && req.method === 'POST') {
        const body = await control.readBody(req)
        try {
          const out = await control.drain({
            timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
            pollIntervalMs: typeof body.pollIntervalMs === 'number' ? body.pollIntervalMs : undefined,
            releaseRunId: typeof body.releaseRunId === 'string' ? body.releaseRunId : undefined,
            keepClosedForRestart:
              typeof body.keepClosedForRestart === 'boolean' ? body.keepClosedForRestart : true,
          })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, ...out, ...control.status() }))
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          res.writeHead(msg === 'REMOTE_RELEASE_DRAIN_TIMEOUT' ? 409 : 500, {
            'content-type': 'application/json',
          })
          res.end(JSON.stringify({ ok: false, error: msg, ...control.status() }))
        }
        return
      }
      if (url === '/reopen' && req.method === 'POST') {
        control.reopen()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ...control.status() }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
    })().catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        )
      }
    })
  })
}
