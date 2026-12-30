import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  computeFileSha256,
  createElectronUpdateFetch,
  createUpdateDownloader,
  extractSemverFromFileName,
  isAllowedDownloadUrl,
  sanitizeInstallerFileName,
} from '../src/updateDownloader.mjs'

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

async function fileExists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clarvy-update-dl-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function withHttpServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`
  try {
    return await fn(baseUrl, server)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

test('URL, filename, and semver helpers enforce strict security boundaries', () => {
  assert.equal(isAllowedDownloadUrl('https://releases.example.com/Clarvy-0.6.0.exe').ok, true)
  assert.equal(isAllowedDownloadUrl('http://releases.example.com/Clarvy-0.6.0.exe').errorCode, 'HTTPS_REQUIRED')
  assert.equal(
    isAllowedDownloadUrl('http://127.0.0.1:9999/Clarvy-0.6.0.exe', { allowLoopbackHttp: false }).errorCode,
    'HTTPS_REQUIRED',
  )
  assert.equal(
    isAllowedDownloadUrl('http://127.0.0.1:9999/Clarvy-0.6.0.exe', { allowLoopbackHttp: true }).ok,
    true,
  )
  assert.equal(
    isAllowedDownloadUrl('http://evil.example/Clarvy-0.6.0.exe', { allowLoopbackHttp: true }).errorCode,
    'HTTPS_REQUIRED',
  )
  assert.equal(isAllowedDownloadUrl('https://user:pass@example.com/Clarvy-0.6.0.exe').errorCode, 'INVALID_URL')
  assert.equal(isAllowedDownloadUrl('https://example.com/a\nb.exe').errorCode, 'INVALID_URL')
  assert.equal(isAllowedDownloadUrl('file:///etc/passwd').errorCode, 'INVALID_URL')

  assert.equal(sanitizeInstallerFileName('Clarvy-Setup-0.6.0-x64.exe'), 'Clarvy-Setup-0.6.0-x64.exe')
  assert.equal(sanitizeInstallerFileName('Clarvy-0.6.0-arm64.dmg'), 'Clarvy-0.6.0-arm64.dmg')
  assert.equal(sanitizeInstallerFileName('Clarvy-0.6.0.AppImage'), 'Clarvy-0.6.0.AppImage')
  assert.equal(
    sanitizeInstallerFileName(null, 'https://example.com/dl/Clarvy-0.6.0-arm64.zip?sig=1'),
    'Clarvy-0.6.0-arm64.zip',
  )
  assert.equal(sanitizeInstallerFileName('../evil.exe'), null)
  assert.equal(sanitizeInstallerFileName('dir/Clarvy-0.6.0.exe'), null)
  assert.equal(sanitizeInstallerFileName('dir\\Clarvy-0.6.0.exe'), null)
  assert.equal(sanitizeInstallerFileName('.hidden.exe'), null)
  assert.equal(sanitizeInstallerFileName('Clarvy-0.6.0.sh'), null)
  assert.equal(sanitizeInstallerFileName('Clarvy 0.6.0.exe'), null)

  assert.equal(extractSemverFromFileName('Clarvy-Setup-0.5.0-x64.exe'), '0.5.0')
  assert.equal(extractSemverFromFileName('Clarvy-0.6.0-arm64.dmg'), '0.6.0')
  assert.equal(extractSemverFromFileName('Clarvy-0.6.0-beta.1-x64.exe'), '0.6.0-beta.1')
  assert.equal(extractSemverFromFileName('Clarvy-v0.4.9.zip'), '0.4.9')
  assert.equal(extractSemverFromFileName('readme.txt'), null)
})

test('blocks HTTP downgrade on initial URL and on 3xx redirects, and enforces max redirect hops', async () => {
  await withTempDir(async (updatesDir) => {
    const strictDownloader = createUpdateDownloader({
      updatesDir,
      allowLoopbackHttp: false,
      platform: 'win32',
    })
    const httpRes = await strictDownloader.startDownload({
      url: 'http://127.0.0.1:8080/Clarvy-Setup-0.6.0-x64.exe',
      targetVersion: '0.6.0',
    })
    assert.equal(httpRes.ok, false)
    assert.equal(httpRes.errorCode, 'HTTPS_REQUIRED')
    assert.equal(strictDownloader.getState().status, 'error')

    // Redirect downgrade from allowed loopback to external non-HTTPS http://
    await withHttpServer(
      (req, res) => {
        if (req.url === '/downgrade') {
          res.writeHead(302, { location: 'http://insecure.example.com/Clarvy-0.6.0.exe' })
          res.end()
          return
        }
        if (req.url?.startsWith('/loop/')) {
          const n = Number.parseInt(req.url.slice('/loop/'.length), 10)
          res.writeHead(302, { location: `/loop/${n + 1}` })
          res.end()
          return
        }
        res.writeHead(404)
        res.end()
      },
      async (baseUrl) => {
        const downloader = createUpdateDownloader({
          updatesDir,
          allowLoopbackHttp: true,
          platform: 'win32',
        })
        const downgradeRes = await downloader.startDownload({
          url: `${baseUrl}/downgrade`,
          fileName: 'Clarvy-Setup-0.6.0-x64.exe',
          targetVersion: '0.6.0',
        })
        assert.equal(downgradeRes.ok, false)
        assert.equal(downgradeRes.errorCode, 'HTTPS_REQUIRED')

        const loopRes = await downloader.startDownload({
          url: `${baseUrl}/loop/0`,
          fileName: 'Clarvy-Setup-0.6.0-x64.exe',
          targetVersion: '0.6.0',
        })
        assert.equal(loopRes.ok, false)
        assert.equal(loopRes.errorCode, 'TOO_MANY_REDIRECTS')
      },
    )
  })
})

test('Electron retries only cancelled manual redirects and returns to Chromium for the verified asset', async () => {
  const payload = Buffer.from('installer')
  const requests = []
  const chromium = []
  const fetchImpl = createElectronUpdateFetch({
    async fetch(url, init) {
      chromium.push(new URL(url).pathname)
      const response = await fetch(url, init)
      if (response.status !== 302) return response
      await response.body.cancel()
      throw new Error('Redirect was cancelled')
    },
  })
  await withTempDir(async (updatesDir) => {
    await withHttpServer((req, res) => {
      requests.push(req.url)
      if (req.url === '/asset') return res.end(payload)
      res.writeHead(302, { location: req.url === '/start' ? '/asset' : 'http://insecure.example.com/asset' })
      res.end()
    }, async (baseUrl) => {
      const downloader = createUpdateDownloader({ updatesDir, fetchImpl, allowLoopbackHttp: true })
      const opts = { fileName: 'Clarvy-Setup-1.0.0-x64.exe', expectedSha256: sha256Hex(payload) }
      const blocked = await downloader.startDownload({ ...opts, url: `${baseUrl}/downgrade` })
      assert.equal(blocked.errorCode, 'HTTPS_REQUIRED')
      const result = await downloader.startDownload({ ...opts, url: `${baseUrl}/start` })
      assert.equal(result.ok, true)
      assert.equal(result.state.verified, true)
      assert.deepEqual(await readFile(result.state.filePath), payload)
      assert.deepEqual(chromium, ['/downgrade', '/start', '/asset'])
      assert.deepEqual(requests, ['/downgrade', '/downgrade', '/start', '/start', '/asset'])
    })
  })
})

test('Electron installer fetch never retries unrelated errors or aborted requests', async () => {
  const controller = new AbortController()
  let retries = 0
  const fetchImpl = createElectronUpdateFetch({
    async fetch() {
      throw new Error(controller.signal.aborted ? 'Redirect was cancelled' : 'net::ERR_CERT_INVALID')
    },
  }, () => { retries++ })
  const url = 'https://cdn.example.org/Clarvy-Setup-1.0.0-x64.exe'
  const init = { method: 'GET', redirect: 'manual', signal: controller.signal }
  await assert.rejects(fetchImpl(url, init), /ERR_CERT_INVALID/)
  controller.abort()
  await assert.rejects(fetchImpl(url, init), /Redirect was cancelled/)
  assert.equal(retries, 0)
})

test('follows multi-hop redirects, streams progress and speed, verifies SHA-256, and atomically renames', async () => {
  const payload = crypto.randomBytes(96 * 1024)
  const expectedSha256 = sha256Hex(payload)

  await withTempDir(async (updatesDir) => {
    await withHttpServer(
      (req, res) => {
        if (req.url === '/start') {
          res.writeHead(302, { location: '/hop2' })
          res.end()
          return
        }
        if (req.url === '/hop2') {
          res.writeHead(307, { location: '/Clarvy-Setup-0.6.0-x64.exe' })
          res.end()
          return
        }
        if (req.url === '/Clarvy-Setup-0.6.0-x64.exe') {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(payload.length),
          })
          const chunkSize = 16 * 1024
          let offset = 0
          const sendNext = () => {
            if (offset >= payload.length) {
              res.end()
              return
            }
            res.write(payload.subarray(offset, offset + chunkSize))
            offset += chunkSize
            setTimeout(sendNext, 12)
          }
          sendNext()
          return
        }
        res.writeHead(404)
        res.end()
      },
      async (baseUrl) => {
        const states = []
        const downloader = createUpdateDownloader({
          updatesDir,
          allowLoopbackHttp: true,
          platform: 'win32',
          progressIntervalMs: 0,
          onStateChange: (s) => states.push(s),
        })

        const result = await downloader.startDownload({
          url: `${baseUrl}/start`,
          targetVersion: '0.6.0',
          fileName: 'Clarvy-Setup-0.6.0-x64.exe',
          expectedSha256,
          expectedSize: payload.length,
        })

        assert.equal(result.ok, true)
        assert.equal(result.cached, false)
        assert.equal(result.state.status, 'ready')
        assert.equal(result.state.verified, true)
        assert.equal(result.state.actualSha256, expectedSha256)
        assert.equal(result.state.percent, 100)
        assert.equal(result.state.downloadedBytes, payload.length)
        assert.equal(result.state.platformAction, 'install-and-relaunch')

        const finalPath = path.join(updatesDir, 'Clarvy-Setup-0.6.0-x64.exe')
        assert.equal(result.state.filePath, finalPath)
        assert.equal(await fileExists(finalPath), true)
        assert.equal(await fileExists(`${finalPath}.part`), false)
        assert.equal(await computeFileSha256(finalPath), expectedSha256)

        const downloadingStates = states.filter((s) => s.status === 'downloading' && s.downloadedBytes > 0)
        assert.ok(downloadingStates.length >= 2, 'expected incremental progress updates')
        assert.ok(
          downloadingStates.some((s) => typeof s.bytesPerSecond === 'number' && s.bytesPerSecond > 0),
          'expected positive bytesPerSecond reporting',
        )
        assert.ok(
          states.some((s) => s.status === 'verifying'),
          'expected verifying state transition',
        )
      },
    )
  })
})

test('SHA-256 mismatch fails closed and deletes .part file immediately', async () => {
  const payload = Buffer.from('corrupted-installer-payload')
  const wrongSha = 'b'.repeat(64)

  await withTempDir(async (updatesDir) => {
    await withHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'content-length': String(payload.length) })
        res.end(payload)
      },
      async (baseUrl) => {
        const downloader = createUpdateDownloader({
          updatesDir,
          allowLoopbackHttp: true,
          platform: 'win32',
        })
        const res = await downloader.startDownload({
          url: `${baseUrl}/Clarvy-Setup-0.6.0-x64.exe`,
          targetVersion: '0.6.0',
          fileName: 'Clarvy-Setup-0.6.0-x64.exe',
          expectedSha256: wrongSha,
        })
        assert.equal(res.ok, false)
        assert.equal(res.errorCode, 'SHA256_MISMATCH')
        assert.equal(downloader.getState().status, 'error')
        assert.equal(downloader.getState().verified, false)
        assert.equal(downloader.getState().filePath, null)

        const finalPath = path.join(updatesDir, 'Clarvy-Setup-0.6.0-x64.exe')
        assert.equal(await fileExists(`${finalPath}.part`), false)
        assert.equal(await fileExists(finalPath), false)
      },
    )
  })
})

test('cache hit skips network download when SHA-256 or expectedSize matches', async () => {
  const payload = Buffer.from('verified-cached-installer-binary')
  const expectedSha256 = sha256Hex(payload)

  await withTempDir(async (updatesDir) => {
    let requestCount = 0
    await withHttpServer(
      (_req, res) => {
        requestCount += 1
        res.writeHead(200, { 'content-length': String(payload.length) })
        res.end(payload)
      },
      async (baseUrl) => {
        const fileName = 'Clarvy-0.6.0-arm64.dmg'
        await writeFile(path.join(updatesDir, fileName), payload)

        const downloader = createUpdateDownloader({
          updatesDir,
          allowLoopbackHttp: true,
          platform: 'darwin',
        })

        // Cache hit by SHA-256
        const hitSha = await downloader.startDownload({
          url: `${baseUrl}/${fileName}`,
          targetVersion: '0.6.0',
          fileName,
          expectedSha256,
        })
        assert.equal(hitSha.ok, true)
        assert.equal(hitSha.cached, true)
        assert.equal(hitSha.state.status, 'ready')
        assert.equal(hitSha.state.verified, true)
        assert.equal(requestCount, 0)

        // Cache hit by exact size when server omits SHA-256
        await downloader.reset()
        const hitSize = await downloader.startDownload({
          url: `${baseUrl}/${fileName}`,
          targetVersion: '0.6.0',
          fileName,
          expectedSize: payload.length,
        })
        assert.equal(hitSize.ok, true)
        assert.equal(hitSize.cached, true)
        assert.equal(hitSize.state.verified, false)
        assert.equal(requestCount, 0)

        // Tampered cache file is evicted and re-downloaded when SHA-256 doesn't match
        await writeFile(path.join(updatesDir, fileName), Buffer.from('stale-bad-bytes'))
        await downloader.reset()
        const redownload = await downloader.startDownload({
          url: `${baseUrl}/${fileName}`,
          targetVersion: '0.6.0',
          fileName,
          expectedSha256,
        })
        assert.equal(redownload.ok, true)
        assert.equal(redownload.cached, false)
        assert.equal(requestCount, 1)
      },
    )
  })
})

test('cancelDownload aborts active stream, deletes .part, and resets state to idle', async () => {
  await withTempDir(async (updatesDir) => {
    let serverRes = null
    await withHttpServer(
      (_req, res) => {
        serverRes = res
        res.writeHead(200, { 'content-length': '10485760' })
        res.write(Buffer.alloc(16 * 1024, 0x41))
      },
      async (baseUrl) => {
        let cancelTriggered = false
        let cancelPromise
        const downloader = createUpdateDownloader({
          updatesDir,
          allowLoopbackHttp: true,
          platform: 'win32',
          progressIntervalMs: 0,
          onStateChange: (s) => {
            if (!cancelTriggered && s.status === 'downloading' && s.downloadedBytes > 0) {
              cancelTriggered = true
              cancelPromise = downloader.cancelDownload()
            }
          },
        })

        const downloadRes = await downloader.startDownload({
          url: `${baseUrl}/Clarvy-Setup-0.6.0-x64.exe`,
          targetVersion: '0.6.0',
          fileName: 'Clarvy-Setup-0.6.0-x64.exe',
        })
        await cancelPromise
        serverRes?.destroy()

        assert.equal(downloadRes.ok, false)
        assert.equal(downloadRes.cancelled, true)
        assert.equal(downloader.getState().status, 'idle')
        assert.equal(await fileExists(path.join(updatesDir, 'Clarvy-Setup-0.6.0-x64.exe.part')), false)
        assert.equal(await fileExists(path.join(updatesDir, 'Clarvy-Setup-0.6.0-x64.exe')), false)
      },
    )
  })
})

test('stall timeout aborts unresponsive download and cleans up .part', async () => {
  await withTempDir(async (updatesDir) => {
    let serverRes = null
    await withHttpServer(
      (_req, res) => {
        serverRes = res
        res.writeHead(200, { 'content-length': '1048576' })
        res.write(Buffer.from('partial'))
      },
      async (baseUrl) => {
        const downloader = createUpdateDownloader({
          updatesDir,
          allowLoopbackHttp: true,
          platform: 'win32',
          stallTimeoutMs: 80,
        })
        const res = await downloader.startDownload({
          url: `${baseUrl}/Clarvy-Setup-0.6.0-x64.exe`,
          targetVersion: '0.6.0',
          fileName: 'Clarvy-Setup-0.6.0-x64.exe',
        })
        serverRes?.destroy()
        assert.equal(res.ok, false)
        assert.equal(res.errorCode, 'STALL_TIMEOUT')
        assert.equal(await fileExists(path.join(updatesDir, 'Clarvy-Setup-0.6.0-x64.exe.part')), false)
      },
    )
  })
})

test('installUpdate detects TOCTOU tampering before launching installer and deletes tampered file', async () => {
  const payload = Buffer.from('original-signed-installer-content')
  const expectedSha256 = sha256Hex(payload)

  await withTempDir(async (updatesDir) => {
    await withHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'content-length': String(payload.length) })
        res.end(payload)
      },
      async (baseUrl) => {
        let spawnCalled = false
        const downloader = createUpdateDownloader({
          updatesDir,
          allowLoopbackHttp: true,
          platform: 'win32',
          spawnImpl: () => {
            spawnCalled = true
            return { unref() {} }
          },
        })
        const dl = await downloader.startDownload({
          url: `${baseUrl}/Clarvy-Setup-0.6.0-x64.exe`,
          targetVersion: '0.6.0',
          fileName: 'Clarvy-Setup-0.6.0-x64.exe',
          expectedSha256,
        })
        assert.equal(dl.ok, true)

        // Tamper with downloaded installer between download completion and install click
        await writeFile(dl.state.filePath, Buffer.from('tampered-malicious-binary'))

        const installRes = await downloader.installUpdate()
        assert.equal(installRes.ok, false)
        assert.equal(installRes.errorCode, 'SHA256_MISMATCH')
        assert.equal(spawnCalled, false)
        assert.equal(downloader.getState().status, 'error')
        assert.equal(await fileExists(dl.state.filePath), false)
      },
    )
  })
})

test('a last-minute busy owner cancels handoff, keeps the verified file and never quits', async () => {
  await withTempDir(async (updatesDir) => {
    const payload = Buffer.from('installer')
    const events = []
    const downloader = createUpdateDownloader({
      updatesDir, platform: 'win32',
      fetchImpl: async () => new Response(payload),
      spawnImpl: () => events.push('spawn'),
    })
    const { state } = await downloader.startDownload({
      url: 'https://example.org/Clarvy-Setup-0.6.0-x64.exe', expectedSha256: sha256Hex(payload),
    })
    const result = await downloader.installUpdate({
      mayInstall: () => { events.push(downloader.getState().status); return false },
      stopHost: () => events.push('stop'),
      quitApp: () => events.push('quit'),
    })
    assert.equal(result.cancelled, true)
    assert.equal(result.state.status, 'ready')
    assert.equal(result.state.verified, true)
    assert.deepEqual(await readFile(state.filePath), payload)
    assert.deepEqual(events, ['installing'])
  })
})

test('Windows installUpdate launches detached NSIS installer, stops host, and quits app', async () => {
  const payload = Buffer.from('fake-nsis-installer')
  const expectedSha256 = sha256Hex(payload)

  await withTempDir(async (updatesDir) => {
    await withHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'content-length': String(payload.length) })
        res.end(payload)
      },
      async (baseUrl) => {
        const events = []
        let spawnCall = null
        const downloader = createUpdateDownloader({
          updatesDir,
          allowLoopbackHttp: true,
          platform: 'win32',
          spawnImpl: (file, args, opts) => {
            spawnCall = { file, args, opts }
            events.push('spawn')
            return {
              unref() {
                events.push('unref')
              },
            }
          },
        })
        const dl = await downloader.startDownload({
          url: `${baseUrl}/Clarvy-Setup-0.6.0-x64.exe`,
          targetVersion: '0.6.0',
          fileName: 'Clarvy-Setup-0.6.0-x64.exe',
          expectedSha256,
        })
        assert.equal(dl.ok, true)

        const installRes = await downloader.installUpdate({
          stopHost: async () => {
            events.push('stopHost')
          },
          quitApp: () => {
            events.push('quitApp')
          },
        })

        assert.equal(installRes.ok, true)
        assert.equal(installRes.action, 'install-and-relaunch')
        assert.equal(spawnCall.file, dl.state.filePath)
        assert.deepEqual(spawnCall.args, [])
        assert.deepEqual(spawnCall.opts, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
        assert.deepEqual(events, ['spawn', 'unref', 'stopHost', 'quitApp'])
      },
    )
  })
})

test('macOS installUpdate opens dmg via openPath, keeps ready state, handles errors, and supports revealDownload', async () => {
  const payload = Buffer.from('fake-macos-dmg')
  const expectedSha256 = sha256Hex(payload)

  await withTempDir(async (updatesDir) => {
    await withHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'content-length': String(payload.length) })
        res.end(payload)
      },
      async (baseUrl) => {
        const opened = []
        const revealed = []
        let openResult = ''
        const downloader = createUpdateDownloader({
          updatesDir,
          allowLoopbackHttp: true,
          platform: 'darwin',
          openPathImpl: async (p) => {
            opened.push(p)
            return openResult
          },
          showItemInFolderImpl: (p) => {
            revealed.push(p)
          },
        })

        const dl = await downloader.startDownload({
          url: `${baseUrl}/Clarvy-0.6.0-arm64.dmg`,
          targetVersion: '0.6.0',
          fileName: 'Clarvy-0.6.0-arm64.dmg',
          expectedSha256,
        })
        assert.equal(dl.ok, true)
        assert.equal(dl.state.platformAction, 'open-installer')

        const installOk = await downloader.installUpdate()
        assert.equal(installOk.ok, true)
        assert.equal(installOk.action, 'open-installer')
        assert.equal(downloader.getState().status, 'ready')
        assert.deepEqual(opened, [dl.state.filePath])

        const revealOk = await downloader.revealDownload()
        assert.equal(revealOk.ok, true)
        assert.deepEqual(revealed, [dl.state.filePath])

        // Non-empty error from shell.openPath transitions to error state
        openResult = 'Failed to mount disk image'
        const installErr = await downloader.installUpdate()
        assert.equal(installErr.ok, false)
        assert.equal(installErr.errorCode, 'OPEN_INSTALLER_FAILED')
        assert.equal(downloader.getState().status, 'error')
      },
    )
  })
})

test('cleanupStaleInstallers deletes .part files and installers <= currentVersion while keeping newer versions', async () => {
  await withTempDir(async (updatesDir) => {
    const files = [
      'Clarvy-Setup-0.4.9-x64.exe',
      'Clarvy-Setup-0.5.0-x64.exe',
      'Clarvy-0.5.0-arm64.dmg',
      'Clarvy-0.5.0-beta.1-x64.exe',
      'Clarvy-Setup-0.6.0-x64.exe.part',
      'Clarvy-Setup-0.6.0-x64.exe',
      'Clarvy-0.6.1-arm64.dmg',
      'notes.txt',
    ]
    for (const f of files) {
      await writeFile(path.join(updatesDir, f), Buffer.from(f))
    }

    const downloader = createUpdateDownloader({ updatesDir, platform: 'win32' })
    const { removed } = await downloader.cleanupStaleInstallers({ currentVersion: '0.5.0' })

    assert.deepEqual(
      removed.sort(),
      [
        'Clarvy-0.5.0-arm64.dmg',
        'Clarvy-0.5.0-beta.1-x64.exe',
        'Clarvy-Setup-0.4.9-x64.exe',
        'Clarvy-Setup-0.5.0-x64.exe',
        'Clarvy-Setup-0.6.0-x64.exe.part',
      ].sort(),
    )
    assert.equal(await fileExists(path.join(updatesDir, 'Clarvy-Setup-0.6.0-x64.exe')), true)
    assert.equal(await fileExists(path.join(updatesDir, 'Clarvy-0.6.1-arm64.dmg')), true)
    assert.equal(await fileExists(path.join(updatesDir, 'notes.txt')), true)
    assert.equal(await readFile(path.join(updatesDir, 'Clarvy-Setup-0.6.0-x64.exe'), 'utf8'), 'Clarvy-Setup-0.6.0-x64.exe')
  })
})
