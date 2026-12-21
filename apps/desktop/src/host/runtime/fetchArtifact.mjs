import { createHash } from 'node:crypto'
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import {
  chmod as chmodAsync,
  mkdir as mkdirAsync,
  open as openAsync,
  readFile as readFileAsync,
  rename as renameAsync,
  rm as rmAsync,
  stat as statAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import net from 'node:net'
import path from 'node:path'
import https from 'node:https'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { inflateRaw, inflateRawSync } from 'node:zlib'
import { createSpkiPinChecker, parseHttpsOrigin } from '../../tunnel/bootstrap.mjs'

const inflateRawAsync = promisify(inflateRaw)

const MAX_ZIP_ENTRIES = 10_000
const MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024
// limit-registered: desktop.runtime.artifact_download_timeout_ms
const ARTIFACT_DOWNLOAD_TIMEOUT_MS = 60_000

function servernameForHost(hostname) {
  const clean = String(hostname || '').replace(/^\[|\]$/g, '')
  if (!clean || net.isIP(clean)) return undefined
  return clean
}
const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

export function sanitizeZipEntryPath(rawName, destDir) {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new RuntimeCorruptError('运行时损坏: empty zip entry name')
  }
  if (rawName.includes('\0')) {
    throw new RuntimeCorruptError(`运行时损坏: null byte in zip entry ${rawName}`)
  }
  const normalizedSlashes = rawName.replace(/\\/g, '/')
  if (normalizedSlashes.startsWith('/') || /^[a-zA-Z]:/.test(normalizedSlashes)) {
    throw new RuntimeCorruptError(`运行时损坏: absolute zip entry path ${rawName}`)
  }
  const segments = normalizedSlashes.split('/').filter((seg) => seg.length > 0 && seg !== '.')
  for (const seg of segments) {
    if (seg === '..') {
      throw new RuntimeCorruptError(`运行时损坏: zip-slip path traversal ${rawName}`)
    }
  }
  const resolvedRoot = path.resolve(destDir)
  const target = segments.length > 0 ? path.resolve(resolvedRoot, ...segments) : resolvedRoot
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
  const isWin = process.platform === 'win32'
  const cmpTarget = isWin ? target.toLowerCase() : target
  const cmpRoot = isWin ? resolvedRoot.toLowerCase() : resolvedRoot
  const cmpPrefix = isWin ? rootPrefix.toLowerCase() : rootPrefix
  if (cmpTarget !== cmpRoot && !cmpTarget.startsWith(cmpPrefix)) {
    throw new RuntimeCorruptError(`运行时损坏: zip entry escapes destination ${rawName}`)
  }
  return {
    target,
    isDir: normalizedSlashes.endsWith('/'),
    relativePosix: segments.join('/'),
  }
}

