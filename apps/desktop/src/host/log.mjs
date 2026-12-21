import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const LOG_PRODUCT_DIR = 'Clarvy'
export const LOG_DIR_NAME = 'logs'
export const LOG_MAX_BYTES = 20 * 1024 * 1024
export const LOG_MAX_FILES = 5
const FLUSH_INTERVAL_MS = 50
const MAX_PENDING_LINES = 512 // limit-registered: desktop.host_log.max_pending_lines

const SECRET_KEY = /verifier|token|secret|password|private[_-]?key|credential|pem|cert/i

export function resolveLogsDirectory({
  platform = process.platform,
  env = process.env,
  userDataPath,
  homeDir,
} = {}) {
  if (typeof env.CLARVY_LOG_DIR === 'string' && env.CLARVY_LOG_DIR.length > 0) {
    return env.CLARVY_LOG_DIR
  }
  if (platform === 'win32' && typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.length > 0) {
    return path.win32.join(env.LOCALAPPDATA, LOG_PRODUCT_DIR, LOG_DIR_NAME)
  }
  if (platform === 'darwin') {
    const resolvedHome =
      (typeof homeDir === 'string' && homeDir.length > 0 ? homeDir : '') ||
      (typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : '') ||
      os.homedir()
    return path.posix.join(resolvedHome, 'Library', 'Logs', LOG_PRODUCT_DIR)
  }
  if (typeof userDataPath === 'string' && userDataPath.length > 0) {
    return path.join(userDataPath, LOG_DIR_NAME)
  }
  const fallbackHome = typeof homeDir === 'string' && homeDir.length > 0 ? homeDir : os.homedir()
  return path.join(fallbackHome, '.clarvy', LOG_DIR_NAME)
}

