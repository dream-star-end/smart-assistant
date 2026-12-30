// This script is run only from the CI checkout, not included in the installer.
// Node fetch alone cannot reproduce Chromium's manual redirect behaviour.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, net } from 'electron'
import { createElectronUpdateFetch, createUpdateDownloader } from '../src/updateDownloader.mjs'

async function smoke() {
  const bytes = Buffer.from('desktop-update-transport-probe')
  const sha = createHash('sha256').update(bytes).digest('hex')
  const dir = await mkdtemp(join(tmpdir(), 'clarvy-updater-'))
  const server = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/file', 'Cache-Control': 'no-store' })
      res.end()
    } else if (req.url === '/file') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length })
      res.end(bytes)
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    for (const route of ['file', 'redirect']) {
      const options = {
        url: `http://127.0.0.1:${server.address().port}/${route}`,
        fileName: `transport-${route}.zip`, expectedSha256: sha, expectedSize: bytes.length,
      }
      const downloader = createUpdateDownloader({
        updatesDir: dir, fetchImpl: createElectronUpdateFetch(net), allowLoopbackHttp: true,
      })
      const result = await downloader.startDownload(options)
      assert.ok(result.ok && result.state.verified && !result.cached, result.errorCode)
      assert.deepEqual(await readFile(result.state.filePath), bytes)
      assert.equal((await downloader.startDownload(options)).cached, true)
    }
  } finally {
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true })
  }
}

app.whenReady().then(smoke).then(() => app.exit(0)).catch(error => {
  console.error(error)
  app.exit(1)
})
