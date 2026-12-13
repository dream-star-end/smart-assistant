import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'

const tmpHome = await mkdtemp(join(tmpdir(), 'oc-inbound-media-index-'))
process.env.OPENCLAUDE_HOME = tmpHome

const { paths } = await import('@openclaude/storage')
const { isUploadMimeAllowed, uploadExtForMime } = await import('../../gatewayFilePolicy.js')
const { MAX_INLINE_TEXT_BYTES, MAX_UPLOAD_FILE, MAX_UPLOAD_SINGLE, MAX_UPLOAD_TOTAL, mimeFor } =
  await import('../../httpUploadStatic.js')
const {
  configureInboundMediaIndexingDefaults,
  resetInboundMediaIndexingDefaults,
  scheduleInboundMediaIndexing,
} = await import('../mediaIndexHook.js')
const { prepareInboundMedia } = await import('../mediaPrepare.js')

import type { MediaPrepareLimits } from '../mediaPrepare.js'
import type { ExtendedInboundMessage, InboundDispatchHost } from '../types.js'

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createTestHost() {
  const warnings: Array<{ msg: string; ctx?: Record<string, unknown>; err?: unknown }> = []
  const debugs: Array<{ msg: string; ctx?: Record<string, unknown> }> = []
  const errors: Array<{ msg: string; ctx?: Record<string, unknown>; err?: unknown }> = []
  const host = {
    log: {
      debug: (msg: string, ctx?: Record<string, unknown>) => {
        debugs.push({ msg, ctx })
      },
      info: () => {},
      warn: (msg: string, ctx?: Record<string, unknown>, err?: unknown) => {
        warnings.push({ msg, ctx, err })
      },
      error: (msg: string, ctx?: Record<string, unknown>, err?: unknown) => {
        errors.push({ msg, ctx, err })
      },
    },
  } as unknown as InboundDispatchHost
  return { host, warnings, debugs, errors }
}

function createTestFrame(id = 'msg-1'): ExtendedInboundMessage {
  return {
    type: 'inbound.message',
    idempotencyKey: id,
    channel: 'webchat',
    peer: { id: 'sess-test-1225', kind: 'dm' },
    content: { text: '请分析附件' },
    ts: Date.now(),
  }
}

function defaultLimits(overrides?: Partial<MediaPrepareLimits>): MediaPrepareLimits {
  return {
    maxInlineTextBytes: MAX_INLINE_TEXT_BYTES,
    maxUploadSingle: MAX_UPLOAD_SINGLE,
    maxUploadFile: MAX_UPLOAD_FILE,
    maxUploadTotal: MAX_UPLOAD_TOTAL,
    isUploadMimeAllowed,
    uploadExtForMime,
    mimeFor,
    ...overrides,
  }
}

const SUPPORTED_TEST_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'application/pdf',
  'audio/mpeg',
  'video/mp4',
])