export function extractZipSafely(zipPath, destDir, {
  maxEntries = MAX_ZIP_ENTRIES,
  maxTotalBytes = MAX_ZIP_TOTAL_BYTES,
} = {}) {
  const buf = readFileSync(zipPath)
  if (buf.length < 22) {
    throw new RuntimeCorruptError('运行时损坏: zip file truncated')
  }
  const minOffset = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset < 0) {
    throw new RuntimeCorruptError('运行时损坏: missing zip central directory')
  }
  const entryCount = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (entryCount > maxEntries) {
    throw new RuntimeCorruptError(`运行时损坏: zip exceeds max entry count (${entryCount})`)
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new RuntimeCorruptError('运行时损坏: zip central directory out of bounds')
  }

  mkdirSync(destDir, { recursive: true })
  const extractedFiles = []
  let totalBytes = 0
  let cursor = cdOffset
  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== CENTRAL_SIG) {
      throw new RuntimeCorruptError('运行时损坏: invalid zip central directory header')
    }
    const flags = buf.readUInt16LE(cursor + 8)
    const method = buf.readUInt16LE(cursor + 10)
    const expectedCrc = buf.readUInt32LE(cursor + 16)
    const compressedSize = buf.readUInt32LE(cursor + 20)
    const uncompressedSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const externalAttr = buf.readUInt32LE(cursor + 38)
    const localHeaderOffset = buf.readUInt32LE(cursor + 42)
    const nameStart = cursor + 46
    const nameEnd = nameStart + nameLen
    if (nameEnd > buf.length) {
      throw new RuntimeCorruptError('运行时损坏: zip entry name out of bounds')
    }
    const rawName = buf.subarray(nameStart, nameEnd).toString('utf8')
    cursor = nameEnd + extraLen + commentLen

    if ((flags & 0x0001) !== 0) {
      throw new RuntimeCorruptError(`运行时损坏: encrypted zip entry unsupported (${rawName})`)
    }
    const unixMode = (externalAttr >>> 16) & 0o170000
    if (unixMode === 0o120000) {
      throw new RuntimeCorruptError(`运行时损坏: symlink entry forbidden in zip (${rawName})`)
    }

    const { target, isDir, relativePosix } = sanitizeZipEntryPath(rawName, destDir)
    if (isDir) {
      mkdirSync(target, { recursive: true })
      continue
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== LOCAL_SIG) {
      throw new RuntimeCorruptError(`运行时损坏: invalid local file header for ${rawName}`)
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buf.length) {
      throw new RuntimeCorruptError(`运行时损坏: compressed payload out of bounds for ${rawName}`)
    }
    const compressed = buf.subarray(dataStart, dataEnd)
    let payload
    if (method === 0) {
      payload = compressed
    } else if (method === 8) {
      try {
        payload = inflateRawSync(compressed)
      } catch {
        throw new RuntimeCorruptError(`运行时损坏: deflate failed for ${rawName}`)
      }
    } else {
      throw new RuntimeCorruptError(`运行时损坏: unsupported zip compression method ${method}`)
    }

    if (payload.length !== uncompressedSize) {
      throw new RuntimeCorruptError(`运行时损坏: uncompressed size mismatch for ${rawName}`)
    }
    if (crc32(payload) !== expectedCrc) {
      throw new RuntimeCorruptError(`运行时损坏: crc32 mismatch for ${rawName}`)
    }
    totalBytes += payload.length
    if (totalBytes > maxTotalBytes) {
      throw new RuntimeCorruptError('运行时损坏: zip uncompressed size exceeds limit')
    }

    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, payload)
    const execBits = (externalAttr >>> 16) & 0o111
    if (execBits || /\.(exe|cmd|bat|sh|mjs|cjs)$/i.test(target)) {
      try { chmodSync(target, 0o755) } catch { /* */ }
    }
    extractedFiles.push(relativePosix)
  }
  return extractedFiles
}

/**
 * Async non-blocking zip extractor: reads central directory and entries via fs.promises
 * file handle and decompresses entries asynchronously via zlib.inflateRaw so large runtime
 * archives never block the Host event loop or duplicate the entire archive in memory.
 */
