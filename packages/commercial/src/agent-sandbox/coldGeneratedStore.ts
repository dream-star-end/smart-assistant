import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import {
  COLD_SEAL_OVERHEAD,
  type ColdContext,
  coldObjectKey,
  openColdObject,
  sealColdObject,
} from '../crypto/coldVolumeEnvelope.js'
import type { ColdVolumeFileBlobStore } from './coldVolumeFiles.js'

export const SEALED_GENERATED_PREFIX = 'ocv1:'
export const SEALED_MAX_BYTES = 512 * 1024 * 1024
export const GCS_REF_PREFIX = 'ocv1:gcs:'
export const COMMERCIAL_GCS_BUCKET = /^oc-commercial-[a-z0-9][a-z0-9-]{0,47}[a-z0-9]$/
export type GcsVersion = { bucket: string; generation: string; sha: string }

// A decimal generation is a string throughout. Never round it through a JS number.
export function parseGcsVersion(ref: string): GcsVersion | null {
  if (!ref.startsWith(GCS_REF_PREFIX) || ref.length > 160) return null
  const parts = ref.slice(GCS_REF_PREFIX.length).split(':')
  const [bucket, generation, sha] = parts
  if (
    parts.length !== 3 ||
    !COMMERCIAL_GCS_BUCKET.test(bucket) ||
    !/^[1-9][0-9]{0,19}$/.test(generation) ||
    !/^[a-f0-9]{64}$/.test(sha)
  )
    return null
  return { bucket, generation, sha }
}

export function isGeneratedRef(ref: string): boolean {
  return /^ocv1:[a-f0-9]{64}$/.test(ref) || parseGcsVersion(ref) !== null
}

const KEY_FILE = '/etc/openclaude/generated-cold.v1.key'

// Provisioned independently on each host; no generated default, env secret or
// derivation from an existing credential. Backup custody is an enrolment prerequisite.
export async function readGeneratedColdKey(): Promise<Buffer> {
  const f = await open(KEY_FILE, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await f.stat()
    if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o077) !== 0 || st.size !== 32)
      throw new Error('Cold key is not a private root-owned 32-byte file')
    const key = await f.readFile()
    if (key.length !== 32) throw new Error('Cold key length changed')
    return key
  } finally {
    await f.close()
  }
}

const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex')

export async function readSealedGenerated(
  store: ColdVolumeFileBlobStore,
  ref: string,
  ctx: ColdContext,
  size: number,
  key: Buffer,
): Promise<Buffer> {
  if (
    !isGeneratedRef(ref) ||
    !ctx.relPath.startsWith('generated/') ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > SEALED_MAX_BYTES
  )
    throw new Error('Invalid sealed file reference')
  const version = parseGcsVersion(ref)
  const sha = version?.sha ?? ref.slice(SEALED_GENERATED_PREFIX.length)
  const objectKey = coldObjectKey(ctx, key)
  // A local fallback copy must never count as proof that the remote still exists.
  const payload = version
    ? await store.readGcsGeneration?.(version, size + COLD_SEAL_OVERHEAD, { objectKey })
    : await store.verifyTargetPhysicalObject?.(sha, { objectKey })
  if (!payload || payload.length !== size + COLD_SEAL_OVERHEAD || digest(payload) !== sha)
    throw new Error('Cold readback mismatch')
  const plain = openColdObject(payload, ctx, key)
  if (plain.length !== size || digest(plain) !== ctx.sha256)
    throw new Error('Cold plaintext mismatch')
  return plain
}

export async function putSealedGenerated(
  store: ColdVolumeFileBlobStore,
  bytes: Buffer,
  ctx: ColdContext,
  key: Buffer,
  opts?: { onUploaded?: (ref: string) => Promise<void> | void },
): Promise<string> {
  if (
    (!store.verifyTargetPhysicalObject && !store.readGcsGeneration) ||
    !ctx.relPath.startsWith('generated/') ||
    !bytes.length ||
    bytes.length > SEALED_MAX_BYTES
  )
    throw new Error('Invalid cold archive target')
  const objectKey = coldObjectKey(ctx, key)
  const payload = sealColdObject(bytes, ctx, key)
  const sha = digest(payload)
  const receipt = await store.storePhysicalObject(payload, { objectKey })
  if (receipt.sha256 !== sha || receipt.sizeBytes !== payload.length)
    throw new Error('Cold write mismatch')
  const ref = store.readGcsGeneration ? receipt.storageUri : SEALED_GENERATED_PREFIX + sha
  if (store.readGcsGeneration && parseGcsVersion(ref)?.sha !== sha)
    throw new Error('Invalid GCS receipt')
  await opts?.onUploaded?.(ref)
  await readSealedGenerated(store, ref, ctx, bytes.length, key)
  return ref
}
