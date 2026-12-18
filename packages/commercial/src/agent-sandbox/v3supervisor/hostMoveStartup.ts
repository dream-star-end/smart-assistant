/** Selfhost-only, before migrations/schedulers. Empty installations have no broker dependency. */
import { createHash, randomBytes } from "node:crypto"
import { lstat, readFile, realpath } from "node:fs/promises"
import { createConnection } from "node:net"
import type { Pool } from "pg"
import {
  BOOT_DOMAIN, requireProof, validateBindings, verifyDecision,
  type BindingRow, type BootRequest, type MoveHeader, type ResumedOwner,
} from "./hostMoveProof.js"

const AUTHORITY = "/etc/openclaude/host-move-authority.pem"
const BROKER = "/run/openclaude-v5-selfhost/move/activation.sock"
type Admitted = { target: string; owners: Map<number, ResumedOwner> }
const admitted = new WeakMap<Pool, Admitted>()

export function reboundOwner(pool: Pool, uid: number, host: string): ResumedOwner | undefined {
  const active = admitted.get(pool)
  if (!active) return
  requireProof(active.target === host, "different supervisor host")
  return active.owners.get(uid)
}

async function publicAnchor(): Promise<Buffer | undefined> {
  const st = await lstat(AUTHORITY).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined
    throw err
  })
  if (!st) return
  requireProof(st.isFile() && st.uid === 0 && !(st.mode & 0o022) && st.size <= 4096 &&
    await realpath(AUTHORITY) === AUTHORITY, "untrusted local anchor")
  return readFile(AUTHORITY)
}

export async function machineIdentity(): Promise<string> {
  const id = (await readFile("/etc/machine-id", "utf8")).trim()
  const [kind, body] = (await readFile("/etc/ssh/ssh_host_ed25519_key.pub", "utf8")).trim().split(/\s+/)
  requireProof(/^[a-f0-9]{32}$/.test(id) && !/^0+$/.test(id) && body && kind === "ssh-ed25519",
    "incomplete host identity")
  const key = Buffer.from(body, "base64")
  requireProof(key.length === 51 && key.subarray(0, 19).toString("hex") === "0000000b7373682d6564323535313900000020",
    "invalid SSH identity")
  return createHash("sha256").update("oc-v5-target-restore/v1:" + id).update(key).digest("hex")
}

async function broker(request: BootRequest): Promise<{ body: string; signature: string }> {
  const st = await lstat(BROKER)
  requireProof(st.isSocket() && st.uid === 0 && !(st.mode & 0o077) &&
    await realpath(BROKER) === BROKER, "untrusted local broker")
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: BROKER })
    const timer = setTimeout(() => socket.destroy(new Error("move authority unavailable")), 45_000)
    const chunks: Buffer[] = []
    let total = 0
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"))
    socket.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > 8192) socket.destroy(new Error("oversize startup decision"))
      else chunks.push(chunk)
    })
    socket.on("error", reject)
    socket.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))) }
      catch { reject(new Error("invalid startup response")) }
    })
    socket.on("close", () => {
      clearTimeout(timer)
      reject(new Error("move authority disconnected"))
    })
  })
}

const HEADER = `SELECT b.receipt_sha256 AS receipt,b.approval,b.user_count AS count,
       b.consumed_at AS observed,
       (SELECT id::text FROM public.compute_hosts WHERE name='self') AS host
  FROM public.v5_move_batches b ORDER BY epoch DESC LIMIT 1`
const ROWS = `SELECT user_id::float8 AS uid,prior_container_row::float8 AS row,
       prior_observed_us::float8 AS stamp,credential_sha256 AS credential,contents,
       (SELECT jsonb_object_agg(key,value || jsonb_build_object(
          'device', value->>'device', 'inode',value->>'inode','changedNs',value->>'changedNs'))
        FROM jsonb_each(physical)) AS physical
  FROM public.v5_move_bindings WHERE receipt_sha256=$1 ORDER BY user_id`

async function readLedger(pool: Pool, anchor: Buffer | undefined) {
  const client = await pool.connect()
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    const { rows: [status] } = await client.query<{
      oid: string; name: string; batches: boolean; bindings: boolean; recovery: boolean
    }>(`SELECT oid::text AS oid, current_database() AS name,pg_is_in_recovery() AS recovery,
              to_regclass('public.v5_move_batches') IS NOT NULL AS batches,
              to_regclass('public.v5_move_bindings') IS NOT NULL AS bindings
         FROM pg_database WHERE datname=current_database()`)
    requireProof(status && !status.name.startsWith("oc_move_") &&
      status.batches === status.bindings, "offline or incomplete target")
    if (!status.batches) {
      requireProof(!anchor, "unprovisioned ledger")
      return
    }
    const { rows: [header] } = await client.query<MoveHeader & { host: string }>(HEADER)
    if (!header) {
      const { rowCount } = await client.query("SELECT 1 FROM public.v5_move_bindings LIMIT 1")
      requireProof(!anchor && rowCount === 0, "missing batch")
      return
    }
    requireProof(anchor && !status.recovery && status.name === "openclaude_v5_selfhost",
      "untrusted or unpublished target")
    const { rows } = await client.query<BindingRow>(ROWS, [header.receipt])
    return { header, owners: validateBindings(header, rows, status.oid, header.host) }
  } finally {
    try { await client.query("ROLLBACK") }
    finally { client.release() }
  }
}

export async function verifyHostMoveBeforeStart(pool: Pool): Promise<void> {
  admitted.delete(pool)
  const anchor = await publicAnchor()
  const snapshot = await readLedger(pool, anchor)
  if (!snapshot) return
  const { header: { approval: a, receipt, host } } = snapshot
  requireProof(anchor && await machineIdentity() === a.target, "wrong machine")
  const request = { domain: BOOT_DOMAIN, boot: randomBytes(32).toString("hex"), target: a.target,
    instance: a.instance, job: a.job, epoch: a.epoch + 1, receipt }
  // Never wait for external witnesses while a PG client/transaction is held.
  const reply = await broker(request)
  const after = await readLedger(pool, anchor)
  requireProof(after?.header.receipt === receipt && after.header.host === host,
    "admission changed while starting")
  verifyDecision(request, reply, anchor, a.issuer, Date.now()/1000)
  admitted.set(pool, { target: host, owners: after.owners })
}