export async function extractZipSafelyAsync(zipPath, destDir, {
  maxEntries = MAX_ZIP_ENTRIES,
  maxTotalBytes = MAX_ZIP_TOTAL_BYTES,
} = {}) {
  const handle = await openAsync(zipPath, 'r')
  try {
    const info = await handle.stat()
    const fileSize = info.size
    if (fileSize < 22) {
      throw new RuntimeCorruptError('运行时损坏: zip file truncated')
    }
    const tailLen = Math.min(fileSize, 65557)
    const tailBuf = Buffer.alloc(tailLen)
    await handle.read(tailBuf, 0, tailLen, fileSize - tailLen)
    let eocdInTail = -1
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tailBuf.readUInt32LE(i) === EOCD_SIG) {
        const commentLen = tailBuf.readUInt16LE(i + 20)
        if (i + 22 + commentLen === tailLen) {
          eocdInTail = i
          break
        }
      }
    }
    if (eocdInTail < 0) {
      throw new RuntimeCorruptError('运行时损坏: missing zip central directory')
    }
    const eocdOffset = fileSize - tailLen + eocdInTail
    const entryCount = tailBuf.readUInt16LE(eocdInTail + 10)
    const cdSize = tailBuf.readUInt32LE(eocdInTail + 12)
    const cdOffset = tailBuf.readUInt32LE(eocdInTail + 16)
    if (entryCount > maxEntries) {
      throw new RuntimeCorruptError(`运行时损坏: zip exceeds max entry count (${entryCount})`)
    }
    if (cdOffset + cdSize > eocdOffset) {
      throw new RuntimeCorruptError('运行时损坏: zip central directory out of bounds')
    }

    const cdBuf = Buffer.alloc(cdSize)
    if (cdSize > 0) {
      await handle.read(cdBuf, 0, cdSize, cdOffset)
    }

    await mkdirAsync(destDir, { recursive: true })
    const extractedFiles = []
    let totalBytes = 0
    let cursor = 0
    const localHdr = Buffer.alloc(30)

    for (let idx = 0; idx < entryCount; idx += 1) {
      if (cursor + 46 > cdBuf.length || cdBuf.readUInt32LE(cursor) !== CENTRAL_SIG) {
        throw new RuntimeCorruptError('运行时损坏: invalid zip central directory header')
      }
      const flags = cdBuf.readUInt16LE(cursor + 8)
      const method = cdBuf.readUInt16LE(cursor + 10)
      const expectedCrc = cdBuf.readUInt32LE(cursor + 16)
      const compressedSize = cdBuf.readUInt32LE(cursor + 20)
      const uncompressedSize = cdBuf.readUInt32LE(cursor + 24)
      const nameLen = cdBuf.readUInt16LE(cursor + 28)
      const extraLen = cdBuf.readUInt16LE(cursor + 30)
      const commentLen = cdBuf.readUInt16LE(cursor + 32)
      const externalAttr = cdBuf.readUInt32LE(cursor + 38)
      const localHeaderOffset = cdBuf.readUInt32LE(cursor + 42)
      const nameStart = cursor + 46
      const nameEnd = nameStart + nameLen
      if (nameEnd > cdBuf.length) {
        throw new RuntimeCorruptError('运行时损坏: zip entry name out of bounds')
      }
      const rawName = cdBuf.subarray(nameStart, nameEnd).toString('utf8')
      cursor = nameEnd + extraLen + commentLen

      if ((flags & 0x0001) !== 0) {
        throw new RuntimeCorruptError(`运行时损坏: encrypted zip entry unsupported (${rawName})`)
      }
      const unixMode = (externalAttr >>> 16) & 0o170000
      if (unixMode === 0o120000) {
        throw new RuntimeCorruptError(`运行时损坏: symlink entry forbidden in zip (${rawName})`)
      }

      const { target, isDir, relativePosix } = sanitizeZipEntryPath(rawName, destDir)
      if (isDir) {
        await mkdirAsync(target, { recursive: true })
        continue
      }

      if (localHeaderOffset + 30 > fileSize) {
        throw new RuntimeCorruptError(`运行时损坏: invalid local file header for ${rawName}`)
      }
      await handle.read(localHdr, 0, 30, localHeaderOffset)
      if (localHdr.readUInt32LE(0) !== LOCAL_SIG) {
        throw new RuntimeCorruptError(`运行时损坏: invalid local file header for ${rawName}`)
      }
      const localNameLen = localHdr.readUInt16LE(26)
      const localExtraLen = localHdr.readUInt16LE(28)
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
      if (dataStart + compressedSize > fileSize) {
        throw new RuntimeCorruptError(`运行时损坏: compressed payload out of bounds for ${rawName}`)
      }

      const compressed = Buffer.alloc(compressedSize)
      if (compressedSize > 0) {
        await handle.read(compressed, 0, compressedSize, dataStart)
      }
      let payload
      if (method === 0) {
        payload = compressed
      } else if (method === 8) {
        try {
          payload = await inflateRawAsync(compressed)
        } catch {
          throw new RuntimeCorruptError(`运行时损坏: deflate failed for ${rawName}`)
        }
      } else {
        throw new RuntimeCorruptError(`运行时损坏: unsupported zip compression method ${method}`)
      }

      if (payload.length !== uncompressedSize) {
        throw new RuntimeCorruptError(`运行时损坏: uncompressed size mismatch for ${rawName}`)
      }
      if (crc32(payload) !== expectedCrc) {
        throw new RuntimeCorruptError(`运行时损坏: crc32 mismatch for ${rawName}`)
      }
      totalBytes += payload.length
      if (totalBytes > maxTotalBytes) {
        throw new RuntimeCorruptError('运行时损坏: zip uncompressed size exceeds limit')
      }

      await mkdirAsync(path.dirname(target), { recursive: true })
      await writeFileAsync(target, payload)
      const execBits = (externalAttr >>> 16) & 0o111
      if (execBits || /\.(exe|cmd|bat|sh|mjs|cjs)$/i.test(target)) {
        try { await chmodAsync(target, 0o755) } catch { /* */ }
      }
      extractedFiles.push(relativePosix)
    }
    return extractedFiles
  } finally {
    await handle.close()
  }
}

