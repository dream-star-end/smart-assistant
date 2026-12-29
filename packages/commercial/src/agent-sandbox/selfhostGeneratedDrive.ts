import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { SEALED_MAX_BYTES } from './coldGeneratedStore.js'
import { COLD_SEAL_OVERHEAD } from '../crypto/coldVolumeEnvelope.js'
import type { ColdVolumeFileBlobStore } from './coldVolumeFiles.js'

// No caller-specified binary, account, remote, file path, inherited secrets or
// shell. This identity and namespace are for the personal installation ONLY.
export const PERSONAL_GENERATED_ROOT = 'OpenClaude-Selfhost-Cold/v1/generated-ocv1'
const maxSize = SEALED_MAX_BYTES + COLD_SEAL_OVERHEAD

type Transfer = (verb: 'cat' | 'rcat', target: string, bytes?: Uint8Array) => Promise<Buffer>

// execFile errors include the command and stderr. Keep only the exit status.
function transferFailure(err: unknown) {
  const { code, killed } = (err ?? {}) as { code?: unknown; killed?: boolean }
  const exit = typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255
    ? `RCLONE_EXIT_${code}` : undefined
  return Object.assign(new Error('Personal Drive transfer did not complete'), {
    code: killed || code === 'ETIMEDOUT' ? 'RCLONE_TIMEOUT' : exit ?? 'RCLONE_IO',
  })
}

const transfer: Transfer = (verb, target, bytes) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/local/bin/rclone',
      [
        '--config',
        '/etc/openclaude/selfhost-drive/rclone.conf',
        '--retries',
        '1',
        '--timeout',
        '45s',
        '--contimeout',
        '10s',
        verb,
        target,
      ],
      {
        shell: false,
        timeout: 90000,
        killSignal: 'SIGKILL',
        maxBuffer: maxSize,
        encoding: 'buffer',
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C', HOME: '/root' },
      },
      (err, out) => {
        if (err) reject(err)
        else resolve(out)
      },
    )
    child.stdin?.on('error', reject)
    child.stdin?.end(bytes)
  })

function objectName(sha: string) {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('Invalid object digest')
  return 'gdrive:' + PERSONAL_GENERATED_ROOT + '/' + sha.slice(0, 2) + '/' + sha
}

export function personalGeneratedDrive(io: Transfer = transfer): ColdVolumeFileBlobStore | null {
  if (hostname() !== 'v3-dev-sg' && io === transfer) return null
  async function send(verb: 'cat' | 'rcat', target: string, bytes?: Uint8Array) {
    try {
      return await io(verb, target, bytes)
    } catch (err) {
      throw transferFailure(err)
    }
  }
  return {
    async storePhysicalObject(bytes, opts) {
      if (
        bytes.length <= COLD_SEAL_OVERHEAD ||
        bytes.length > maxSize ||
        Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'OCV1'
      )
        throw new Error('Only sealed generated results can use this backend')
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const keyId = opts?.objectKey ?? sha256
      await send('rcat', objectName(keyId), bytes)
      return { sha256, sizeBytes: bytes.length, storageUri: 'ocv1:' + sha256 }
    },
    async verifyTargetPhysicalObject(sha, opts) {
      const primaryKey = opts?.objectKey ?? sha
      let bytes: Buffer
      try {
        bytes = await send('cat', objectName(primaryKey))
      } catch (err) {
        if (!opts?.objectKey || opts.objectKey === sha) throw err
        // Backwards compatibility for legacy Drive objects stored under ciphertext digest.
        bytes = await send('cat', objectName(sha))
      }
      if (bytes.length > maxSize || createHash('sha256').update(bytes).digest('hex') !== sha)
        throw new Error('Drive object integrity failure')
      return bytes
    },
    async readPhysicalObject() {
      return null
    }, // never a plaintext legacy CAS
  }
}
