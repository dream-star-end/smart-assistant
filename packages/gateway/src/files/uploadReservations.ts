/** Shared upload layout, receiver contract and count bounds. No filesystem IO. */
import { createLimitRegistry } from '@openclaude/kernel'
import { dirname, join } from 'node:path'

const limits = createLimitRegistry()
limits.register({
  id: 'gateway.upload.chunks_per_file', domain: 'gateway.upload', owner: 'gateway',
  value: 128, unit: 'chunks', tier: 'L1_protocol', onHit: 'fail_loud',
  rationale: 'Reject uploads exceeding the part index bound before allocating resumable session state.',
})
export const MAX_UPLOAD_CHUNK_COUNT = limits.resolve('gateway.upload.chunks_per_file')
export const UPLOAD_ID_RE = /^[a-f0-9]{32}$/

export interface UploadRemoteTarget {
  hostUuid: string
  remoteUploadsDir: string
}

export interface UploadSessionMeta {
  uploadId: string
  userId: string
  filename: string
  size: number
  mimeType: string
  ext: string
  chunkBytes: number
  chunkCount: number
  createdAt: number
  received: number[]
  remote: UploadRemoteTarget | null
}

export function localSessionDir(uploadsDir: string): string {
  return join(dirname(uploadsDir), '.upload-sessions')
}

export function remoteSessionDir(personalUploadsDir: string): string {
  return join(dirname(personalUploadsDir), '.upload-sessions-remote')
}

export function metaFileName(uploadId: string): string {
  return `.upload-${uploadId}.json`
}

export function partFileName(uploadId: string, index: number): string {
  return `.part-${uploadId}-${index}`
}

export function confirmedReceived(meta: UploadSessionMeta, present: (index: number) => boolean): number[] {
  const out: number[] = []
  for (let index = 0; index < meta.chunkCount; index++) {
    if (!meta.received.includes(index)) continue
    if (!present(index)) continue
    out.push(index)
  }
  return out
}

export function remotePartUploadId(name: string): string | null {
  const match = /^\.part-([a-f0-9]{32})-\d+$/.exec(name)
  return match ? match[1] : null
}

export function isOrphanRemotePart(name: string, liveIds: ReadonlySet<string>): boolean {
  const id = remotePartUploadId(name)
  if (!id) return false
  return !liveIds.has(id)
}

export interface UploadSessionFiles {
  freshUploadIds(dir: string, now?: number): Set<string> | null
  sumUploadReservationBytes(uploadsDir: string, sessionDir: string): number
  remoteReservationRemainder(sessionDir: string, target: UploadRemoteTarget): number
  newUploadId(): string
  readMeta(dir: string, uploadId: string): UploadSessionMeta | null
  writeMeta(dir: string, meta: UploadSessionMeta): void
  listReceived(dir: string, meta: UploadSessionMeta): number[]
  markChunkReceived(dir: string, meta: UploadSessionMeta, index: number): void
  writeLocalPart(dir: string, meta: UploadSessionMeta, index: number, body: Buffer): 'stored' | 'idempotent'
  deleteSessionFiles(dir: string, uploadId: string, chunkCount: number): void
}
