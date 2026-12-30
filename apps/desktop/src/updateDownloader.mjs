import { spawn } from 'node:child_process'
import { once } from 'node:events'
import crypto from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import { prepareNativeInstall } from './installer.mjs'
import { compareSemver, parseSemver } from './updateChecker.mjs'

export const ALLOWED_INSTALLER_EXTENSIONS = Object.freeze([
  '.exe',
  '.dmg',
  '.zip',
  '.pkg',
  '.AppImage',
  '.msi',
])
export const MAX_REDIRECTS = 5
export const DEFAULT_STALL_TIMEOUT_MS = 60_000
export const DEFAULT_PROGRESS_INTERVAL_MS = 150

const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9._+-]+$/
const MAX_FILENAME_LENGTH = 200
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i
// biome-ignore lint/suspicious/noControlCharactersInRegex: URL and filename validation rejects control characters.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const TRAILING_ARCH_TOKEN_PATTERN = /(?:[-_](?:x64|arm64|ia32|x86_64|aarch64|universal|win32|win|darwin|mac|macos|linux))+$/i
const EMBEDDED_SEMVER_PATTERN = /(?:^|[-_v])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

export function platformActionFor(platform = process.platform) {
  return platform === 'win32' ? 'install-and-relaunch' : 'open-installer'
}

export function isAllowedDownloadUrl(value, { allowLoopbackHttp = false } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    return { ok: false, errorCode: 'INVALID_URL', error: '下载地址无效' }
  }
  if (CONTROL_CHARACTERS.test(value)) {
    return { ok: false, errorCode: 'INVALID_URL', error: '下载地址包含非法控制字符' }
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return { ok: false, errorCode: 'INVALID_URL', error: '下载地址格式无效' }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, errorCode: 'INVALID_URL', error: '下载地址不允许内嵌凭据' }
  }
  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed.toString() }
  }
  if (
    allowLoopbackHttp === true &&
    parsed.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return { ok: true, url: parsed.toString() }
  }
  if (parsed.protocol === 'http:') {
    return { ok: false, errorCode: 'HTTPS_REQUIRED', error: '仅允许通过安全的 HTTPS 地址下载更新' }
  }
  return { ok: false, errorCode: 'INVALID_URL', error: '不支持的下载地址协议' }
}

function hasAllowedInstallerExtension(name) {
  const lower = name.toLowerCase()
  return ALLOWED_INSTALLER_EXTENSIONS.some((ext) => lower.endsWith(ext.toLowerCase()))
}

export function sanitizeInstallerFileName(fileName, fallbackUrl = null) {
  let candidate = null
  if (fileName !== undefined && fileName !== null && fileName !== '') {
    if (typeof fileName !== 'string') return null
    candidate = fileName.trim()
  } else if (typeof fallbackUrl === 'string' && fallbackUrl.length > 0) {
    try {
      const parsed = new URL(fallbackUrl)
      const segments = parsed.pathname.split('/').filter(Boolean)
      const rawLast = segments.at(-1)
      if (!rawLast) return null
      candidate = decodeURIComponent(rawLast).trim()
    } catch {
      return null
    }
  }
  if (!candidate || candidate.length > MAX_FILENAME_LENGTH) return null
  if (CONTROL_CHARACTERS.test(candidate)) return null
  if (candidate.includes('/') || candidate.includes('\\') || candidate.includes('..')) return null
  if (candidate.startsWith('.')) return null
  if (!SAFE_FILENAME_PATTERN.test(candidate)) return null
  if (!hasAllowedInstallerExtension(candidate)) return null
  return candidate
}

export function extractSemverFromFileName(fileName) {
  if (typeof fileName !== 'string' || fileName.length === 0) return null
  let stem = fileName.trim()
  const matchedExt = ALLOWED_INSTALLER_EXTENSIONS.find((ext) =>
    stem.toLowerCase().endsWith(ext.toLowerCase()),
  )
  if (!matchedExt) return null
  stem = stem.slice(0, stem.length - matchedExt.length)
  stem = stem.replace(TRAILING_ARCH_TOKEN_PATTERN, '')
  const match = EMBEDDED_SEMVER_PATTERN.exec(stem)
  if (!match) return null
  const candidate = match[1]
  return parseSemver(candidate) ? candidate : null
}

