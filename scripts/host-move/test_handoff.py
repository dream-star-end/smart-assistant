"""Durable, concurrent registry exercise. No production writers, keys or endpoints."""
import base64
import concurrent.futures
import json
from pathlib import Path
import secrets
import sqlite3
import subprocess as sp
import sys
import tempfile
import time
import unittest
from unittest import mock

from handoff import enroll, enrollment, locked, ZERO
from handoff_policy import ROLES, attestation
from proofs import pin
import outbox_proof
import drain_proof
import cron_proof
import cron_window_proof
from proofs import key_bytes
from database_proof import TABLES, DOMAIN as PROOF_DOMAIN
from machine_identity import DOMAIN
from admission_proof import admitted_restore
from rebind import admission
import startup_guard
from activation_relay import validate_request, verify_reply
from checkout import document
from volume_proof import roster
from snapshot import Refused, canonical, digest


def sha():
    return secrets.token_hex(32)


class RegistryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.keys = Path(tmp.name)
        self.root = self.keys / "authority"
        self.root.mkdir(mode=0o700)
        pins = {}
        for role in ROLES:
            key, pub = self.keys / (role + ".key"), self.keys / (role + ".pub")
            sp.check_call(["openssl", "genpkey", "-algorithm", "Ed25519", "-out", key])
            sp.check_call(["openssl", "pkey", "-in", key, "-pubout", "-out", pub])
            pins[role] = pin(pub)
        self.cfg = {"edition": "selfhost", "instance": sha(), "first": sha(), "second": sha(),
                    "epoch": 8, "pins": pins}
        self.path = self.keys / "config.json"
        self.path.write_bytes(canonical(self.cfg))
        doc = enrollment(self.root, self.cfg)
        signature = self.sign("authority", doc)
        enroll(self.root, self.keys, self.cfg, signature)
        self.cli = [sys.executable, "-B", str(Path(__file__).with_name("handoff.py")),
                    "--root", str(self.root), "--keys", str(self.keys), "--config", str(self.path)]

    def sign(self, role, doc, newline=False):
        with tempfile.NamedTemporaryFile(dir=self.keys) as f:
            f.write(canonical(doc) + (b"\n" if newline else b""))
            f.flush()
            return sp.check_output(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey",
                                    self.keys / (role + ".key"), "-in", f.name])

    def tx(self, audit=False):
        return locked(self.root, self.keys, self.cfg, audit)

    def read(self):
        with self.tx() as j:
            return j.status()

    def plan(self):
        s = self.read()
        writer = s["registeredWriter"]
        peer = self.cfg["second"] if writer == self.cfg["first"] else self.cfg["first"]
        now = int(time.time())
        return {"edition": self.cfg["edition"], "instance": self.cfg["instance"], "epoch": s["epoch"],
                "source": writer, "target": peer, "job": sha(), "scopeSha256": sha(),
                "kitSha256": sha(), "release": "a"*40, "windowStart": now-5, "windowEnd": now+3600}

    def start(self, action, data=None):
        if data is None and action == "plan":
            data = self.plan()
        if data is None and action == "seal":
            data = {"checkpoint": sha(), "manifestSha256": sha(), "fenceSha256": self.read()["fenceSha256"]}
        with self.tx() as j:
            return j.begin(action, sha(), j.head, data or {})

    def make_readback(self):
        # Synthetic target attestation for the controller unit tests. The
        # bootstrap suite additionally consumes an actual sandbox readback.
        with self.tx() as j:
            plan, seal = j.state["plan"], j.state["seal"]
        ctx = {"version": 1, "checkpoint": seal["checkpoint"], "source": plan["source"],
               "target": plan["target"], "edition": "selfhost", "release": plan["release"],
               "planSha256": digest(canonical(plan)), "fenceSha256": seal["fenceSha256"], "uids": [7]}
        baseline = dict(rows={k: 1 for k in (*TABLES, "sequences")}, pgBytes=100,
                        scope=dict(domain=PROOF_DOMAIN, tables=len(TABLES), partitions=0,
                                   records=len(TABLES), sequences=1, extensions=1),
                        sourceContentSha256=sha(), dataSha256=sha(),
                        arch="x86_64", pgMajor=16, checkpoint=seal["checkpoint"], contentSha256=sha())
        settled = outbox_proof.inventory(ctx, True, [])
        cron = cron_proof.report(ctx, seal["manifestSha256"], dict.fromkeys(cron_proof.FIELDS, 0))
        window = cron_window_proof.report(plan, ctx, seal["manifestSha256"], cron, sha(), sha(),
                                          dict(dict.fromkeys(cron_window_proof.FIELDS,0), owners=1))
        spec = {**seal, "cronWindow":window, "cronWindowSig":self.sign("first",window,True).hex(),
                "cronWindowKey":key_bytes(self.keys/"first.pub").hex(), "cron": cron, "outbox": settled, "domain": DOMAIN, "mode": "standby", "edition": "selfhost",
                "identity": {"target": plan["target"]}, "source": plan["source"],
                "release": plan["release"], "planSha256": digest(canonical(plan)),
                "contextSha256": digest(canonical(ctx)), "baselineSha256": digest(canonical(baseline)),
                "kitSha256": plan["kitSha256"], "installation": sha(), "expires": int(time.time())+600,
                "authority": self.cfg["pins"]["authority"], "publisher": self.cfg["pins"]["first"]}
        evidence = {"cronWindow":window, "cron": cron, "outbox": outbox_proof.result(settled, []),
                    "drain": drain_proof.report(baseline["contentSha256"], dict.fromkeys(drain_proof.RULES, 0)),
                    "rows": baseline["rows"], "scope": baseline["scope"], "rosterSha256": digest(canonical([7])),
                    "dataSha256": baseline["dataSha256"],
                    "contentSha256": baseline["contentSha256"], "cold": {"unique": 0, "digest": sha()},
                    "network": "loopback-only", "externalWrites": "disabled"}
        r = Path(tempfile.mkdtemp(dir=self.keys))
        raw = canonical(spec) + b"\n"
        (r / "request").write_bytes(raw)
        (r / "signature").write_bytes(self.sign("authority", spec, True))
        (r / "baseline").write_bytes(canonical(baseline))
        (r / "context").write_bytes(canonical(ctx))
        roles = roster([7])["7"]
        contents = {"7": {role: sha() for role in roles}}
        physical = {"7": {role: {"device": 1, "inode": n+2, "changedNs": 42,
                     "name": roles[role], "created": "2026-12-01T08:00:00Z", "labelsSha256": sha()}
                     for n, role in enumerate(roles)}}
        record = {"job": digest(raw), "phase": "restored", "volumeSha256": digest(canonical(contents)),
                  "manifestSha256": seal["manifestSha256"], "canCutover": False, "rehearsal": evidence}
        (r / "state.json").write_bytes(canonical(record))
        hosts = {"sourceHost": "11111111-1111-1111-1111-111111111111",
                 "targetHost": "22222222-2222-2222-2222-222222222222"}
        if getattr(self, "single", False):
            from self_node import pair
            hosts = pair(plan["instance"], hosts["sourceHost"], plan["source"], plan["target"])
        batch = document(j.pending, ctx, spec, record, hosts, contents, physical)
        (r / "volumes.json").write_bytes(canonical(batch) + b"\n")
        (r / "volumes.sig").write_bytes(self.sign("authority", batch, True))
        self.readback = r
        cluster = {"database": "oc_move_1234567890abcdef", "system": "1234567890123456789",
                   "oid": "16384", "major": 16, "local": True, "durable": True, "isolated": True,
                   "port": "53218", "socket": "/work", "directory": "/work/db", "user": "restore_admin"}
        previous = {"uid": 7, "row": 1, "stamp": 42, "eligible": True,
                    "host": hosts.get("logicalSelf", hosts["sourceHost"])}
        approval = admission(batch, self.cfg["pins"]["authority"], cluster, [previous], evidence["contentSha256"])
        (r / "admission.json").write_bytes(canonical(approval)+b"\n")
        (r / "admission.sig").write_bytes(self.sign("authority", approval, True))
        (r / "pg-receipt.json").write_bytes(canonical({"receiptSha256": digest(canonical(approval)),
            "epoch": approval["epoch"], "users": 1, "consumed": True, "latest": True,
            "canCutover": False}))
        return admitted_restore(r, self.keys / "authority.pub", self.cfg, plan, seal, j.pending)

    def proofs(self, intent):
        proofs = {}
        self.readback = None
        for role in intent["claims"]:
            evidence = (self.make_readback() if intent["action"] == "verify"
                        and role in ("first", "second") else sha())
            sig = self.sign(role, attestation(intent, role, evidence))
            proofs[role] = {"evidenceSha256": evidence, "signature": base64.b64encode(sig).decode()}
        return proofs

    def finish(self, intent, proofs=None):
        if proofs is None:
            proofs = self.proofs(intent)
        with self.tx() as j:
            return j.finish(intent["request"], proofs, self.readback)

    def advance(self, actions):
        for action in actions.split():
            self.finish(self.start(action))

    def test_lost_reply_concurrent_commit_and_reverse(self):
        self.advance("plan prepare seed arm drain fence")
        self.assertIsNone(self.read()["registeredWriter"])
        self.assertEqual(self.read()["epoch"], 9)
        with self.assertRaises(Refused):
            self.start("seal", {"manifestSha256": sha(), "fenceSha256": sha(), "checkpoint": sha()})
        self.advance("seal verify route")
        intent = self.start("commit")
        proofs = self.proofs(intent)
        file = self.keys / "receipts"
        file.write_bytes(canonical(proofs))
        finish = [*self.cli, "finish", "--request", intent["request"], "--proofs", str(file)]
        # Competing independent processes, including one whose stdout is lost.
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            a, b, c = list(pool.map(lambda _: sp.check_output(finish), range(3)))
        self.assertEqual(a, b)
        self.assertEqual(b, c)
        self.assertEqual(json.loads(a)["epoch"], 10)
        self.assertEqual(self.read()["registeredWriter"], self.cfg["second"])
        for action in ("abort", "cancel", "plan", "commit"):
            with self.assertRaises(Refused):
                self.start(action)
        self.advance("observe")
        self.assertEqual(self.read()["epoch"], 10)
        # Only a new plan, from the new primary, can restore the first node.
        self.advance("plan prepare seed arm drain fence seal verify route commit observe")
        report = json.loads(sp.check_output([*self.cli, "audit"]))
        self.assertEqual((report["registeredWriter"], report["epoch"]), (self.cfg["first"], 12))
        self.assertFalse(report["canCutover"])
        self.assertEqual(json.loads(sp.check_output(finish))["epoch"], 10)
        self.assertEqual(self.read()["epoch"], 12)

    def test_abort_supersedes_unconfirmed_commit_and_rotates_epoch(self):
        self.advance("plan prepare seed arm drain fence seal verify route")
        old = self.start("commit")
        abort = self.start("abort")
        witnesses = self.proofs(abort)
        del witnesses["isolation"]
        with self.assertRaises(Refused):
            self.finish(abort, witnesses)
        self.assertIsNone(self.read()["registeredWriter"])
        self.finish(abort)
        with self.assertRaises(Refused):
            self.finish(old)
        s = self.read()
        self.assertEqual((s["registeredWriter"], s["epoch"]), (self.cfg["first"], 10))

    def test_replay_and_guarded_timeouts(self):
        self.advance("plan prepare seed arm drain")
        first = self.start("fence")
        old = self.proofs(first)
        with mock.patch("handoff.time.time", return_value=first["expires"]+1):
            with self.assertRaises(Refused):
                self.finish(first, old)
            second = self.start("fence")
            with self.assertRaises(Refused):
                self.finish(second, old)
            self.finish(second)
            self.assertIsNone(self.read()["registeredWriter"])
        with self.assertRaises(Refused):
            self.read()  # local clock moved backwards

    def test_unsigned_mixed_wrong_role_and_tamper(self):
        intent = self.start("plan")
        for kind in ("evidence", "signer", "missing"):
            proofs = self.proofs(intent)
            if kind == "missing":
                proofs.clear()
            elif kind == "signer":
                proof = proofs["authority"]
                sig = self.sign("edge", attestation(intent, "authority", proof["evidenceSha256"]))
                proof["signature"] = base64.b64encode(sig).decode()
            else:
                proofs["authority"]["evidenceSha256"] = sha()
            with self.assertRaises(Refused):
                self.finish(intent, proofs)
        self.finish(intent)
        with self.tx() as j:
            self.assertEqual(j.db.execute("select count(*) from rejected").fetchone(), (3,))
            with self.assertRaises(sqlite3.IntegrityError):
                j.db.execute("DELETE FROM events")
        with self.assertRaises(Refused):
            with locked(self.root, self.keys, dict(self.cfg, epoch=19)):
                pass
        self.advance("cancel")
        with self.assertRaises(Refused):
            self.start("plan", intent["data"])

    def test_two_plans_one_instance_and_missing_registry(self):
        plans = [self.plan(), self.plan()]

        def compete(plan):
            try:
                with self.tx() as j:
                    j.begin("plan", sha(), ZERO, plan)
                return 1
            except Refused:
                return 0

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sum(pool.map(compete, plans)), 1)
        intent = self.read()["pending"]
        with self.tx() as j:
            self.assertEqual(j.begin("plan", intent["request"], ZERO, intent["data"]), intent)
        (self.root / "registry.db").rename(self.root / "quarantine")
        with self.assertRaises(FileNotFoundError):
            self.read()
        self.assertFalse((self.root / "registry.db").exists())

    def test_no_missing_or_substituted_receipt(self):
        self.advance("plan prepare seed arm drain fence seal")
        intent = self.start("verify")
        proofs = self.proofs(intent)
        directory = self.readback
        self.readback = None
        with self.assertRaises(Refused):
            self.finish(intent, proofs)
        self.readback = directory
        state = directory / "state.json"
        record = json.loads(state.read_bytes())
        settled = record["rehearsal"].pop("outbox")
        state.write_bytes(canonical(record))
        with self.assertRaisesRegex(Refused, "missing settlement evidence"):
            self.finish(intent, proofs)
        record["rehearsal"]["outbox"] = dict(settled, clear=False)
        state.write_bytes(canonical(record))
        with self.assertRaisesRegex(Refused, "unresolved settlement"):
            self.finish(intent, proofs)
        record["rehearsal"]["outbox"] = settled
        record["rehearsal"]["scope"]["tables"] += 1
        state.write_bytes(canonical(record))
        with self.assertRaisesRegex(Refused, "unverified recovery readback"):
            self.finish(intent, proofs)
        record["rehearsal"]["scope"]["tables"] -= 1
        record["rehearsal"]["cold"]["unique"] = 999
        state.write_bytes(canonical(record))
        with self.assertRaisesRegex(Refused, "changed volume approval"):
            self.finish(intent, proofs)
        self.assertIsNone(self.read()["registeredWriter"])

    def test_provisional_plan_can_be_discarded_but_not_replayed(self):
        first = self.start("plan")
        self.finish(self.start("discard"))
        with self.assertRaises(Refused):
            self.finish(first)
        self.advance("plan")
        self.assertEqual(self.read()["phase"], "planned")

    def test_arm_without_readback_cannot_use_plain_cancel(self):
        self.advance("plan prepare seed")
        self.start("arm")
        with self.assertRaises(Refused):
            self.start("cancel")
        self.finish(self.start("abort"))
        self.assertEqual(self.read()["epoch"], 9)

    def test_recovered_pg_commit_requires_new_checkout_not_a_second_write(self):
        self.advance("plan prepare seed arm drain fence seal")
        first = self.start("verify")
        self.proofs(first)
        r = self.readback
        old = json.loads((r / "volumes.json").read_bytes())
        for ext in ("json", "sig"):
            (r / ("volumes."+ext)).rename(r / ("consumed."+ext))
        with mock.patch("handoff.time.time", return_value=first["expires"]+1):
            second = self.start("verify")
            fresh = document(second, json.loads((r/"context").read_bytes()),
                             json.loads((r/"request").read_bytes()), json.loads((r/"state.json").read_bytes()),
                             {k: old[k] for k in ("sourceHost", "targetHost")},
                             {k: v["contents"] for k, v in old["users"].items()},
                             {k: v["physical"] for k, v in old["users"].items()})
            (r/"volumes.json").write_bytes(canonical(fresh) + b"\n")
            (r/"volumes.sig").write_bytes(self.sign("authority", fresh, True))
            with self.tx() as j:
                proof = admitted_restore(r, self.keys / "authority.pub", self.cfg, j.state["plan"],
                                         j.state["seal"], second)
            endorsements = {}
            for role in second["claims"]:
                evidence = proof if role == "second" else sha()
                sig = self.sign(role, attestation(second, role, evidence))
                endorsements[role] = {"evidenceSha256": evidence,
                                      "signature": base64.b64encode(sig).decode()}
            self.assertEqual(self.finish(second, endorsements)["phase"], "verified")

    def test_verify_refuses_a_stale_pg_readback(self):
        self.advance("plan prepare seed arm drain fence seal")
        intent = self.start("verify")
        proofs = self.proofs(intent)
        f = self.readback / "pg-receipt.json"
        f.write_bytes(canonical(dict(json.loads(f.read_bytes()), latest=False)))
        with self.assertRaisesRegex(Refused, "stale PG admission"):
            self.finish(intent, proofs)
        self.assertIsNone(self.read()["registeredWriter"])

    def guard_proofs(self, request):
        result = {}
        with self.tx() as journal:
            roles = startup_guard.witnesses(journal, request)
        for role, claims in roles.items():
            evidence = sha()
            msg = startup_guard.witness(request, role, claims, evidence)
            result[role] = {"signature": base64.b64encode(self.sign(role, msg)).decode(),
                            "evidenceSha256": evidence}
        return result

    def startup(self, node, epoch, boot=None):
        with self.tx(audit=True) as journal:
            return startup_guard.challenge(journal, node, epoch, boot or sha())

    def admit(self, request, proofs):
        with self.tx(audit=True) as journal:
            return startup_guard.consume(journal, request, proofs)

    def test_single_self_commit_requires_new_physical_target(self):
        self.single = True
        self.advance("plan prepare seed arm drain fence seal verify route commit")
        with self.assertRaises(Refused):
            self.startup(self.cfg["first"], 10)
        request = self.startup(self.cfg["second"], 10)
        self.assertTrue(self.admit(request, self.guard_proofs(request))["consumed"])

    def test_startup_is_fresh_and_not_a_cached_grant(self):
        source, target = self.cfg["first"], self.cfg["second"]
        self.advance("plan prepare seed arm drain fence seal verify route")
        for node in (source, target):
            with self.assertRaises(Refused):
                self.startup(node, 9)
        self.advance("commit")
        for node, epoch in ((source, 8), (source, 10), (target, 9)):
            with self.assertRaises(Refused):
                self.startup(node, epoch)
        request = self.startup(target, 10)
        proofs = self.guard_proofs(request)
        with self.assertRaises(Refused):
            self.admit(request, {k:v for k,v in proofs.items() if k != "isolation"})
        with mock.patch("startup_guard.time.time", return_value=request["expires"]), self.assertRaises(Refused):
            self.admit(request, proofs)
        with self.tx(audit=True) as j:
            result = startup_guard.consume(j, request, proofs)
            self.assertTrue(result["consumed"])
            decision = startup_guard.master_proof(j, request, result)
        boot = {k: v for k, v in decision.items() if k not in ("expires", "event")}
        validate_request(boot, target)
        envelope = {"body": base64.b64encode(canonical(decision)).decode(),
                    "signature": base64.b64encode(self.sign("authority", decision)).decode()}
        verify_reply(envelope, boot, self.keys / "authority.pub")
        with self.assertRaises(Refused):
            verify_reply(envelope, dict(boot, boot=sha()), self.keys / "authority.pub")
        with self.assertRaises(Refused):
            verify_reply(envelope, boot, self.keys / "isolation.pub")
        with self.assertRaises(Refused):
            self.admit(request, proofs)
        self.advance("observe")
        fresh = self.startup(target, 10)
        fresh_proofs = self.guard_proofs(fresh)
        self.advance("plan")
        with self.assertRaises(Refused):
            self.admit(fresh, fresh_proofs)
        with self.assertRaises(Refused):
            self.startup(target, 10)

    def test_unsupported_edition_and_same_host(self):
        fresh = self.keys / "other"
        fresh.mkdir(mode=0o700)
        for cfg in (dict(self.cfg, edition="commercial"), dict(self.cfg, first=self.cfg["second"]),
                    dict(self.cfg, pins=dict(self.cfg["pins"], edge=self.cfg["pins"]["authority"]))):
            with self.assertRaises(Refused):
                enrollment(fresh, cfg)
        with mock.patch("handoff.identity", return_value=self.cfg["first"]), self.assertRaises(Refused):
            enrollment(fresh, self.cfg)
        self.assertFalse(any(fresh.iterdir()))


if __name__ == "__main__":
    unittest.main()
