import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { spkiSha256Base64FromPem } from '../src/tunnel/bootstrap.mjs'
import { deflateRawSync } from 'node:zlib'
import {
  RuntimeCorruptError,
  createArtifactTlsOptions,
  extractZipSafely,
  fetchArtifact,
  sanitizeZipEntryPath,
  sha256File,
} from '../src/host/runtime/fetchArtifact.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const tlsDir = path.join(here, 'fixtures/tls')

function pem(name) {
  return fs.readFileSync(path.join(tlsDir, name), 'utf8')
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function serveBytes(body, { status = 200 } = {}) {
  const server = https.createServer({
    key: pem('origin.key'),
    cert: pem('origin.crt'),
    ca: pem('ca.crt'),
    requestCert: false,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  }, (req, res) => {
    res.writeHead(status, {
      'content-type': 'application/octet-stream',
      'content-length': String(body.length),
    })
    res.end(body)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        async close() {
          await new Promise((r) => server.close(r))
        },
      })
    })
  })
}

test('createArtifactTlsOptions freezes rejectUnauthorized true and requires pin or same origin', () => {
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const tls = createArtifactTlsOptions({
    url: 'https://127.0.0.1:9/a.bin',
    spkiPin: pin,
    caPem: pem('ca.crt'),
  })
  assert.equal(tls.rejectUnauthorized, true)
  assert.equal(typeof tls.checkServerIdentity, 'function')
  assert.throws(() => { tls.rejectUnauthorized = false }, TypeError)
  assert.throws(
    () => createArtifactTlsOptions({ url: 'https://other.example/a.bin' }),
    /public origin or provide SPKI pin/,
  )
  const same = createArtifactTlsOptions({
    url: 'https://cdn.example.test/a.bin',
    publicOrigin: 'https://cdn.example.test',
  })
  assert.equal(same.rejectUnauthorized, true)
  assert.equal(same.checkServerIdentity, undefined)
  assert.equal(same.ca, undefined)
})

test('createArtifactTlsOptions ignores 18445 pin and device CA on public same-origin artifact', () => {
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const tls = createArtifactTlsOptions({
    url: 'https://claudeai.chat/artifacts/ccb.bin',
    publicOrigin: 'https://claudeai.chat',
    spkiPin: pin,
    caPem: pem('ca.crt'),
  })
  assert.equal(tls.rejectUnauthorized, true)
  assert.equal(tls.minVersion, 'TLSv1.3')
  assert.equal(tls.checkServerIdentity, undefined)
  assert.equal(tls.ca, undefined)
  assert.equal('ca' in tls, false)
})

test('fetchArtifact downloads over pinned https and skips when hash already matches', async () => {
  const payload = Buffer.from('ccb-fixture-artifact')
  const digest = sha256(payload)
  const stub = await serveBytes(payload)
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const destRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-runtime-'))
  try {
    const first = await fetchArtifact({
      url: `https://127.0.0.1:${stub.port}/ccb.bin`,
      sha256: digest,
      destRoot,
      spkiPin: pin,
      caPem: pem('ca.crt'),
    })
    assert.equal(first.downloaded, true)
    assert.equal(fs.existsSync(first.path), true)
    assert.equal(await sha256File(first.path), digest)
    const second = await fetchArtifact({
      url: `https://127.0.0.1:${stub.port}/ccb.bin`,
      sha256: digest,
      destRoot,
      spkiPin: pin,
      caPem: pem('ca.crt'),
    })
    assert.equal(second.downloaded, false)
    assert.equal(second.path, first.path)
  } finally {
    await stub.close()
    fs.rmSync(destRoot, { recursive: true, force: true })
  }
})

test('fetchArtifact deletes a corrupt download and reports 运行时损坏', async () => {
  const payload = Buffer.from('not-the-expected-bytes')
  const stub = await serveBytes(payload)
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const destRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-runtime-'))
  try {
    await assert.rejects(
      () => fetchArtifact({
        url: `https://127.0.0.1:${stub.port}/ccb.bin`,
        sha256: 'ab'.repeat(32),
        destRoot,
        spkiPin: pin,
        caPem: pem('ca.crt'),
      }),
      (err) => err instanceof RuntimeCorruptError && err.message.includes('运行时损坏'),
    )
    const dir = path.join(destRoot, 'ccb', 'ab'.repeat(32))
    const leftover = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((name) => !name.endsWith('.part'))
      : []
    assert.equal(leftover.length, 0)
  } finally {
    await stub.close()
    fs.rmSync(destRoot, { recursive: true, force: true })
  }
})

test('fetchArtifact refuses http urls', async () => {
  await assert.rejects(
    () => fetchArtifact({
      url: 'http://127.0.0.1/ccb.bin',
      sha256: 'ab'.repeat(32),
      destRoot: os.tmpdir(),
    }),
    /must be https/,
  )
})