function yyyymmdd(date) {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}${month}${day}`
}

function redactString(value) {
  if (value.includes('BEGIN ')) return '[redacted]'
  return value
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[redacted]')
    .replace(/oc-v3\.[A-Za-z0-9._~+/-]+/g, '[redacted]')
    .replace(/oc-dv\.[A-Za-z0-9._~+/-]+/g, '[redacted]')
    .replace(/oc-lah(?:-gw)?(?:\.[A-Za-z0-9._~+/-]+)?/g, '[redacted]')
    .replace(/\b[0-9a-fA-F]{64}\b/g, '[redacted]')
}

export function redactLogValue(value, depth = 0) {
  if (depth > 8) return '[truncated]'
  if (value == null) return value
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') return redactString(value)
  if (Array.isArray(value)) return value.slice(0, 32).map((entry) => redactLogValue(entry, depth + 1))
  if (typeof value !== 'object') return String(value)
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? '[redacted]' : redactLogValue(entry, depth + 1)
  }
  return out
}

function rotate(filePath, maxFiles, fsImpl) {
  const last = `${filePath}.${maxFiles - 1}`
  try {
    fsImpl.rmSync(last, { force: true })
  } catch {
    /* */
  }
  for (let index = maxFiles - 2; index >= 1; index -= 1) {
    const from = `${filePath}.${index}`
    const to = `${filePath}.${index + 1}`
    try {
      if (fsImpl.existsSync(from)) fsImpl.renameSync(from, to)
    } catch {
      /* */
    }
  }
  try {
    if (fsImpl.existsSync(filePath)) fsImpl.renameSync(filePath, `${filePath}.1`)
  } catch {
    /* */
  }
}

async function rotateAsync(filePath, maxFiles, fspImpl) {
  const last = `${filePath}.${maxFiles - 1}`
  try {
    await fspImpl.rm(last, { force: true })
  } catch {
    /* */
  }
  for (let index = maxFiles - 2; index >= 1; index -= 1) {
    const from = `${filePath}.${index}`
    const to = `${filePath}.${index + 1}`
    try {
      await fspImpl.rename(from, to)
    } catch {
      /* */
    }
  }
  try {
    await fspImpl.rename(filePath, `${filePath}.1`)
  } catch {
    /* */
  }
}

export function createHostLogger({
  directory,
  now = () => new Date(),
  maxBytes = LOG_MAX_BYTES,
  maxFiles = LOG_MAX_FILES,
  fsImpl = fs,
  fspImpl = fsp,
  flushIntervalMs = FLUSH_INTERVAL_MS,
  containerId = null,
  generation = null,
} = {}) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new TypeError('log directory required')
  }

  let dirReady = false
  const pending = []
  let flushTimer = null
  let flushChain = Promise.resolve()

  function currentFile(date) {
    return path.join(directory, `lah-${yyyymmdd(date)}.jsonl`)
  }

  function ensureDirSync() {
    if (dirReady) return
    fsImpl.mkdirSync(directory, { recursive: true, mode: 0o700 })
    dirReady = true
  }

  async function ensureDirAsync() {
    if (dirReady) return
    await fspImpl.mkdir(directory, { recursive: true, mode: 0o700 })
    dirReady = true
  }

  function drainPendingSync() {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (pending.length === 0) return
    const items = pending.splice(0, pending.length)
    try {
      ensureDirSync()
      const knownSizes = new Map()
      for (const { filePath, line } of items) {
        let size = knownSizes.get(filePath)
        if (size === undefined) {
          try {
            size = fsImpl.statSync(filePath).size
          } catch {
            size = 0
          }
        }
        const bytes = Buffer.byteLength(line)
        if (size > 0 && size + bytes > maxBytes) {
          rotate(filePath, maxFiles, fsImpl)
          size = 0
        }
        fsImpl.appendFileSync(filePath, line, { mode: 0o600 })
        knownSizes.set(filePath, size + bytes)
      }
    } catch {
      /* logging must never throw into Host */
    }
  }

  async function drainPendingAsync() {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (pending.length === 0) return
    const items = pending.splice(0, pending.length)
    try {
      await ensureDirAsync()
      const knownSizes = new Map()
      let batchFile = null
      let batchChunks = []
      let batchBytes = 0

      const commitBatch = async () => {
        if (!batchFile || batchChunks.length === 0) return
        const payload = batchChunks.join('')
        await fspImpl.appendFile(batchFile, payload, { mode: 0o600 })
        knownSizes.set(batchFile, (knownSizes.get(batchFile) ?? 0) + batchBytes)
        batchChunks = []
        batchBytes = 0
      }

      for (const { filePath, line } of items) {
        if (batchFile && batchFile !== filePath) {
          await commitBatch()
        }
        batchFile = filePath
        let size = knownSizes.get(filePath)
        if (size === undefined) {
          try {
            size = (await fspImpl.stat(filePath)).size
          } catch {
            size = 0
          }
          knownSizes.set(filePath, size)
        }
        const bytes = Buffer.byteLength(line)
        if (size + batchBytes > 0 && size + batchBytes + bytes > maxBytes) {
          await commitBatch()
          await rotateAsync(filePath, maxFiles, fspImpl)
          knownSizes.set(filePath, 0)
        }
        batchChunks.push(line)
        batchBytes += bytes
      }
      await commitBatch()
    } catch {
      /* logging must never throw into Host */
    }
  }

  function scheduleFlush() {
    if (flushTimer) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      flushChain = flushChain.then(() => drainPendingAsync())
    }, Math.max(1, flushIntervalMs))
    flushTimer.unref?.()
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    flushChain = flushChain.then(() => drainPendingAsync())
    return flushChain
  }

  const onProcessExit = () => {
    drainPendingSync()
  }
  process.once('exit', onProcessExit)

  function write(level, event, fields = {}) {
    const tsDate = typeof now === 'function' ? now() : now
    const resolvedDate = tsDate instanceof Date ? tsDate : new Date(tsDate)
    const record = redactLogValue({
      ts: resolvedDate.toISOString(),
      level,
      event,
      containerId: fields.containerId ?? containerId,
      generation: fields.generation ?? generation,
      muxStreamId: fields.muxStreamId,
      errCode: fields.errCode,
      ...Object.fromEntries(
        Object.entries(fields).filter(
          ([key]) => !['containerId', 'generation', 'muxStreamId', 'errCode'].includes(key),
        ),
      ),
    })
    if (record.muxStreamId === undefined) Reflect.deleteProperty(record, 'muxStreamId')
    if (record.errCode === undefined) Reflect.deleteProperty(record, 'errCode')
    const line = `${JSON.stringify(record)}\n`
    const filePath = currentFile(resolvedDate)
    if (pending.length >= MAX_PENDING_LINES) {
      pending.shift()
    }
    pending.push({ filePath, line })
    scheduleFlush()
    return record
  }

  return {
    directory,
    redact: redactLogValue,
    flush,
    flushSync: drainPendingSync,
    dispose() {
      process.off('exit', onProcessExit)
      drainPendingSync()
    },
    info(event, fields) {
      return write('info', event, fields)
    },
    warn(event, fields) {
      return write('warn', event, fields)
    },
    error(event, fields) {
      return write('error', event, fields)
    },
    debug(event, fields) {
      return write('debug', event, fields)
    },
  }
}
