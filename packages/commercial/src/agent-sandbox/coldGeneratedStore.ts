import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import type { ColdVolumeFileBlobStore } from './coldVolumeFiles.js'
import {
  COLD_SEAL_OVERHEAD,
  type ColdContext,
  openColdObject,
  sealColdObject,
} from '../crypto/coldVolumeEnvelope.js'

export const SEALED_GENERATED_PREFIX = 'ocv1:'
export const SEALED_MAX_BYTES = 64 * 1024 * 1024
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
    !/^ocv1:[a-f0-9]{64}$/.test(ref) ||
    !ctx.relPath.startsWith('generated/') ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > SEALED_MAX_BYTES ||
    !store.verifyTargetPhysicalObject
  )
    throw new Error('Invalid sealed file reference')
  const sha = ref.slice(SEALED_GENERATED_PREFIX.length)
  // A local fallback copy must never count as proof that the remote still exists.
  const payload = await store.verifyTargetPhysicalObject(sha)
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
): Promise<string> {
  if (
    !store.verifyTargetPhysicalObject ||
    !ctx.relPath.startsWith('generated/') ||
    !bytes.length ||
    bytes.length > SEALED_MAX_BYTES
  )
    throw new Error('Invalid cold archive target')
  const payload = sealColdObject(bytes, ctx, key)
  const sha = digest(payload)
  const receipt = await store.storePhysicalObject(payload)
  if (receipt.sha256 !== sha || receipt.sizeBytes !== payload.length)
    throw new Error('Cold write mismatch')
  const ref = SEALED_GENERATED_PREFIX + sha
  await readSealedGenerated(store, ref, ctx, bytes.length, key)
  return ref
}