export class RuntimeCorruptError extends Error {
  constructor(message = '运行时损坏') {
    super(message)
    this.name = 'RuntimeCorruptError'
    this.code = 'RUNTIME_CORRUPT'
  }
}

export function defaultRuntimeRoot({ env = process.env, platform = process.platform, homeDir } = {}) {
  if (env.OC_RUNTIME_ROOT) return env.OC_RUNTIME_ROOT
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.win32.join(env.USERPROFILE || '', 'AppData', 'Local')
    return path.win32.join(base, 'Clarvy', 'runtime')
  }
  const resolvedHome =
    (typeof homeDir === 'string' && homeDir.length > 0 ? homeDir : '') ||
    (typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : '') ||
    homedir()
  if (platform === 'darwin' && resolvedHome) {
    return path.posix.join(resolvedHome, 'Library', 'Application Support', 'Clarvy', 'runtime')
  }
  if (typeof env.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim()) {
    return path.posix.join(env.XDG_DATA_HOME.trim(), 'clarvy', 'runtime')
  }
  if (resolvedHome) {
    return path.posix.join(resolvedHome, '.local', 'share', 'clarvy', 'runtime')
  }
  return path.join(tmpdir(), 'clarvy-runtime')
}

export function artifactDir(sha256, root) {
  return path.join(root, 'ccb', String(sha256).toLowerCase())
}

export function createArtifactTlsOptions({ url, spkiPin, publicOrigin, caPem }) {
  const parsed = typeof url === 'string' ? parseHttpsOrigin(url, 'artifactUrl') : url
  let samePublic = false
  if (publicOrigin) {
    const pub = parseHttpsOrigin(publicOrigin, 'publicOrigin')
    samePublic = pub.origin === parsed.origin
  }
  if (!samePublic && !spkiPin) {
    throw new Error('artifact url must share public origin or provide SPKI pin')
  }
  const opts = {
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  }
  // Public-origin artifacts use the system trust store. Host 18445 SPKI pin +
  // device CA would replace Node's default CAs and fail Let's Encrypt
  // (and pin-mismatch the public leaf). Pin/CA apply only to non-public origins.
  if (!samePublic && spkiPin) {
    opts.checkServerIdentity = createSpkiPinChecker(spkiPin)
    if (caPem) opts.ca = caPem
  }
  return Object.freeze(opts)
}

function basenameFromUrl(url) {
  try {
    const parsed = new URL(url)
    const base = path.posix.basename(parsed.pathname)
    return base && base !== '/' ? base : 'artifact.bin'
  } catch {
    return 'artifact.bin'
  }
}

export async function sha256File(filePath) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(filePath), hash)
  return hash.digest('hex')
}

function downloadHttps({ parsed, dest, tls, expected, timeoutMs = ARTIFACT_DOWNLOAD_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let settled = false
    const hash = createHash('sha256')
    const file = createWriteStream(dest)
    const finish = (err, digest) => {
      if (settled) return
      settled = true
      if (err) {
        file.destroy()
        reject(err)
      } else {
        resolve(digest)
      }
    }
    const req = https.get({
      hostname: parsed.hostname,
      port: Number(parsed.port) || 443,
      path: `${parsed.pathname}${parsed.search}`,
      servername: servernameForHost(parsed.hostname),
      rejectUnauthorized: true,
      minVersion: tls.minVersion,
      maxVersion: tls.maxVersion,
      ca: tls.ca,
      checkServerIdentity: tls.checkServerIdentity,
    }, (res) => {
      if ((res.statusCode || 500) !== 200) {
        res.resume()
        finish(new Error(`artifact HTTP ${res.statusCode}`))
        return
      }
      res.on('data', (chunk) => hash.update(chunk))
      res.on('error', (err) => finish(err))
      res.pipe(file)
      file.on('finish', () => {
        const digest = hash.digest('hex')
        if (digest !== expected) {
          finish(new RuntimeCorruptError('运行时损坏'))
          return
        }
        finish(null, digest)
      })
    })
    req.setTimeout(timeoutMs, () => {
      const err = new Error('artifact download timeout')
      err.code = 'TIMEOUT'
      req.destroy(err)
      finish(err)
    })
    req.on('error', (err) => finish(err))
    file.on('error', (err) => finish(err))
  })
}

