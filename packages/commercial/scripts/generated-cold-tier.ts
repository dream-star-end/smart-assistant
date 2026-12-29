#!/usr/bin/env tsx
/** Host-only worker. Default probe never enumerates volumes, opens a DB or touches cloud storage. */
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { pathToFileURL } from 'node:url'
import { verifyLocalLease } from '../../../ops/ocv5-308/model-release-operator.js'
import {
  COMMERCIAL_GCS_BUCKET,
  parseGcsVersion,
  putSealedGenerated,
  readGeneratedColdKey,
} from '../src/agent-sandbox/coldGeneratedStore.js'
import {
  DEFAULT_VOLUME_BASE_DIR,
  coldErrorCode,
  createColdVolumeFileBlobStoreFromEnv,
  defaultVolumeDataDirForUid,
  resolveColdVolumeFileR2ConfigFromEnv,
} from '../src/agent-sandbox/coldVolumeFiles.js'
import {
  GCS_ENDPOINT,
  GCS_PREFIX,
  commercialGeneratedGcs,
} from '../src/agent-sandbox/commercialGeneratedGcs.js'
import {
  PERSONAL_GENERATED_ROOT,
  personalGeneratedDrive,
} from '../src/agent-sandbox/selfhostGeneratedDrive.js'
import { closePool, getPool } from '../src/db/index.js'
import { getRuntimeChannel } from '../src/runtimeChannel.js'
import { scanGeneratedCandidates } from './lib/generatedColdCandidates.js'
import { type ColdProof, tierOneGenerated } from './lib/generatedTierFile.js'
import { generatedTierGate } from './lib/generatedTierGuard.js'
import { loadBackup, promoteBackup, saveBackup, volumeIdle } from './lib/generatedTierLedger.js'

const stateDir = '/var/lib/openclaude-generated-cold'
const policyPath = '/etc/openclaude/generated-cold.json'
type Policy = {
  gcsStage?: 'canary' | 'copy' | 'release'
  profile: 'selfhost' | 'commercial'
  hostUuid: string
  database: string
  hostname: string
  endpoint: string
  bucket: string
  prefix: string
  users: number[]
  expiresMs: number
  mode: 'copy' | 'release'
  restoreDrill: boolean
  proofs?: ColdProof[]
}
type Position = { next?: number; cursors: Record<string, string> }

async function privateJson<T>(filename: string): Promise<T> {
  const f = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await f.stat()
    if (
      !st.isFile() ||
      st.uid !== 0 ||
      st.nlink !== 1 ||
      (st.mode & 0o077) !== 0 ||
      st.size > 1024 * 1024
    )
      throw new Error('Invalid operator file')
    return JSON.parse(await f.readFile('utf8'))
  } finally {
    await f.close()
  }
}

function validateCommercialRecallProofs(p: Policy, now: number, gcsBucket?: string) {
  // An HTTP preview is not proof that the sandbox can open the original path.
  // Require the additional operator receipt *before* any commercial retirement.
  for (const proof of p.proofs ?? []) {
    const drill = proof?.agentRecall
    const validRef =
      typeof drill?.ref === 'string' &&
      (gcsBucket
        ? parseGcsVersion(drill.ref)?.bucket === gcsBucket
        : /^ocv1:[a-f0-9]{64}$/.test(drill.ref))
    if (
      !drill ||
      drill.via !== 'oc-archive-v1' ||
      !validRef ||
      drill.ref !== proof.restoredRef ||
      !/^[a-f0-9]{64}$/.test(drill.sha256) ||
      drill.sha256 !== proof.sha256 ||
      !Number.isSafeInteger(drill.checkedMs) ||
      drill.checkedMs <= 0 ||
      drill.checkedMs > now ||
      proof.expiresMs > drill.checkedMs + 86_400_000
    )
      throw new Error('Missing or invalid agent recall drill')
  }
}

