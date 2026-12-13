/**
 * Asynchronous fail-soft inbound multimodal media indexing hook (OCV5-1225).
 *
 * Schedules background vector indexing for supported inbound attachments
 * (images, PDFs, audio, short videos) after `prepareInboundMedia` persists
 * them to disk, without ever blocking or failing the inbound chat turn.
 */
import * as storageNamespace from '@openclaude/storage'
import type { SavedMedia } from './types.js'

export const DEFAULT_INBOUND_MEDIA_INDEX_CONCURRENCY = 2

export interface MediaIndexLogger {
  debug?(msg: string, ctx?: Record<string, unknown>): void
  warn(msg: string, ctx?: Record<string, unknown>, err?: unknown): void
}

export type InboundMediaIndexer = (
  filePath: string,
  opts?: { mimeType?: string },
) => Promise<{ status: string; reason?: string; chunksIndexed?: number }>

export interface ScheduleInboundMediaIndexingOptions {
  log?: MediaIndexLogger
  indexer?: InboundMediaIndexer
  isSupportedMime?: (mimeType: string) => boolean
  concurrency?: number // 默认 2
}

export interface InboundMediaIndexingDefaults {
  indexer?: InboundMediaIndexer
  isSupportedMime?: (mimeType: string) => boolean
  concurrency?: number
}

const FALLBACK_SUPPORTED_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'application/pdf',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'video/mp4',
  'video/quicktime',
])

let configuredDefaults: InboundMediaIndexingDefaults = {}

export function configureInboundMediaIndexingDefaults(
  overrides: InboundMediaIndexingDefaults,
): () => void {
  const previous = configuredDefaults
  configuredDefaults = { ...overrides }
  return () => {
    configuredDefaults = previous
  }
}

export function resetInboundMediaIndexingDefaults(): void {
  configuredDefaults = {}
}

function fallbackIsSupportedMediaMime(mimeType: string): boolean {
  const normalized = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return FALLBACK_SUPPORTED_MIMES.has(normalized)
}

function isMimePredicate(fn: unknown): fn is (mimeType: string) => boolean {
  return typeof fn === 'function'
}

function isMediaIndexer(fn: unknown): fn is InboundMediaIndexer {
  return typeof fn === 'function'
}

function resolveDefaultIsSupportedMime(): (mimeType: string) => boolean {
  const fn: unknown = Reflect.get(storageNamespace, 'isSupportedMediaMime')
  return isMimePredicate(fn) ? fn : fallbackIsSupportedMediaMime
}

function resolveDefaultIndexer(): InboundMediaIndexer | null {
  const fn: unknown = Reflect.get(storageNamespace, 'indexMediaFile')
  return isMediaIndexer(fn) ? fn : null
}

function normalizeConcurrency(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) {
    return DEFAULT_INBOUND_MEDIA_INDEX_CONCURRENCY
  }
  return Math.floor(raw)
}

function safeDebug(
  log: MediaIndexLogger | undefined,
  msg: string,
  ctx?: Record<string, unknown>,
): void {
  if (!log?.debug) return
  try {
    log.debug(msg, ctx)
  } catch {
    return
  }
}

function safeWarn(
  log: MediaIndexLogger | undefined,
  msg: string,
  ctx?: Record<string, unknown>,
  err?: unknown,
): void {
  if (!log) return
  try {
    log.warn(msg, ctx, err)
  } catch {
    return
  }
}

async function indexSingleMediaItem(
  item: Pick<SavedMedia, 'path' | 'mimeType' | 'name'>,
  indexer: InboundMediaIndexer,
  log: MediaIndexLogger | undefined,
): Promise<void> {
  try {
    const res = await indexer(item.path, { mimeType: item.mimeType })
    if (res?.status === 'indexed') {
      safeDebug(log, 'inbound media indexed', {
        filePath: item.path,
        mimeType: item.mimeType,
        name: item.name,
        chunksIndexed: res.chunksIndexed,
      })
    } else if (res?.status) {
      safeDebug(log, 'inbound media index completed without new vectors', {
        filePath: item.path,
        mimeType: item.mimeType,
        name: item.name,
        status: res.status,
        reason: res.reason,
      })
    }
  } catch (err) {
    safeWarn(
      log,
      'inbound media background indexing failed',
      {
        filePath: item.path,
        mimeType: item.mimeType,
        name: item.name,
      },
      err,
    )
  }
}

async function runBoundedMediaIndexing(
  targets: readonly Pick<SavedMedia, 'path' | 'mimeType' | 'name'>[],
  indexer: InboundMediaIndexer,
  concurrency: number,
  log: MediaIndexLogger | undefined,
): Promise<void> {
  try {
    await new Promise<void>((resolve) => {
      setImmediate(resolve)
    })
    let cursor = 0
    const workerCount = Math.min(concurrency, targets.length)
    const runWorker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const current = targets[cursor]
        cursor += 1
        if (!current) break
        await indexSingleMediaItem(current, indexer, log)
      }
    }
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  } catch (err) {
    safeWarn(log, 'inbound media background indexing batch failed', undefined, err)
  }
}

export function scheduleInboundMediaIndexing(
  savedMedia: readonly Pick<SavedMedia, 'path' | 'mimeType' | 'name'>[],
  opts?: ScheduleInboundMediaIndexingOptions,
): Promise<void> {
  if (savedMedia.length === 0) {
    return Promise.resolve()
  }
  const log = opts?.log
  const isSupportedMime =
    opts?.isSupportedMime ?? configuredDefaults.isSupportedMime ?? resolveDefaultIsSupportedMime()
  const indexer = opts?.indexer ?? configuredDefaults.indexer ?? resolveDefaultIndexer()
  if (!isSupportedMime || !indexer) {
    return Promise.resolve()
  }
  const targets: Pick<SavedMedia, 'path' | 'mimeType' | 'name'>[] = []
  for (const item of savedMedia) {
    if (!item.path || typeof item.mimeType !== 'string') continue
    try {
      if (isSupportedMime(item.mimeType)) {
        targets.push(item)
      }
    } catch (err) {
      safeWarn(
        log,
        'inbound media mime support check failed',
        { filePath: item.path, mimeType: item.mimeType, name: item.name },
        err,
      )
    }
  }
  if (targets.length === 0) {
    return Promise.resolve()
  }
  const concurrency = normalizeConcurrency(opts?.concurrency ?? configuredDefaults.concurrency)
  return runBoundedMediaIndexing(targets, indexer, concurrency, log)
}
