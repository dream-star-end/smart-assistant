/** Wire format shared with scripts/host-move/rebind.py and startup_guard.py. */
import { createHash, createPublicKey, verify } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import type { V3VolumeBundle } from "./types.js"

export const BOOT_DOMAIN = "oc-v5-master-start/v1"
const HASH = /^[0-9a-f]{64}$/
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const ROLES = ["data", "proj", "codex", "userlocal", "userconfig"] as const
type Role = typeof ROLES[number]
const ROLE_KEY: Record<keyof V3VolumeBundle, Role> = {
  data: "data", projects: "proj", codex: "codex", userLocal: "userlocal", userConfig: "userconfig",
}
type Physical = {
  name: string; created: string; labelsSha256: string; changedNs: string; device: string; inode: string
}
export type BindingRow = {
  uid: number; row: number; stamp: number; credential: string
  physical: Record<Role, Physical>; contents: Record<Role, string>
}
export type MoveHeader = {
  receipt: string; observed: Date; count: number; approval: {
    domain: string; mode: string; epoch: number; instance: string; job: string
    issuer: string; target: string; targetHost: string; sourceHost: string
    source?: string; logicalSelf?: string
    ownersSha256: string; bindingsSha256: string; users: number
    cluster: { oid: string; system: string; major: number; user: string }
  }
}
export type BootRequest = {
  domain: string; boot: string; instance: string; job: string; epoch: number
  target: string; receipt: string
}
export type ResumedOwner = {
  host: string; priorHost: string; priorId: string; priorStamp: string
  observedAt: number; roots: BindingRow["physical"]
}

export function requireProof(value: unknown, reason: string): asserts value {
  if (!value) throw new Error("host move blocked: " + reason)
}

// Python canonical(): sorted keys and ASCII JSON. Never round PG's nanosecond
// timestamps through JS Number. The SQL reader projects them as decimal strings.
export function canonical(value: unknown): string {
  if (typeof value === "number") requireProof(Number.isSafeInteger(value), "unsafe integer")
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]"
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>
    return "{" + Object.keys(obj).sort().map(k => canonical(k) + ":" + canonical(obj[k])).join(",") + "}"
  }
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
}

export function digest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex")
}

export const SINGLE_SELF = "oc-v5-single-self-admission/v2"

// Match self_node.endpoint exactly. The two physical UUIDv8 keys never
// replace the logical compute_hosts.id used by existing container FKs.
export function selfNodeId(instance: string, logical: string, machine: string): string {
  const hex = digest(["oc-v5-self-node/v2", instance, logical, machine])
  const variant = ((parseInt(hex[16]!, 16) & 3) | 8).toString(16)
  return [hex.slice(0, 8), hex.slice(8, 12), "8"+hex.slice(13, 16),
    variant+hex.slice(17, 20), hex.slice(20, 32)].join("-")
}

function previousOwner(a: MoveHeader["approval"], host: string): string {
  if (a.domain === SINGLE_SELF) {
    requireProof(a.logicalSelf === host && !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(host)
      && typeof a.source === "string" && HASH.test(a.source) && a.source !== a.target
      && [a.instance, a.source, a.target].every(v => !/^0+$/.test(v))
      && a.sourceHost === selfNodeId(a.instance, host, a.source)
      && a.targetHost === selfNodeId(a.instance, host, a.target)
      && new Set([a.sourceHost, a.targetHost, host]).size === 3, "wrong physical node pair")
    return host
  }
  requireProof(a.domain === "oc-v5-offline-pg-admission/v1" && a.logicalSelf === undefined
    && a.targetHost === host && a.targetHost !== a.sourceHost, "wrong compute host pair")
  return a.sourceHost
}