export function parseTierPolicy(p: Policy, host: string, db: string, now: number) {
  if (
    !p ||
    !['selfhost', 'commercial'].includes(p.profile) ||
    !['copy', 'release'].includes(p.mode) ||
    p.hostname !== host ||
    !host ||
    !db ||
    p.database !== db ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(p.hostUuid) ||
    !Array.isArray(p.users) ||
    (!p.users.length && p.gcsStage !== 'canary') ||
    p.users.length > 1000 ||
    !p.users.every((u) => Number.isSafeInteger(u) && u > 0) ||
    new Set(p.users).size !== p.users.length ||
    !Number.isSafeInteger(p.expiresMs) ||
    p.expiresMs <= now ||
    !p.endpoint ||
    !p.bucket ||
    typeof p.prefix !== 'string' ||
    (p.mode === 'release' &&
      (p.restoreDrill !== true || !Array.isArray(p.proofs) || !p.proofs.length))
  )
    throw new Error('Invalid or expired enrollment')
  if (p.gcsStage !== undefined || p.endpoint === GCS_ENDPOINT) {
    const commonOk =
      p.profile === 'commercial' &&
      host !== 'v3-dev-sg' &&
      db !== 'openclaude_v5_selfhost' &&
      p.endpoint === GCS_ENDPOINT &&
      typeof p.bucket === 'string' &&
      COMMERCIAL_GCS_BUCKET.test(p.bucket) &&
      p.prefix === GCS_PREFIX &&
      p.expiresMs - now <= 3600000
    const stageOk =
      (p.gcsStage === 'canary' &&
        p.mode === 'copy' &&
        p.restoreDrill === false &&
        p.proofs === undefined &&
        p.users.length === 0) ||
      (p.gcsStage === 'copy' &&
        p.mode === 'copy' &&
        p.restoreDrill === false &&
        p.proofs === undefined &&
        p.users.length >= 1) ||
      (p.gcsStage === 'release' &&
        p.mode === 'release' &&
        p.restoreDrill === true &&
        Array.isArray(p.proofs) &&
        p.proofs.length > 0 &&
        p.users.length >= 1)
    if (!commonOk || !stageOk) throw new Error('Invalid commercial GCS enrollment')
    if (p.gcsStage === 'release') validateCommercialRecallProofs(p, now, p.bucket)
    return p
  }
  if (p.profile === 'selfhost') {
    if (
      p.endpoint !== 'drive:personal' ||
      p.bucket !== 'gdrive' ||
      p.prefix !== PERSONAL_GENERATED_ROOT ||
      db !== 'openclaude_v5_selfhost' ||
      host !== 'v3-dev-sg'
    )
      throw new Error('Wrong personal storage')
    return p
  }
  if (host === 'v3-dev-sg' || db === 'openclaude_v5_selfhost')
    throw new Error('Wrong commercial storage')
  if (p.mode === 'release') validateCommercialRecallProofs(p, now)
  const endpoint = new URL(p.endpoint)
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !(
      endpoint.protocol === 'https:' ||
      (endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(endpoint.hostname))
    )
  )
    throw new Error('Untrusted cold transport')
  return p
}

export function chooseNext(users: number[], next?: number) {
  const index = Math.max(
    0,
    users.findIndex((u) => u === next),
  )
  return { uid: users[index], next: users[(index + 1) % users.length] }
}

// Only operator-owned literals may be printed; third-party messages can contain credentials.
const safeReasons = new Set([
  'Invalid operator file', 'Invalid or expired enrollment', 'Wrong personal storage',
  'Wrong commercial storage', 'Untrusted cold transport', 'Wrong runtime',
  'Maintenance unavailable', 'Untrusted state directory', 'Recovery required',
  'Cold target mismatch', 'Ambiguous personal file store', 'Missing remote file store',
  'Cold key is not a private root-owned 32-byte file', 'Cold key length changed',
  'File or permissions changed', 'File changed during move', 'Recovery original changed',
  'Untrusted recovery directory', 'Cold readback mismatch', 'Cold plaintext mismatch',
  'Cold write mismatch', 'Cold object authentication failed',
  'Invalid commercial GCS enrollment', 'Wrong GCS authorization stage', 'GCS target mismatch',
  'Canary unavailable', 'Invalid GCS receipt', 'Invalid GCS upload response',
  'Commercial GCS identity unavailable', 'Commercial GCS transfer failed',
])

