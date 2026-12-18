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
from database_proof import TABLES
from machine_identity import DOMAIN
from restore_binding import checked_restore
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
                        arch="x86_64", pgMajor=16, checkpoint=seal["checkpoint"], contentSha256=sha())
        spec = {**seal, "domain": DOMAIN, "mode": "standby", "edition": "selfhost",
                "identity": {"target": plan["target"]}, "source": plan["source"],
                "release": plan["release"], "planSha256": digest(canonical(plan)),
                "contextSha256": digest(canonical(ctx)), "baselineSha256": digest(canonical(baseline)),
                "kitSha256": plan["kitSha256"], "installation": sha(), "expires": int(time.time())+600,
                "authority": self.cfg["pins"]["authority"], "publisher": sha()}
        evidence = {"rows": baseline["rows"], "rosterSha256": digest(canonical([7])),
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
        batch = document(j.pending, ctx, spec, record, hosts, contents, physical)
        (r / "volumes.json").write_bytes(canonical(batch) + b"\n")
        (r / "volumes.sig").write_bytes(self.sign("authority", batch, True))
        self.readback = r
        return checked_restore(r, self.keys / "authority.pub", self.cfg, plan, seal, j.pending)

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