export function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function normalizeSha256(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null }
  if (typeof value !== 'string') return { ok: false, value: null }
  const trimmed = value.trim().toLowerCase()
  if (!SHA256_HEX_PATTERN.test(trimmed)) return { ok: false, value: null }
  return { ok: true, value: trimmed }
}

function parsePositiveLength(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function createInitialState(platform) {
  return {
    status: 'idle',
    targetVersion: null,
    fileName: null,
    downloadedBytes: 0,
    totalBytes: null,
    percent: null,
    bytesPerSecond: null,
    filePath: null,
    expectedSha256: null,
    actualSha256: null,
    verified: false,
    error: null,
    errorCode: null,
    platformAction: platformActionFor(platform),
  }
}

function makeDownloadError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function waitForStreamDrain(stream, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeDownloadError('ABORTED', '下载已中止'))
      return
    }
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onError = (err) => {
      cleanup()
      reject(err)
    }
    const onAbort = () => {
      cleanup()
      reject(makeDownloadError('ABORTED', '下载已中止'))
    }
    const cleanup = () => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function endWriteStream(stream) {
  return new Promise((resolve, reject) => {
    const onFinish = () => {
      stream.off('error', onError)
      resolve()
    }
    const onError = (err) => {
      stream.off('finish', onFinish)
      reject(err)
    }
    stream.once('finish', onFinish)
    stream.once('error', onError)
    stream.end()
  })
}

