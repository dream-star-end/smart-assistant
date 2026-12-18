import { strict as assert } from "node:assert"
import { generateKeyPairSync, createHash, sign } from "node:crypto"
import { test } from "node:test"
import {
  BOOT_DOMAIN, canonical, digest, validateBindings, verifyDecision, SINGLE_SELF, selfNodeId,
  type BindingRow, type MoveHeader,
} from "./hostMoveProof.js"

const host = "22222222-2222-2222-2222-222222222222"
const source = "11111111-1111-1111-1111-111111111111"
const row: BindingRow = {
  uid: 7, row: 42, stamp: 1700000000111222, credential: "c".repeat(64),
  contents: {} as BindingRow["contents"], physical: {} as BindingRow["physical"],
}
for (const [idx, key] of (["data", "proj", "codex", "userlocal", "userconfig"] as const).entries()) {
  row.contents[key] = "e".repeat(64)
  row.physical[key] = {
    name: "oc-v5-" + key + "-u7", created: "2026-10-01T00:00:00Z",
    changedNs: "1798231554123456789", device: "89", inode: String(9812 + idx), labelsSha256: "b".repeat(64),
  }
}

function makeHeader(rows: BindingRow[]): MoveHeader {
  const approval = {
    domain: "oc-v5-offline-pg-admission/v1", mode: "standby",
    cluster: { oid: "123", system: "1234567", major: 16, user: "restore_admin" },
    issuer: "1".repeat(64), epoch: 55, instance: "a".repeat(64), job: "b".repeat(64),
    targetHost: host, sourceHost: source, target: "2".repeat(64), users: rows.length,
    bindingsSha256: digest(rows),
    ownersSha256: digest(rows.map(r => ({ row: r.row, uid: r.uid, stamp: r.stamp, host: source, eligible: true }))),
  }
  return { receipt: digest(approval), approval, count: rows.length, observed: new Date("2026-10-02") }
}

test("rebind binds five distinct physical roots and the exact previous installed row", () => {
  const header = makeHeader([row])
  const owner = validateBindings(header, [row], "123", host).get(7)!
  assert.equal(owner.priorId, "42")
  assert.equal(owner.priorHost, source)
  assert.equal(owner.priorStamp, String(row.stamp))
  assert.equal(owner.roots.data.changedNs, "1798231554123456789")
  assert.throws(() => validateBindings(header, [], "123", host))
  assert.throws(() => validateBindings(header, [row], "124", host))
  assert.throws(() => validateBindings(header, [row], "123", source))
  assert.throws(() => validateBindings(header, [{ ...row, uid: 8 }], "123", host))
  assert.throws(() => validateBindings(header, [{ ...row, stamp: row.stamp + 1 }], "123", host))
  const swapped = structuredClone(row)
  swapped.physical.data.inode = swapped.physical.codex.inode
  assert.throws(() => validateBindings(makeHeader([swapped]), [swapped], "123", host))
  const missing = structuredClone(row)
  Reflect.deleteProperty(missing.physical, "proj")
  assert.throws(() => validateBindings(makeHeader([missing]), [missing], "123", host))
  assert.throws(() => canonical(2 ** 60))
})

test("one self FK still requires two exact physical node keys in a separate signed domain", () => {
  const base = makeHeader([row])
  const from = "5".repeat(64)
  const a = { ...base.approval, source: from, domain: SINGLE_SELF, logicalSelf: source,
    sourceHost: selfNodeId(base.approval.instance, source, from),
    targetHost: selfNodeId(base.approval.instance, source, base.approval.target) }
  const read = (approval: typeof a, local = source) =>
    validateBindings({ ...base, approval, receipt: digest(approval) }, [row], "123", local)
  assert.equal(read(a).get(7)?.priorHost, source)
  assert.throws(() => read(a, host))
  for (const change of [{ source: a.target }, { instance: "9".repeat(64) },
    { sourceHost: a.targetHost }, { targetHost: host }, { logicalSelf: host },
    { domain: base.approval.domain, targetHost: source }, { mode: "rehearsal" }]) {
    assert.throws(() => read({ ...a, ...change }))
  }
})

test("only a live Ed25519 response for this boot, receipt and writer epoch is valid", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const pem = Buffer.from(publicKey.export({ type: "spki", format: "pem" }))
  const issuer = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex")
  const request = { domain: BOOT_DOMAIN, boot: digest("boot"), target: digest("node"),
    instance: digest("instance"), job: digest("job"), epoch: 56, receipt: digest("receipt") }
  const bytes = Buffer.from(canonical({ ...request, expires: 1010, event: digest("committed") }))
  const reply = { body: bytes.toString("base64"), signature: sign(null, bytes, privateKey).toString("base64") }
  verifyDecision(request, reply, pem, issuer, 1000)
  for (const changed of [{ epoch: 54 }, { boot: digest("next") }, { target: digest("source") },
    { receipt: digest("other") }, { instance: digest("new") }, { job: digest("new") }]) {
    assert.throws(() => verifyDecision({ ...request, ...changed }, reply, pem, issuer, 1000))
  }
  assert.throws(() => verifyDecision(request, reply, pem, issuer, 1010))
  assert.throws(() => verifyDecision(request, reply, pem, issuer, 950))
  assert.throws(() => verifyDecision(request, reply, pem, digest("wrong"), 1000))
  assert.throws(() => verifyDecision(request, { ...reply, signature: "" }, pem, issuer, 1000))
})