test('existing dest with mismatched hash is deleted and reported corrupt', async () => {
  const destRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-runtime-'))
  const digest = 'cd'.repeat(32)
  const dest = path.join(destRoot, 'ccb', digest, 'artifact.bin')
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, 'stale')
  try {
    await assert.rejects(
      () => fetchArtifact({
        url: 'https://127.0.0.1:1/ccb.bin',
        sha256: digest,
        destRoot,
        filename: 'artifact.bin',
        spkiPin: spkiSha256Base64FromPem(pem('origin.crt')),
        caPem: pem('ca.crt'),
      }),
      (err) => err instanceof RuntimeCorruptError,
    )
    assert.equal(fs.existsSync(dest), false)
  } finally {
    fs.rmSync(destRoot, { recursive: true, force: true })
  }
})

function crc32Buf(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function buildTestZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8')
    const method = entry.deflate ? 8 : 0
    const comp = method === 8 ? deflateRawSync(raw) : raw
    const crc = crc32Buf(raw)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(comp.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, comp)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(comp.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt32LE(entry.externalAttr ?? 0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += local.length + nameBuf.length + comp.length
  }
  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

test('fetchArtifact verifies SHA-256 then safely extracts .zip archive and validates entry', async () => {
  const zipBytes = buildTestZip([
    { name: 'bin/ccb.exe', data: 'fake-win-binary', deflate: true },
    { name: 'README.txt', data: 'clarvy ccb bundle', deflate: false },
  ])
  const digest = sha256(zipBytes)
  const stub = await serveBytes(zipBytes)
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const destRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-runtime-zip-'))
  try {
    const first = await fetchArtifact({
      url: `https://127.0.0.1:${stub.port}/ccb-win-x64.zip`,
      sha256: digest,
      destRoot,
      entryRelativePath: 'bin/ccb.exe',
      spkiPin: pin,
      caPem: pem('ca.crt'),
    })
    assert.equal(first.downloaded, true)
    assert.equal(first.extracted, true)
    assert.equal(first.path.endsWith(path.join('bin', 'ccb.exe')), true)
    assert.equal(fs.readFileSync(first.path, 'utf8'), 'fake-win-binary')

    // Second call reuses verified extracted cache without re-downloading
    const second = await fetchArtifact({
      url: `https://127.0.0.1:${stub.port}/ccb-win-x64.zip`,
      sha256: digest,
      destRoot,
      entryRelativePath: 'bin/ccb.exe',
      spkiPin: pin,
      caPem: pem('ca.crt'),
    })
    assert.equal(second.downloaded, false)
    assert.equal(second.path, first.path)

    // Missing expected entry throws RuntimeCorruptError with clean Chinese message and English detail
    await assert.rejects(
      () => fetchArtifact({
        url: `https://127.0.0.1:${stub.port}/ccb-win-x64.zip`,
        sha256: digest,
        destRoot,
        entryRelativePath: 'bin/missing.exe',
        spkiPin: pin,
        caPem: pem('ca.crt'),
      }),
      (err) => err instanceof RuntimeCorruptError
        && !/[A-Za-z]/.test(err.message)
        && /missing expected entry/.test(err.detail || ''),
    )
  } finally {
    await stub.close()
    fs.rmSync(destRoot, { recursive: true, force: true })
  }
})

test('extractZipSafely and sanitizeZipEntryPath block zip-slip traversal and symlinks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-zipslip-'))
  const outDir = path.join(tmpDir, 'out')
  try {
    for (const bad of ['../escape.txt', 'a/../../escape.txt', '/etc/passwd', 'C:\\Windows\\evil.exe', 'foo\0bar']) {
      assert.throws(() => sanitizeZipEntryPath(bad, outDir), RuntimeCorruptError, bad)
    }
    const evilZip = path.join(tmpDir, 'evil.zip')
    fs.writeFileSync(evilZip, buildTestZip([{ name: '../pwned.txt', data: 'nope' }]))
    assert.throws(() => extractZipSafely(evilZip, outDir), RuntimeCorruptError)
    assert.equal(fs.existsSync(path.join(tmpDir, 'pwned.txt')), false)

    const symZip = path.join(tmpDir, 'sym.zip')
    fs.writeFileSync(symZip, buildTestZip([{ name: 'link', data: '/etc/passwd', externalAttr: (0o120777 << 16) >>> 0 }]))
    assert.throws(() => extractZipSafely(symZip, outDir), RuntimeCorruptError)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('fetchArtifact emits downloading/verifying/ready progress callbacks', async () => {
  const payload = Buffer.from('progress-tracked-runtime-bytes')
  const digest = sha256(payload)
  const stub = await serveBytes(payload)
  const pin = spkiSha256Base64FromPem(pem('origin.crt'))
  const destRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-runtime-progress-'))
  const stages = []
  try {
    await fetchArtifact({
      url: `https://127.0.0.1:${stub.port}/ccb.bin`,
      sha256: digest,
      destRoot,
      spkiPin: pin,
      caPem: pem('ca.crt'),
      onProgress: (p) => stages.push(p.stage),
    })
    assert.equal(stages.includes('downloading'), true)
    assert.equal(stages.includes('verifying'), true)
    assert.equal(stages.at(-1), 'ready')
  } finally {
    await stub.close()
    fs.rmSync(destRoot, { recursive: true, force: true })
  }
})