describe('inbound media background indexing hook (OCV5-1225)', () => {
  const createdUploadFiles: string[] = []

  before(async () => {
    await mkdir(paths.uploadsDir, { recursive: true })
  })

  afterEach(() => {
    resetInboundMediaIndexingDefaults()
  })

  after(async () => {
    resetInboundMediaIndexingDefaults()
    if (paths.uploadsDir.startsWith(tmpHome)) {
      await rm(tmpHome, { recursive: true, force: true })
    } else {
      for (const f of createdUploadFiles) {
        await rm(f, { force: true })
      }
      await rm(tmpHome, { recursive: true, force: true })
    }
  })

  it('triggers background indexing for inbound image and PDF without blocking prepareInboundMedia', async () => {
    const pdfName = `paper-${Date.now()}.pdf`
    const pdfPath = join(paths.uploadsDir, pdfName)
    await writeFile(pdfPath, Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'))
    createdUploadFiles.push(pdfPath)

    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ])

    const releaseGate = createDeferred<void>()
    const bothStarted = createDeferred<void>()
    const allFinished = createDeferred<void>()
    const started: Array<{ filePath: string; mimeType?: string }> = []
    const completed: string[] = []

    configureInboundMediaIndexingDefaults({
      isSupportedMime: (mime) => SUPPORTED_TEST_MIMES.has(mime),
      indexer: async (filePath, opts) => {
        started.push({ filePath, mimeType: opts?.mimeType })
        if (started.length === 2) {
          bothStarted.resolve()
        }
        await releaseGate.promise
        completed.push(filePath)
        if (completed.length === 2) {
          allFinished.resolve()
        }
        return { status: 'indexed', chunksIndexed: 1 }
      },
    })

    const { host, warnings, debugs } = createTestHost()
    const rejections: string[] = []

    const prepResult = await prepareInboundMedia({
      host,
      frame: createTestFrame('msg-nonblocking'),
      media: [
        {
          kind: 'image',
          base64: pngBytes.toString('base64'),
          mimeType: 'image/png',
          filename: 'chart.png',
        },
        {
          kind: 'file',
          url: `/api/media/${encodeURIComponent(pdfName)}`,
          mimeType: 'application/pdf',
          filename: 'paper.pdf',
        },
      ],
      limits: defaultLimits(),
      rejectFrame: (reason) => rejections.push(reason),
    })

    // prepareInboundMedia MUST return immediately while the slow indexer is still blocked on releaseGate
    assert.equal(prepResult.ok, true)
    assert.deepEqual(rejections, [])
    assert.equal(completed.length, 0, 'prepareInboundMedia must not await slow background indexer')
    if (!prepResult.ok) return
    assert.equal(prepResult.savedMedia.length, 2)

    for (const saved of prepResult.savedMedia) {
      const st = await stat(saved.path)
      assert.equal(st.isFile(), true)
    }

    await bothStarted.promise
    assert.equal(started.length, 2)
    assert.deepEqual(started.map((s) => s.mimeType).sort(), ['application/pdf', 'image/png'])

    releaseGate.resolve()
    await allFinished.promise
    // Allow post-indexer debug logging microtask to settle
    await new Promise<void>((resolve) => setImmediate(resolve))

    assert.equal(completed.length, 2)
    assert.equal(warnings.length, 0)
    assert.equal(debugs.filter((d) => d.msg === 'inbound media indexed').length, 2)
  })

  it('isolates sync throws and async rejections fail-soft with zero unhandledRejection and logs warn', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const allSettled = createDeferred<void>()
      let invocations = 0
      const succeeded: string[] = []

      configureInboundMediaIndexingDefaults({
        isSupportedMime: (mime) => SUPPORTED_TEST_MIMES.has(mime),
        concurrency: 2,
        indexer: ((filePath: string, opts?: { mimeType?: string }) => {
          invocations += 1
          const finishCheck = () => {
            if (invocations === 3) {
              setImmediate(() => allSettled.resolve())
            }
          }
          if (opts?.mimeType === 'image/png') {
            finishCheck()
            throw new Error('sync decoder boom')
          }
          if (opts?.mimeType === 'application/pdf') {
            return Promise.reject(new Error('async embedding timeout')).finally(finishCheck)
          }
          succeeded.push(filePath)
          finishCheck()
          return Promise.resolve({ status: 'indexed', chunksIndexed: 2 })
        }) as Parameters<typeof configureInboundMediaIndexingDefaults>[0]['indexer'],
      })

      const { host, warnings } = createTestHost()
      const raw = Buffer.from('test-payload').toString('base64')

      const res = await prepareInboundMedia({
        host,
        frame: createTestFrame('msg-fail-soft'),
        media: [
          { kind: 'image', base64: raw, mimeType: 'image/png', filename: 'broken.png' },
          { kind: 'file', base64: raw, mimeType: 'application/pdf', filename: 'timeout.pdf' },
          { kind: 'image', base64: raw, mimeType: 'image/jpeg', filename: 'good.jpg' },
        ],
        limits: defaultLimits(),
        rejectFrame: () => assert.fail('should not reject valid uploads'),
      })

      assert.equal(res.ok, true)
      await allSettled.promise
      await new Promise<void>((resolve) => setTimeout(resolve, 20))

      assert.deepEqual(unhandled, [], 'must never leak unhandledRejection')
      assert.equal(succeeded.length, 1, 'healthy attachment must still be indexed after failures')
      assert.equal(warnings.length, 2, 'both sync and async failures must be logged via log.warn')
      const loggedErrors = warnings.map((w) =>
        w.err instanceof Error ? w.err.message : String(w.err),
      )
      assert.ok(loggedErrors.some((m) => m.includes('sync decoder boom')))
      assert.ok(loggedErrors.some((m) => m.includes('async embedding timeout')))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('does not emit warn noise when indexer returns skipped or deduped', async () => {
    const { host, warnings, debugs } = createTestHost()
    await scheduleInboundMediaIndexing(
      [
        { path: '/tmp/a.png', mimeType: 'image/png', name: 'a.png' },
        { path: '/tmp/b.pdf', mimeType: 'application/pdf', name: 'b.pdf' },
      ],
      {
        log: host.log,
        isSupportedMime: (mime) => SUPPORTED_TEST_MIMES.has(mime),
        indexer: async (_filePath, opts) =>
          opts?.mimeType === 'image/png'
            ? { status: 'skipped', reason: 'provider_not_multimodal' }
            : { status: 'deduped', chunksIndexed: 0 },
      },
    )

    assert.equal(warnings.length, 0)
    assert.equal(debugs.length, 2)
  })

  it('skips unsupported MIMEs (text/plain, application/json) and never indexes rejected batches', async () => {
    const indexedCalls: Array<{ filePath: string; mimeType?: string }> = []
    const done = createDeferred<void>()

    configureInboundMediaIndexingDefaults({
      indexer: async (filePath, opts) => {
        indexedCalls.push({ filePath, mimeType: opts?.mimeType })
        done.resolve()
        return { status: 'indexed', chunksIndexed: 1 }
      },
    })

    const { host } = createTestHost()
    const payload = Buffer.from('{"hello":"world"}').toString('base64')

    // 1. All unsupported MIMEs -> fast no-op, 0 indexer calls
    await scheduleInboundMediaIndexing(
      [
        { path: '/tmp/notes.txt', mimeType: 'text/plain', name: 'notes.txt' },
        { path: '/tmp/data.json', mimeType: 'application/json', name: 'data.json' },
      ],
      {
        log: host.log,
        indexer: async (filePath, opts) => {
          indexedCalls.push({ filePath, mimeType: opts?.mimeType })
          return { status: 'indexed' }
        },
      },
    )
    assert.equal(indexedCalls.length, 0)

    // 2. Mixed batch through prepareInboundMedia -> only supported multimodal MIME is indexed
    const mixedRes = await prepareInboundMedia({
      host,
      frame: createTestFrame('msg-mixed-mime'),
      media: [
        { kind: 'file', base64: payload, mimeType: 'text/plain', filename: 'readme.txt' },
        { kind: 'file', base64: payload, mimeType: 'application/json', filename: 'config.json' },
        { kind: 'image', base64: payload, mimeType: 'image/jpeg', filename: 'photo.jpg' },
      ],
      limits: defaultLimits(),
      rejectFrame: () => assert.fail('should not reject mixed allowed uploads'),
    })
    assert.equal(mixedRes.ok, true)
    await done.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(indexedCalls.length, 1)
    assert.equal(indexedCalls[0]?.mimeType, 'image/jpeg')

    // 3. Rejected batch (total size exceeds maxUploadTotal) -> must NOT schedule indexing
    indexedCalls.length = 0
    const rejections: string[] = []
    const oversizeUrlFile = join(paths.uploadsDir, `oversize-${Date.now()}.png`)
    await writeFile(oversizeUrlFile, Buffer.alloc(2048, 0x41))
    createdUploadFiles.push(oversizeUrlFile)

    const rejectedRes = await prepareInboundMedia({
      host,
      frame: createTestFrame('msg-rejected-total'),
      media: [
        {
          kind: 'image',
          url: `/api/media/${encodeURIComponent(oversizeUrlFile.split('/').pop()!)}`,
          mimeType: 'image/png',
          filename: 'oversize.png',
        },
      ],
      limits: defaultLimits({ maxUploadTotal: 512 }),
      rejectFrame: (reason) => rejections.push(reason),
    })
    assert.equal(rejectedRes.ok, false)
    assert.equal(rejections.length, 1)
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    assert.equal(indexedCalls.length, 0, 'rejected inbound batch must never trigger media indexing')
  })

  it('enforces bounded concurrency (default 2 and custom concurrency)', async () => {
    const items = Array.from({ length: 6 }, (_, idx) => ({
      path: `/tmp/media-${idx}.png`,
      mimeType: idx % 2 === 0 ? 'image/png' : 'application/pdf',
      name: `media-${idx}`,
    }))

    // Verify default concurrency = 2
    let activeDefault = 0
    let maxActiveDefault = 0
    const processedDefault: string[] = []
    await scheduleInboundMediaIndexing(items, {
      isSupportedMime: () => true,
      indexer: async (filePath) => {
        activeDefault += 1
        if (activeDefault > maxActiveDefault) maxActiveDefault = activeDefault
        await new Promise<void>((resolve) => setTimeout(resolve, 15))
        processedDefault.push(filePath)
        activeDefault -= 1
        return { status: 'indexed', chunksIndexed: 1 }
      },
    })
    assert.equal(processedDefault.length, 6)
    assert.equal(maxActiveDefault, 2, 'default concurrency must cap in-flight indexers at 2')

    // Verify custom concurrency = 3
    let activeCustom = 0
    let maxActiveCustom = 0
    const processedCustom: string[] = []
    await scheduleInboundMediaIndexing(items, {
      concurrency: 3,
      isSupportedMime: () => true,
      indexer: async (filePath) => {
        activeCustom += 1
        if (activeCustom > maxActiveCustom) maxActiveCustom = activeCustom
        await new Promise<void>((resolve) => setTimeout(resolve, 15))
        processedCustom.push(filePath)
        activeCustom -= 1
        return { status: 'indexed', chunksIndexed: 1 }
      },
    })
    assert.equal(processedCustom.length, 6)
    assert.equal(maxActiveCustom, 3, 'custom concurrency=3 must cap in-flight indexers at 3')
  })

  it('uses @openclaude/storage default isSupportedMediaMime and indexMediaFile fail-soft without custom overrides', async () => {
    const samplePng = join(paths.uploadsDir, `default-hook-${Date.now()}.png`)
    await writeFile(samplePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    createdUploadFiles.push(samplePng)

    const { host, warnings } = createTestHost()
    await scheduleInboundMediaIndexing(
      [
        { path: samplePng, mimeType: 'image/png', name: 'default.png' },
        { path: samplePng, mimeType: 'text/plain', name: 'ignored.txt' },
      ],
      { log: host.log },
    )
    assert.equal(warnings.length, 0)
  })
})