type TierContext = { uid?: number; relPath?: string }
export function tierFailure(err: unknown, context: TierContext = {}) {
  const reason = err instanceof Error && safeReasons.has(err.message) ? err.message : undefined
  return JSON.stringify({ event: 'generated-cold: paused', uid: context.uid, relPath: context.relPath,
    code: coldErrorCode(err), reason })
}

async function run(mode: string, context: TierContext) {
  const gate = () => generatedTierGate(DEFAULT_VOLUME_BASE_DIR)
  const first = await gate()
  if (mode === '--probe' || !first.eligible) return { mode, ...first }
  if (getRuntimeChannel() !== 'v5' || process.geteuid?.() !== 0) throw new Error('Wrong runtime')
  const raw = await privateJson<Policy>(policyPath)
  const pool = getPool()
  const identity = await pool.query<{ name: string }>('SELECT current_database() AS name')
  const p = parseTierPolicy(raw, hostname(), identity.rows[0]?.name, Date.now())
  async function authorized() {
    if (Date.now() >= p.expiresMs) return false
    if (p.profile === 'commercial') {
      await verifyLocalLease(pool, process.env.OC_V5_MANUAL_LEASE_NONCE ?? '')
      const state = await pool.query(
        "SELECT phase='stable' AND candidate_slot IS NULL AS ok FROM deploy_state WHERE singleton",
      )
      if (state.rowCount !== 1 || state.rows[0]?.ok !== true) return false
    }
    return true
  }
  if ((p.gcsStage === 'canary') !== (mode === '--gcs-canary'))
    throw new Error('Wrong GCS authorization stage')
  if (mode !== '--plan' && !(await authorized())) throw new Error('Maintenance unavailable')
  const d = await lstat(stateDir)
  if (
    (await realpath(stateDir)) !== stateDir ||
    !d.isDirectory() ||
    d.uid !== 0 ||
    (d.mode & 0o077) !== 0
  )
    throw new Error('Untrusted state directory')
  if ((await readdir(stateDir)).some((n) => n.startsWith('pending-')))
    throw new Error('Recovery required')
  const gcs =
    p.gcsStage && p.bucket === process.env.COMMERCIAL_FILE_COLD_GCS_BUCKET
      ? commercialGeneratedGcs(p.bucket, p.gcsStage === 'release' ? 'read' : 'copy')
      : null
  if (p.gcsStage && !gcs) throw new Error('GCS target mismatch')
  if (mode === '--gcs-canary') {
    // Never enumerate a user volume, modify a cursor or issue a release receipt here.
    if (!gcs || !(await gate()).eligible || !(await authorized()))
      throw new Error('Canary unavailable')
    const key = await readGeneratedColdKey()
    try {
      const bytes = randomBytes(65536)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const ref = await putSealedGenerated(
        gcs,
        bytes,
        {
          uid: 'synthetic',
          relPath: 'generated/gcs-canary.pdf',
          sha256,
        },
        key,
      )
      // Operator-only evidence for later reconciliation. This is a synthetic object.
      return { mode, synthetic: true, verifiedBytes: bytes.length, ref, releasedBytes: 0 }
    } finally {
      key.fill(0)
    }
  }
  const gcsReleaseBucket = p.gcsStage === 'release' ? p.bucket : undefined
  const positionFile =
    stateDir +
    (gcs ? (gcsReleaseBucket ? '/cursor-gcs-release.json' : '/cursor-gcs.json') : '/cursor.json')
  const pos = await privateJson<Position>(positionFile).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e
    return { cursors: {} } as Position
  })
  const { uid, next } = chooseNext(p.users, pos.next)
  context.uid = uid
  const volumeDataDir = defaultVolumeDataDirForUid(uid)
  const counters = {
    mode,
    visited: 0,
    candidates: 0,
    candidateBytes: 0,
    verified: 0,
    released: 0,
    releasedBytes: 0,
    skipped: 0,
  }
  const saveCursor = async () => {
    if (mode !== '--scheduled') return
    pos.next = next
    const tmp = `${positionFile}.${process.pid}`
    await writeFile(tmp, JSON.stringify(pos), { mode: 0o600, flag: 'wx' })
    await rename(tmp, positionFile)
  }
  if (!(await volumeIdle(pool, uid, p.hostUuid))) {
    await saveCursor()
    return { ...counters, reason: 'not_idle_or_not_local' }
  }
  const deadline = Date.now() + 90000
  const check = async () => Date.now() < deadline && (await gate()).eligible
  const page = await scanGeneratedCandidates({
    volumeDataDir,
    nowMs: Date.now(),
    maxEntries: 384,
    maxFiles: 4,
    cursor: pos.cursors[uid],
    shouldStop: async () => !(await check()),
  })
  counters.visited = page.visited
  counters.candidates = page.candidates.length
  counters.candidateBytes = page.candidates.reduce((a, f) => a + f.size, 0)
  if (mode === '--plan' || page.stopped) return { ...counters, stopped: page.stopped }
  const remote = gcs ? null : resolveColdVolumeFileR2ConfigFromEnv(process.env)
  if (
    !gcs &&
    p.profile === 'commercial' &&
    (!remote ||
      remote.bucket !== p.bucket ||
      remote.endpoint !== p.endpoint ||
      (remote.prefix ?? '') !== p.prefix)
  )
    throw new Error('Cold target mismatch')
  const configured = gcs ?? createColdVolumeFileBlobStoreFromEnv(process.env)
  if (p.profile === 'selfhost' && configured) throw new Error('Ambiguous personal file store')
  const store = p.profile === 'selfhost' ? personalGeneratedDrive() : configured
  if (!store) throw new Error('Missing remote file store')
  const key = await readGeneratedColdKey()
  try {
    const allowed = async () => (await check()) && (await authorized())
    for (const file of page.candidates) {
      context.relPath = file.relPath
      if (!(await allowed()) || !(await volumeIdle(pool, uid, p.hostUuid)))
        return { ...counters, stopped: true }
      const known = await loadBackup(
        pool,
        uid,
        file.relPath,
        gcsReleaseBucket ? { allowGcsBucket: gcsReleaseBucket } : !!gcs,
      )
      if (known === 'pinned') {
        counters.skipped++
        continue
      }
      const proof = p.proofs?.find((item) => item.uid === uid && item.relPath === file.relPath)
      if (gcsReleaseBucket && (!known || !proof)) {
        counters.skipped++
        continue
      }
      const result = await tierOneGenerated({
        uid,
        file,
        volumeDataDir,
        key,
        store,
        mode: p.mode === 'release' && proof ? 'release' : 'copy',
        proof,
        stagingRoot: stateDir,
        allowed,
        find: async () => known,
        save: (r) => saveBackup(pool, p.hostUuid, r),
        promote: (r, detach) =>
          promoteBackup(
            pool,
            p.hostUuid,
            r,
            detach,
            gcsReleaseBucket ? { allowGcsBucket: gcsReleaseBucket } : undefined,
          ),
      })
      counters[result]++
      if (result === 'released') counters.releasedBytes += file.size
    }
    context.relPath = undefined
    if (page.nextCursor) pos.cursors[uid] = page.nextCursor
    else delete pos.cursors[uid]
    await saveCursor()
    return counters
  } finally {
    key.fill(0)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2] ?? '--probe'
  if (
    !['--probe', '--plan', '--scheduled', '--gcs-canary'].includes(mode) ||
    process.argv.length > 3
  )
    throw new Error('Expected --probe, --plan, --scheduled or --gcs-canary')
  const context: TierContext = {}
  run(mode, context)
    .then((x) => console.log(JSON.stringify(x)))
    .catch(err => {
      console.error(tierFailure(err, context))
      process.exitCode = 1
    })
    .finally(async () => {
      if (mode !== '--probe') await closePool()
    })
}