async function verifyExtractedEntryAsync(extractDir, entryRelativePath) {
  if (!entryRelativePath) return extractDir
  const { target } = sanitizeZipEntryPath(entryRelativePath, extractDir)
  let info
  try {
    info = await statAsync(target)
  } catch {
    throw new RuntimeCorruptError(`运行时损坏: missing expected entry ${entryRelativePath}`)
  }
  if (!info.isFile()) {
    throw new RuntimeCorruptError(`运行时损坏: missing expected entry ${entryRelativePath}`)
  }
  return target
}

async function finalizeArtifact({ dest, dir, expected, downloaded, entryRelativePath, extractZip }) {
  const isZip = extractZip === true || (extractZip !== false && dest.toLowerCase().endsWith('.zip'))
  if (!isZip) {
    return { path: dest, downloaded }
  }
  const extractDir = path.join(dir, 'extracted')
  const markerPath = path.join(extractDir, '.sha256')
  try {
    const marker = (await readFileAsync(markerPath, 'utf8')).trim().toLowerCase()
    if (marker === expected) {
      const entryPath = await verifyExtractedEntryAsync(extractDir, entryRelativePath)
      return {
        path: entryPath,
        extractDir,
        archivePath: dest,
        downloaded,
        extracted: true,
      }
    }
  } catch {
    /* re-extract below if marker missing or entry vanished */
  }
  const stagingDir = path.join(dir, `extracted.tmp.${process.pid}.${Date.now()}`)
  try {
    await extractZipSafelyAsync(dest, stagingDir)
    await verifyExtractedEntryAsync(stagingDir, entryRelativePath)
    await writeFileAsync(path.join(stagingDir, '.sha256'), `${expected}\n`, 'utf8')
    await rmAsync(extractDir, { recursive: true, force: true })
    await renameAsync(stagingDir, extractDir)
  } catch (err) {
    await rmAsync(stagingDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
  const entryPath = await verifyExtractedEntryAsync(extractDir, entryRelativePath)
  return {
    path: entryPath,
    extractDir,
    archivePath: dest,
    downloaded,
    extracted: true,
  }
}

export async function fetchArtifact({
  url,
  sha256,
  destRoot,
  filename,
  entryRelativePath,
  extractZip,
  spkiPin,
  publicOrigin,
  caPem,
}) {
  const expected = String(sha256).toLowerCase()
  const parsed = parseHttpsOrigin(url, 'artifactUrl')
  const tls = createArtifactTlsOptions({ url: parsed, spkiPin, publicOrigin, caPem })
  const root = destRoot || defaultRuntimeRoot()
  const dir = artifactDir(expected, root)
  await mkdirAsync(dir, { recursive: true, mode: 0o700 })
  const dest = path.join(dir, filename || basenameFromUrl(url))
  const destExists = await statAsync(dest).then((s) => s.isFile()).catch(() => false)
  if (destExists) {
    const got = await sha256File(dest)
    if (got === expected) {
      return finalizeArtifact({ dest, dir, expected, downloaded: false, entryRelativePath, extractZip })
    }
    try { await unlinkAsync(dest) } catch { /* */ }
    throw new RuntimeCorruptError('运行时损坏')
  }
  const tmp = `${dest}.part`
  try {
    await downloadHttps({ parsed, dest: tmp, tls, expected })
  } catch (err) {
    try { await unlinkAsync(tmp) } catch { /* */ }
    if (err && err.code === 'RUNTIME_CORRUPT') throw err
    throw err
  }
  await renameAsync(tmp, dest)
  try { await chmodAsync(dest, 0o755) } catch { /* */ }
  return finalizeArtifact({ dest, dir, expected, downloaded: true, entryRelativePath, extractZip })
}