export function validateBindings(header: MoveHeader, rows: BindingRow[], oid: string, host: string) {
  const a = header.approval
  requireProof(a.mode === "standby" && a.cluster.oid === oid &&
    UUID.test(host) && UUID.test(a.sourceHost) && a.epoch > 0 && Number.isSafeInteger(a.epoch + 1) &&
    [a.target, a.job, a.instance, a.issuer].every(h => typeof h === "string" && HASH.test(h)) &&
    header.receipt === digest(a), "wrong cluster or approval")
  requireProof(rows.length === header.count && rows.length === a.users && rows.length > 0 &&
    Number.isFinite(header.observed.getTime()) && digest(rows) === a.bindingsSha256, "incomplete batch")
  const priorHost = previousOwner(a, host)
  const previous = rows.map(row => ({
    uid: row.uid, row: row.row, host: priorHost, stamp: row.stamp, eligible: true,
  }))
  requireProof(digest(previous) === a.ownersSha256, "owner history")
  const map = new Map<number, ResumedOwner>()
  const inodes = new Set<string>()
  for (const row of rows) {
    requireProof(Number.isSafeInteger(row.uid) && row.uid > 0 && !map.has(row.uid) &&
      Number.isSafeInteger(row.row) && row.row > 0 && Number.isSafeInteger(row.stamp) &&
      HASH.test(row.credential) && Object.keys(row.physical).length === 5 &&
      Object.keys(row.contents).length === 5, "invalid user binding")
    for (const key of ROLES) {
      const root = row.physical[key]
      const pair = root.device + ":" + root.inode
      requireProof(root.name === "oc-v5-" + key + "-u" + row.uid &&
        [root.device, root.inode, root.changedNs].every(n => typeof n === "string" && /^[1-9]\d*$/.test(n)) &&
        !inodes.has(pair) && HASH.test(root.labelsSha256) && HASH.test(row.contents[key]) &&
        Date.parse(root.created) <= header.observed.getTime(), "invalid volume binding")
      inodes.add(pair)
    }
    map.set(row.uid, { host, priorHost, priorId: String(row.row),
      priorStamp: String(row.stamp), roots: row.physical, observedAt: header.observed.getTime() })
  }
  return map
}

export function verifyDecision(request: BootRequest, reply: { body: string; signature: string },
                               publicKey: Buffer, issuer: string, now: number) {
  const publicObject = createPublicKey(publicKey)
  const der = publicObject.export({ format: "der", type: "spki" })
  const raw = Buffer.from(reply.body, "base64")
  requireProof(publicObject.asymmetricKeyType === "ed25519" &&
    createHash("sha256").update(der).digest("hex") === issuer && raw.length <= 4096 &&
    verify(null, raw, publicObject, Buffer.from(reply.signature, "base64")), "invalid startup authority")
  const decision = JSON.parse(raw.toString("utf8"))
  requireProof(HASH.test(decision.event) && Number.isSafeInteger(decision.expires) &&
    decision.expires > now && decision.expires <= now + 45 &&
    canonical({ ...request, expires: decision.expires, event: decision.event }) === raw.toString("utf8"),
    "stale or mismatched startup decision")
}

export async function matchesReboundVolume(owner: ResumedOwner, role: keyof V3VolumeBundle,
    info: { Name: string; Labels?: unknown; CreatedAt?: string; Mountpoint?: string },
    firstUse: boolean): Promise<boolean> {
  const expected = owner.roots[ROLE_KEY[role]]
  if (!expected || !info.Labels || info.Name !== expected.name ||
      info.CreatedAt !== expected.created || digest(info.Labels) !== expected.labelsSha256) return false
  const path = "/var/lib/docker/volumes/" + expected.name + "/_data"
  if (info.Mountpoint !== path || await realpath(path) !== path) return false
  const st = await lstat(path, { bigint: true })
  // Root ctime changes with legitimate writes after the first successful
  // installation. Inode, device, labels and Docker creation stay pinned.
  return st.isDirectory() && String(st.dev) === expected.device && String(st.ino) === expected.inode &&
    (!firstUse || String(st.ctimeNs) === expected.changedNs)
}
