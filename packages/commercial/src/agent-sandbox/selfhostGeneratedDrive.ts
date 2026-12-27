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
        if (err) reject(new Error('Personal Drive transfer did not complete'))
        else resolve(out)
      },
    )
    child.stdin?.on('error', () => reject(new Error('Personal Drive stream interrupted')))
    child.stdin?.end(bytes)
  })

function objectName(sha: string) {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('Invalid object digest')
  return 'gdrive:' + PERSONAL_GENERATED_ROOT + '/' + sha.slice(0, 2) + '/' + sha
}

export function personalGeneratedDrive(io: Transfer = transfer): ColdVolumeFileBlobStore | null {
  if (hostname() !== 'v3-dev-sg' && io === transfer) return null
  return {
    async storePhysicalObject(bytes) {
      if (
        bytes.length <= COLD_SEAL_OVERHEAD ||
        bytes.length > maxSize ||
        Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'OCV1'
      )
        throw new Error('Only sealed generated results can use this backend')
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      await io('rcat', objectName(sha256), bytes)
      return { sha256, sizeBytes: bytes.length, storageUri: 'ocv1:' + sha256 }
    },
    async verifyTargetPhysicalObject(sha) {
      const bytes = await io('cat', objectName(sha))
      if (bytes.length > maxSize || createHash('sha256').update(bytes).digest('hex') !== sha)
        throw new Error('Drive object integrity failure')
      return bytes
    },
    async readPhysicalObject() {
      return null
    }, // never a plaintext legacy CAS
  }
}