async function atomicReplaceFile(partPath, finalPath) {
  try {
    await rename(partPath, finalPath)
  } catch (err) {
    if (err && (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EXDEV')) {
      await rm(finalPath, { force: true }).catch(() => {})
      await rename(partPath, finalPath)
      return
    }
    throw err
  }
}

export function createElectronUpdateFetch(net, fallbackFetch = globalThis.fetch) {
  return async (url, init) => {
    try {
      return await net.fetch(url, init)
    } catch (error) {
      // Electron 43 rejects manual redirects instead of exposing Location.
      // Replay just this GET in Node, still manual; the next validated hop uses Chromium again.
      if (error?.message !== 'Redirect was cancelled' || init.method !== 'GET' ||
          init.redirect !== 'manual' || init.signal?.aborted || typeof fallbackFetch !== 'function') throw error
      return fallbackFetch(url, init)
    }
  }
}

export function createUpdateDownloader({
  updatesDir,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  arch = process.arch,
  spawnImpl = spawn,
  openPathImpl,
  showItemInFolderImpl,
  allowLoopbackHttp = false,
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  progressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
  onStateChange,
} = {}) {
  let state = createInitialState(platform)
  let activeJob = null

  function getState() {
    return { ...state }
  }

  function setState(patch) {
    const prev = { ...state }
    state = {
      ...state,
      ...patch,
      platformAction: platformActionFor(platform),
    }
    if (typeof onStateChange === 'function') {
      try {
        onStateChange(getState(), prev)
      } catch {
        // Listener errors must never break downloader state transitions.
      }
    }
  }

  function failWith(errorCode, error, extra = {}) {
    setState({
      status: 'error',
      bytesPerSecond: null,
      error: String(error || '更新下载失败'),
      errorCode: String(errorCode || 'DOWNLOAD_FAILED'),
      ...extra,
    })
    return {
      ok: false,
      error: state.error,
      errorCode: state.errorCode,
      state: getState(),
    }
  }

  function resolveSafePath(fileName) {
    if (typeof updatesDir !== 'string' || updatesDir.trim().length === 0) {
      throw makeDownloadError('INVALID_UPDATES_DIR', '更新缓存目录未配置')
    }
    const resolvedDir = path.resolve(updatesDir)
    const targetPath = path.resolve(resolvedDir, fileName)
    if (path.dirname(targetPath) !== resolvedDir) {
      throw makeDownloadError('INVALID_FILENAME', '安装包文件名不安全')
    }
    return { resolvedDir, targetPath }
  }

  async function fetchWithValidatedRedirects(initialUrl, signal, resetStallTimer) {
    let currentUrl = initialUrl
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      resetStallTimer()
      const response = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          accept: 'application/octet-stream, */*',
        },
      })
      resetStallTimer()

      const status = Number(response?.status ?? 0)
      if (status >= 300 && status < 400) {
        await response?.body?.cancel?.().catch(() => {})
        if (hop >= MAX_REDIRECTS) {
          throw makeDownloadError('TOO_MANY_REDIRECTS', `下载重定向次数超过上限（${MAX_REDIRECTS} 次）`)
        }
        const location = response?.headers?.get?.('location')
        if (typeof location !== 'string' || location.trim().length === 0 || CONTROL_CHARACTERS.test(location)) {
          throw makeDownloadError('INVALID_REDIRECT', '下载重定向缺少合法目标地址')
        }
        let nextUrl
        try {
          nextUrl = new URL(location, currentUrl).toString()
        } catch {
          throw makeDownloadError('INVALID_REDIRECT', '下载重定向目标地址格式无效')
        }
        const check = isAllowedDownloadUrl(nextUrl, { allowLoopbackHttp })
        if (!check.ok) {
          if (check.errorCode === 'HTTPS_REQUIRED') {
            throw makeDownloadError('HTTPS_REQUIRED', '重定向目标不是安全的 HTTPS 地址，已拒绝降级下载')
          }
          throw makeDownloadError(check.errorCode, check.error)
        }
        currentUrl = check.url
        continue
      }

      if (!response || response.ok !== true) {
        await response?.body?.cancel?.().catch(() => {})
        throw makeDownloadError('HTTP_ERROR', `下载失败（HTTP ${status || 'unknown'}）`)
      }
      return { response, finalUrl: currentUrl }
    }
    throw makeDownloadError('TOO_MANY_REDIRECTS', `下载重定向次数超过上限（${MAX_REDIRECTS} 次）`)
  }

  async function startDownload(options = {}) {
    if (activeJob || state.status === 'installing') {
      return { ok: false, error: '正在处理更新，请稍候', errorCode: 'DOWNLOAD_IN_PROGRESS', state: getState() }
    }
    // Reserve before the first filesystem await, including the cache hash.
    const job = {
      abortController: new AbortController(), partPath: null,
      fileStream: null, cancelled: false, stalled: false, stallTimer: null,
    }
    activeJob = job
    try {
      job.done = runDownload(options, job)
      return await job.done
    } finally {
      if (activeJob === job) activeJob = null
    }
  }

  async function runDownload(options, job) {
    const { abortController } = job
    const cancelled = () => ({ ok: false, cancelled: true, error: '下载已取消', errorCode: 'CANCELLED', state: getState() })

    const rawUrl = options.url ?? options.downloadUrl
    const rawVersion = options.targetVersion ?? options.latestVersion ?? null
    const targetVersion =
      typeof rawVersion === 'string' && rawVersion.trim().length > 0 ? rawVersion.trim() : null
    const rawFileName = options.fileName ?? null
    const shaCheck = normalizeSha256(options.expectedSha256 ?? options.sha256)
    const expectedSize = parsePositiveLength(options.expectedSize ?? options.size)

    if (typeof fetchImpl !== 'function') {
      return failWith('FETCH_UNAVAILABLE', '当前环境不支持网络下载', {
        targetVersion,
        filePath: null,
        verified: false,
      })
    }

    const urlCheck = isAllowedDownloadUrl(rawUrl, { allowLoopbackHttp })
    if (!urlCheck.ok) {
      return failWith(urlCheck.errorCode, urlCheck.error, {
        targetVersion,
        fileName: null,
        filePath: null,
        expectedSha256: null,
        actualSha256: null,
        verified: false,
      })
    }

    if (!shaCheck.ok) {
      return failWith('INVALID_SHA256', '更新元数据中的 SHA-256 校验值格式无效', {
        targetVersion,
        filePath: null,
        expectedSha256: null,
        actualSha256: null,
        verified: false,
      })
    }
    const expectedSha256 = shaCheck.value

    const safeFileName = sanitizeInstallerFileName(rawFileName, urlCheck.url)
    if (!safeFileName) {
      return failWith('INVALID_FILENAME', '安装包文件名或后缀不符合安全要求', {
        targetVersion,
        fileName: null,
        filePath: null,
        expectedSha256,
        actualSha256: null,
        verified: false,
      })
    }

    let resolvedDir
    let finalPath
    let partPath
    try {
      const resolved = resolveSafePath(safeFileName)
      resolvedDir = resolved.resolvedDir
      finalPath = resolved.targetPath
      partPath = resolveSafePath(`${safeFileName}.part`).targetPath
      job.partPath = partPath
      // Keep menu and shell locked even while opening or hashing the local cache.
      setState({
        ...createInitialState(platform),
        status: 'downloading',
        targetVersion,
        fileName: safeFileName,
        totalBytes: expectedSize,
        percent: expectedSize ? 0 : null,
        expectedSha256,
      })
      await mkdir(resolvedDir, { recursive: true })
      if (job.cancelled) return cancelled()
    } catch (err) {
      return failWith(err?.code || 'FS_ERROR', err instanceof Error ? err.message : String(err), {
        targetVersion,
        fileName: safeFileName,
        filePath: null,
        expectedSha256,
        actualSha256: null,
        verified: false,
      })
    }

    // Cache reuse check before starting network download.
    try {
      const existingStat = await stat(finalPath)
      if (existingStat.isFile()) {
        if (expectedSha256) {
          const cachedSha = await computeFileSha256(finalPath)
          if (job.cancelled) return cancelled()
          if (cachedSha === expectedSha256 && (expectedSize === null || existingStat.size === expectedSize)) {
            setState({
              status: 'ready',
              targetVersion,
              fileName: safeFileName,
              downloadedBytes: existingStat.size,
              totalBytes: existingStat.size,
              percent: 100,
              bytesPerSecond: null,
              filePath: finalPath,
              expectedSha256,
              actualSha256: cachedSha,
              verified: true,
              error: null,
              errorCode: null,
            })
            return { ok: true, cached: true, state: getState() }
          }
          await rm(finalPath, { force: true }).catch(() => {})
        } else if (expectedSize !== null && existingStat.size === expectedSize) {
          const cachedSha = await computeFileSha256(finalPath)
          if (job.cancelled) return cancelled()
          setState({
            status: 'ready',
            targetVersion,
            fileName: safeFileName,
            downloadedBytes: existingStat.size,
            totalBytes: existingStat.size,
            percent: 100,
            bytesPerSecond: null,
            filePath: finalPath,
            expectedSha256: null,
            actualSha256: cachedSha,
            verified: false,
            error: null,
            errorCode: null,
          })
          return { ok: true, cached: true, state: getState() }
        }
      }
    } catch {
      // File does not exist or cannot be stat'd; proceed with fresh download.
    }

    if (job.cancelled) return cancelled()

    const clearStallTimer = () => {
      if (job.stallTimer) {
        clearTimeout(job.stallTimer)
        job.stallTimer = null
      }
    }
    const resetStallTimer = () => {
      clearStallTimer()
      if (stallTimeoutMs > 0 && Number.isFinite(stallTimeoutMs)) {
        job.stallTimer = setTimeout(() => {
          job.stalled = true
          abortController.abort()
        }, stallTimeoutMs)
      }
    }

    try {
      await rm(partPath, { force: true }).catch(() => {})
      if (job.cancelled) return cancelled()
      const { response } = await fetchWithValidatedRedirects(
        urlCheck.url,
        abortController.signal,
        resetStallTimer,
      )

      if (job.cancelled) {
        await response.body?.cancel?.().catch(() => {})
        return cancelled()
      }
      const contentLength = parsePositiveLength(response.headers?.get?.('content-length'))
      const totalBytes = contentLength ?? expectedSize ?? null

      const fileStream = createWriteStream(partPath, { flags: 'w' })
      let streamError
      fileStream.on('error', err => {
        streamError = err
        abortController.abort()
      })
      job.fileStream = fileStream
      const hash = crypto.createHash('sha256')

      let downloadedBytes = 0
      const startedAt = Date.now()
      let lastProgressEmitAt = startedAt
      let lastRateSampleAt = startedAt
      let lastRateSampleBytes = 0
      let emaRate = null

      const emitProgress = (force = false) => {
        const now = Date.now()
        if (!force && progressIntervalMs > 0 && now - lastProgressEmitAt < progressIntervalMs) {
          return
        }
        const deltaMs = now - lastRateSampleAt
        if (deltaMs >= 100) {
          const instantRate = ((downloadedBytes - lastRateSampleBytes) * 1000) / deltaMs
          emaRate = emaRate === null ? instantRate : emaRate * 0.6 + instantRate * 0.4
          lastRateSampleAt = now
          lastRateSampleBytes = downloadedBytes
        }
        const elapsedMs = Math.max(1, now - startedAt)
        const rate = emaRate !== null ? emaRate : (downloadedBytes * 1000) / elapsedMs
        const bytesPerSecond = downloadedBytes > 0 ? Math.max(1, Math.round(rate)) : 0
        const percent =
          totalBytes && totalBytes > 0
            ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
            : null
        lastProgressEmitAt = now
        setState({
          status: 'downloading',
          downloadedBytes,
          totalBytes,
          percent,
          bytesPerSecond,
        })
      }

      if (totalBytes !== state.totalBytes) {
        setState({
          status: 'downloading',
          totalBytes,
          percent: totalBytes ? 0 : null,
        })
      }

      const writeChunk = async (rawChunk) => {
        resetStallTimer()
        if (job.cancelled || abortController.signal.aborted) {
          throw makeDownloadError('ABORTED', '下载已中止')
        }
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        if (buf.length === 0) return
        hash.update(buf)
        if (!fileStream.write(buf)) {
          await waitForStreamDrain(fileStream, abortController.signal)
        }
        downloadedBytes += buf.length
        emitProgress(false)
      }

      if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of response.body) {
          await writeChunk(chunk)
        }
      } else if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            await writeChunk(value)
          }
        } finally {
          reader.releaseLock?.()
        }
      } else if (typeof response.arrayBuffer === 'function') {
        const ab = await response.arrayBuffer()
        await writeChunk(new Uint8Array(ab))
      } else {
        throw makeDownloadError('EMPTY_BODY', '下载响应不包含有效数据流')
      }

      clearStallTimer()
      if (streamError) throw streamError
      if (job.cancelled) throw makeDownloadError('ABORTED', '下载已中止')
      await endWriteStream(fileStream)
      job.fileStream = null

      if (job.cancelled) {
        await rm(partPath, { force: true }).catch(() => {})
        return cancelled()
      }

      if (downloadedBytes === 0 || (contentLength !== null && downloadedBytes !== contentLength) ||
          (expectedSize !== null && downloadedBytes !== expectedSize)) {
        await rm(partPath, { force: true }).catch(() => {})
        return failWith('INCOMPLETE_DOWNLOAD', '安装包下载不完整，请重试', {
          downloadedBytes,
          totalBytes,
          filePath: null,
          verified: false,
        })
      }

      setState({
        status: 'verifying',
        downloadedBytes,
        totalBytes: totalBytes ?? downloadedBytes,
        percent: 100,
        bytesPerSecond: null,
      })

      const actualSha256 = hash.digest('hex')
      let verified = false
      if (expectedSha256) {
        if (actualSha256 !== expectedSha256) {
          await rm(partPath, { force: true }).catch(() => {})
          return failWith(
            'SHA256_MISMATCH',
            '安装包 SHA-256 校验失败，已删除异常文件，请重试或通过浏览器下载',
            {
              downloadedBytes,
              totalBytes: totalBytes ?? downloadedBytes,
              percent: null,
              filePath: null,
              expectedSha256,
              actualSha256,
              verified: false,
            },
          )
        }
        verified = true
      }

      if (job.cancelled) {
        await rm(partPath, { force: true }).catch(() => {})
        return cancelled()
      }

      await atomicReplaceFile(partPath, finalPath)
      if (job.cancelled) return cancelled()

      setState({
        status: 'ready',
        targetVersion,
        fileName: safeFileName,
        downloadedBytes,
        totalBytes: totalBytes ?? downloadedBytes,
        percent: 100,
        bytesPerSecond: null,
        filePath: finalPath,
        expectedSha256,
        actualSha256,
        verified,
        error: null,
        errorCode: null,
      })

      return { ok: true, cached: false, state: getState() }
    } catch (err) {
      clearStallTimer()
      if (job.fileStream) {
        try {
          job.fileStream.destroy()
        } catch {
          // Ignore destroy errors during cleanup.
        }
        job.fileStream = null
      }
      await rm(partPath, { force: true }).catch(() => {})
      if (job.cancelled) return cancelled()

      if (job.stalled) {
        return failWith('STALL_TIMEOUT', '下载超时（网络长时间无响应），请重试', {
          filePath: null,
          verified: false,
        })
      }

      const code =
        err && typeof err === 'object' && typeof err.code === 'string' && err.code
          ? err.code
          : 'NETWORK_ERROR'
      const message =
        err instanceof Error && err.message ? err.message : '下载更新失败，请检查网络连接后重试'
      return failWith(code, message, {
        filePath: null,
        verified: false,
      })
    } finally {
      clearStallTimer()
    }
  }

  async function cancelDownload() {
    if (!activeJob) {
      if (state.status === 'downloading' || state.status === 'verifying') {
        setState(createInitialState(platform))
      }
      return { ok: true, state: getState() }
    }
    const job = activeJob
    job.cancelled = true
    if (job.stallTimer) {
      clearTimeout(job.stallTimer)
      job.stallTimer = null
    }
    try {
      job.abortController.abort()
    } catch {
      // Ignore abort errors.
    }
    // Drain the only writer before reusing its .part path. Do not destroy the
    // stream during finish; aborting the transport releases pending reads.
    await job.done
    if (!activeJob || activeJob === job) setState(createInitialState(platform))
    return { ok: true, state: getState() }
  }

  async function reset() {
    if (state.status === 'installing') return { ok: false, errorCode: 'INSTALL_IN_PROGRESS' }
    if (activeJob) await cancelDownload()
    setState(createInitialState(platform))
    return { ok: true, state: getState() }
  }

  async function installUpdate({ stopHost, quitApp, automatic, manualRelease, mayInstall } = {}) {
    if (activeJob || state.status !== 'ready' || !state.filePath) {
      return {
        ok: false,
        error: '安装包尚未就绪，请先完成下载',
        errorCode: 'NOT_READY',
        state: getState(),
      }
    }

    if (!state.verified || !state.expectedSha256) {
      return failWith('INVALID_SHA256', '缺少可信校验值，请重新检查更新。')
    }
    // The menu, tray and settings can all reach this method concurrently.
    setState({ status: 'installing', error: null, errorCode: null })
    const filePath = state.filePath
    const resolvedDir = typeof updatesDir === 'string' && updatesDir.trim() ? path.resolve(updatesDir) : null
    if (!resolvedDir || path.dirname(path.resolve(filePath)) !== resolvedDir) {
      return failWith('INVALID_FILE_PATH', '安装包路径异常，已拒绝执行', {
        filePath: null,
        verified: false,
      })
    }

    let metadata
    try {
      metadata = await lstat(filePath)
      if (!metadata.isFile() || metadata.nlink !== 1) {
        return failWith('FILE_MISSING', '安装包文件不存在，请重新下载', {
          filePath: null,
          verified: false,
        })
      }
    } catch {
      return failWith('FILE_MISSING', '安装包文件不存在，请重新下载', {
        filePath: null,
        verified: false,
      })
    }

    // Re-verify SHA-256 right before executing the installer to prevent TOCTOU tampering.
    const hashToMatch = state.expectedSha256
    let currentSha256
    try {
      currentSha256 = await computeFileSha256(filePath)
    } catch {
      return failWith('FILE_READ_ERROR', '无法读取安装包文件，请重新下载', {
        filePath: null,
        verified: false,
      })
    }
    if (currentSha256 !== hashToMatch) {
      await rm(filePath, { force: true }).catch(() => {})
      return failWith(
        'SHA256_MISMATCH',
        '安装前二次 SHA-256 校验失败，文件可能已被篡改，已删除该文件',
        {
          filePath: null,
          actualSha256: currentSha256,
          verified: false,
        },
      )
    }

    let native
    if (automatic || manualRelease) {
      try {
        native = await prepareNativeInstall({ automatic, manualRelease, state: getState() })
        // Native signature checks and staging may take time. Do not hand off a
        // path replaced while they were in progress.
        const current = await lstat(filePath)
        if (!current.isFile() || ['ino', 'dev', 'size', 'mtimeMs', 'ctimeMs', 'nlink'].some(k => current[k] !== metadata[k])) {
          throw new Error('Installer changed')
        }
      } catch (err) {
        await native?.cleanup?.().catch(() => {})
        if (err.code === 'UPDATE_PREPARE_FAILED') {
          return failWith('UPDATE_PREPARE_FAILED', '无法准备更新，请检查安装目录权限与可用空间。')
        }
        return failWith('UPDATE_TRUST_FAILED', '安装包身份或签名不符，已停止更新。')
      }
    }
    // Recheck local work and shutdown after all asynchronous preparation.
    if (mayInstall) {
      let allowed = false
      try { allowed = mayInstall() === true } catch { /* no handoff if the owner is gone */ }
      if (!allowed) {
        await native?.cleanup?.().catch(() => {})
        setState({ status: 'ready' })
        return { ok: false, cancelled: true, state: getState() }
      }
    }
    if (native || (platform === 'win32' && filePath.toLowerCase().endsWith('.exe'))) {
      try {
        const child = spawnImpl(native?.file ?? filePath, native?.args ?? [], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          ...native?.options,
        })
        // ChildProcess reports OS launch failures asynchronously (e.g. EACCES).
        // Do not stop the running app until the installer has actually spawned.
        if (typeof child?.once === 'function') await once(child, 'spawn')
        child?.unref?.()
      } catch (err) {
        await native?.cleanup?.().catch(() => {})
        return failWith(
          'INSTALL_LAUNCH_FAILED',
          err instanceof Error ? `启动安装程序失败：${err.message}` : '启动安装程序失败',
        )
      }
      if (typeof stopHost === 'function') {
        try {
          await stopHost()
        } catch {
          // Best-effort host teardown before quitting for installer handoff.
        }
      }
      if (typeof quitApp === 'function') {
        await quitApp()
      }
      return {
        ok: true,
        action: 'install-and-relaunch',
        filePath,
        state: getState(),
      }
    }

    if (typeof openPathImpl !== 'function') {
      return failWith('OPEN_INSTALLER_UNAVAILABLE', '当前环境无法直接打开安装包')
    }

    try {
      const openError = await openPathImpl(filePath)
      if (typeof openError === 'string' && openError.length > 0) {
        return failWith('OPEN_INSTALLER_FAILED', `无法打开安装包：${openError}`)
      }
    } catch (err) {
      return failWith(
        'OPEN_INSTALLER_FAILED',
        err instanceof Error ? `无法打开安装包：${err.message}` : '无法打开安装包',
      )
    }

    setState({
      status: 'ready',
      error: null,
      errorCode: null,
    })
    return {
      ok: true,
      action: 'open-installer',
      filePath,
      state: getState(),
    }
  }

  async function revealDownload() {
    if (!state.filePath) {
      return { ok: false, error: '暂无已下载的安装包', errorCode: 'NOT_READY' }
    }
    if (typeof showItemInFolderImpl !== 'function') {
      return { ok: false, error: '当前环境不支持打开所在文件夹', errorCode: 'REVEAL_UNAVAILABLE' }
    }
    const filePath = state.filePath
    try {
      const metadata = await stat(filePath)
      if (!metadata.isFile()) {
        return { ok: false, error: '安装包文件不存在', errorCode: 'FILE_MISSING' }
      }
    } catch {
      return { ok: false, error: '安装包文件不存在', errorCode: 'FILE_MISSING' }
    }
    if (filePath !== state.filePath) return { ok: false, error: 'profile-changed' }
    showItemInFolderImpl(filePath)
    return { ok: true, filePath }
  }

  async function cleanupStaleInstallers({ currentVersion } = {}) {
    if (typeof updatesDir !== 'string' || updatesDir.trim().length === 0) {
      return { removed: [] }
    }
    const resolvedDir = path.resolve(updatesDir)
    let entries
    try {
      entries = await readdir(resolvedDir, { withFileTypes: true })
    } catch {
      return { removed: [] }
    }

    const validCurrent = typeof currentVersion === 'string' && parseSemver(currentVersion) ? currentVersion : null
    const removed = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const fullPath = path.join(resolvedDir, entry.name)
      if (activeJob?.partPath === fullPath) continue
      if (state.filePath === fullPath) continue

      if (entry.name.endsWith('.part')) {
        await rm(fullPath, { force: true }).catch(() => {})
        removed.push(entry.name)
        continue
      }

      if (validCurrent) {
        const fileVersion = extractSemverFromFileName(entry.name)
        if (fileVersion) {
          const cmp = compareSemver(fileVersion, validCurrent)
          if (cmp !== null && cmp <= 0) {
            await rm(fullPath, { force: true }).catch(() => {})
            removed.push(entry.name)
          }
        }
      }
    }
    return { removed }
  }

  return {
    platform,
    arch,
    getState,
    startDownload,
    cancelDownload,
    reset,
    installUpdate,
    revealDownload,
    cleanupStaleInstallers,
  }
}
