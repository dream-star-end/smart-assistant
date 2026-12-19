"""Real CLI exercise: private PG16 fixture, two keys, signed transport, isolated restore."""
import fcntl
import json
import os
from pathlib import Path
import tempfile
import time
import unittest

from snapshot import digest, canonical, Refused
from target_profile import eligible, baseline as parse_baseline
from target import advance
from restore_lab import FLOOR
from synthetic_source import BLOB, SHA, execute, generate, synthetic_pg

HERE = Path(__file__).resolve().parent
CLI = HERE / "target.py"
SEAL = HERE / "snapshot.py"
class ProfileTest(unittest.TestCase):
    def test_resource_and_identity_rejections(self):
        facts = dict(target="2"*64, arch="x86_64", os="ubuntu", osVersion="24.04",
                     missing=[], freeBytes=FLOOR, freeInodes=90000, conflicts=[])
        eligible(facts, "standby", "1"*64, FLOOR, 5000)
        for diff in ({"conflicts": ["busy_port_18790"]}, {"target": "1"*64}, {"freeBytes": FLOOR-1},
                     {"freeInodes": 1}, {"missing": ["pg_restore"]}, {"arch": "aarch64"}):
            with self.subTest(diff=diff), self.assertRaises(ValueError):
                eligible(dict(facts, **diff), "standby", "1"*64, FLOOR, 5000)


class RecoveryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory(prefix="host-move-isolated-")
        cls.addClassCleanup(tmp.cleanup)
        for k, v in vars(generate(Path(tmp.name))).items():
            setattr(cls, k, v)

    def fixture(self, *, missing=False, wrong_rows=False, edition="selfhost", wrong_hash=False, kit=None,
                plan=None):
        target = Path(tempfile.mkdtemp(dir=self.root))
        facts = json.loads(execute(CLI, "probe", "--root", target))
        self.assertEqual(facts["canCutover"], False)
        ctx = {"version": 1, "checkpoint": "offline-test-1", "source": "3"*64,
               "target": facts["target"], "edition": edition, "release": "a"*40 if kit else "mock-v5",
               "planSha256": "4"*64, "fenceSha256": "5"*64, "uids": [2, 5]}
        if plan:
            ctx["planSha256"] = digest(canonical(plan))
            ctx["checkpoint"] = "7"*64
        proof = Path(tempfile.mkdtemp(dir=self.root))
        context = proof / "ctx"
        context.write_text(json.dumps(ctx))
        # Keep the total plausible to exercise the actual post-restore check.
        rows = dict(self.rows, users=self.rows["users"]-1) if wrong_rows else self.rows
        baseline = proof / "baseline"
        b = dict(self.proof, rows=rows, checkpoint=ctx["checkpoint"])
        if wrong_hash:
            _, b = synthetic_pg(self.root, swap=True)
            self.assertEqual(b["rows"], self.rows)
            self.assertNotEqual(b["contentSha256"], self.proof["contentSha256"])
        baseline.write_text(json.dumps(b))
        if missing:
            self.cas.unlink()
        try:
            bundle = self.dest / json.loads(execute(
                SEAL, "pack", "--context", context, "--root", self.base, "--output-parent",
                self.dest, "--key", self.root / "publisher"))["created"]
        finally:
            if missing:
                self.cas.write_bytes(BLOB)
        args = ["--mode", "rehearsal", "--root", target, "--context", context,
                "--bundle", bundle, "--publisher", self.root / "publisher.pub",
                "--authority", self.root / "issuer.pub", "--baseline", baseline]
        if kit:
            args.extend(kit)
        if plan:
            settings = [dict(uid=uid,timeZone="Asia/Taipei",catchupMinutes=15,seedDefaults=False)
                        for uid in ctx["uids"]]
            (proof/"plan").write_bytes(canonical(plan))
            (proof/"profiles").write_bytes(canonical(settings))
            path, sig = proof/"timers", proof/"timers.sig"
            path.write_bytes(execute("python3","-B", HERE/"cron_window.py",
                "--context",context,"--bundle",bundle,"--publisher",self.root/"publisher.pub",
                "--plan",proof/"plan","--policy",proof/"profiles"))
            execute("openssl","pkeyutl","-sign","-rawin","-inkey",self.root/"publisher",
                    "-in",path,"-out",sig)
            args.extend(["--cron-window",path,"--cron-signature",sig,"--cron-policy",proof/"profiles"])
        request = proof / "request"
        request.write_bytes(execute(CLI, "propose", *args, "--expires", str(int(time.time())+600)))
        signature = proof / "sig"
        execute("openssl", "pkeyutl", "-sign", "-rawin", "-inkey", self.root / "issuer",
                "-in", request, "-out", signature)
        return target, [*args, "--request", request, "--signature", signature]

    def test_rehearse_readback_and_resume(self):
        target, args = self.fixture()
        first = execute(CLI, "prepare", *args)
        self.assertEqual(first, execute(CLI, "prepare", *args))
        self.assertEqual(json.loads(first)["phase"], "prepared")
        with open(target / "state.json", "rb") as state:
            before = state.read()
        with self.subTest(stage="lock"):
            fd = os.open(target, os.O_DIRECTORY)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                execute(CLI, "prepare", *args, success=False)
            finally:
                os.close(fd)
        self.assertEqual(before, (target / "state.json").read_bytes())
        report = json.loads(execute(CLI, "rehearse", *args))
        self.assertEqual(report["phase"], "restored")
        self.assertFalse(report["canCutover"])
        self.assertTrue(report["rehearsal"]["drain"]["clear"])
        self.assertEqual(report["rehearsal"]["rows"], self.rows)
        self.assertEqual(report["rehearsal"]["cold"]["unique"], 1)
        self.assertEqual(report["rehearsal"]["network"], "loopback-only")
        st = (target / "state.json").stat()
        self.assertEqual(json.loads(execute(CLI, "rehearse", *args)), report)
        self.assertEqual(st.st_ino, (target / "state.json").stat().st_ino)
        state = target / "state.json"
        original = state.read_bytes()
        del report["rehearsal"]["drain"]
        state.write_bytes(json.dumps(report).encode())
        execute(CLI, "rehearse", *args, success=False)
        state.write_bytes(original)
        path = target / "snapshot/payload/host/fixture"
        path.write_bytes(b"xxxx")
        execute(CLI, "rehearse", *args, success=False)
        self.assertEqual(path.read_bytes(), b"xxxx")

    def test_signed_timer_rehearsal_refuses_checkout_and_cached_zero(self):
        import cron_proof
        from checkout import restore_scope
        # Reuse a synthetic cold source, but never edit the sealed bundle.
        home = self.base/"volumes/5/data"
        with tempfile.TemporaryDirectory(dir=home) as tmp:
            folder = Path(tmp)
            (folder/"occurrences").mkdir()
            key = cron_proof.delivery("private-id", 200)
            body = dict(version=1, deliveryId=key, jobId="private-id", dueMinuteKey=200,
                        schedule="* * * * *", state="delivery_pending", sessionKey="private-dm")
            (folder/"occurrences"/(key+".json")).write_bytes(json.dumps(body).encode())
            folder.rename(home/"cron")
            try:
                stage, args = self.fixture(edition="commercial")
            finally:
                (home/"cron").rename(folder)
        raw = execute(CLI,"rehearse",*args)
        self.assertEqual(raw,execute(CLI,"rehearse",*args))
        req = json.loads(args[args.index("--request")+1].read_bytes())
        ctx = json.loads(args[args.index("--context")+1].read_bytes())
        state = json.loads(raw)
        evidence = state["rehearsal"]
        self.assertTrue(evidence["drain"]["clear"] and evidence["outbox"]["clear"])
        self.assertEqual(evidence["cron"],req["cron"])
        self.assertEqual(evidence["cron"]["counts"]["active"],1)
        for secret in (key, "private-id", "private-dm"):
            self.assertNotIn(secret, str(req))
            self.assertNotIn(secret, str(state))
        with self.assertRaisesRegex(Refused,"unresolved scheduled work"):
            restore_scope(ctx,req,state)
        evidence["cron"]=cron_proof.report(ctx,req["manifestSha256"],dict.fromkeys(cron_proof.FIELDS,0))
        with self.assertRaisesRegex(Refused,"cron rehearsal drift"):
            restore_scope(ctx,req,state)
        (stage/"state.json").write_bytes(json.dumps(state,sort_keys=True,separators=(",",":")).encode()+b"\n")
        execute(CLI,"rehearse",*args,success=False)

    def test_unapproved_target_and_drift(self):
        target, args = self.fixture()
        for key, new in (("--authority", self.root / "wrong.pub"),
                         ("--publisher", self.root / "wrong.pub"), ("--mode", "standby")):
            alt = args.copy()
            alt[alt.index(key)+1] = new
            execute(CLI, "prepare", *alt, success=False)
        other = Path(tempfile.mkdtemp(dir=self.root))
        execute(CLI, "prepare", *args, "--root", other, success=False)
        self.assertFalse(list(other.iterdir()))
        self.assertFalse(list(target.iterdir()))
        (target / "occupied").write_text("old")
        execute(CLI, "prepare", *args, success=False)
        self.assertEqual(list(target.iterdir()), [target / "occupied"])

    def test_missing_reference_rejected_even_when_signed(self):
        target, args = self.fixture(missing=True)
        failure = json.loads(execute(CLI, "rehearse", *args, success=False))
        self.assertFalse(failure["canCutover"])
        self.assertEqual(failure["rejected"], "isolated restore failed")
        self.assertEqual(json.loads((target / "state.json").read_bytes())["phase"], "verified")

    def test_copy_preserves_subsecond_mtime(self):
        from target import copy_stage
        source = Path(tempfile.mkdtemp(dir=self.root))
        dest = Path(tempfile.mkdtemp(dir=self.root))
        fd = os.open(dest, os.O_DIRECTORY)
        try:
            for parent, ns in [(source, 1700000000000012345), (dest, 1700000000000054321)]:
                (parent / "empty").mkdir()
                os.utime(parent / "empty", ns=(ns, ns))
            copy_stage(source, dest, fd)
            self.assertEqual((dest / "empty").stat().st_mtime_ns, 1700000000000012345)
        finally:
            os.close(fd)

    def test_resume_from_a_partial_copy(self):
        target, args = self.fixture()
        state = json.loads(execute(CLI, "prepare", *args))
        # Reproduce the exact on-disk boundary after the process is lost.
        advance(target, state, "copying")
        partial = target / "snapshot"
        partial.mkdir(mode=0o700)
        (partial / "payload").mkdir()
        (partial / "payload/db.dump").write_bytes(b"PGDMP")
        result = json.loads(execute(CLI, "rehearse", *args))
        self.assertEqual(result["phase"], "restored")
        self.assertEqual((partial / "payload/db.dump").read_bytes(),
                         (self.base / "db.dump").read_bytes())

    def test_reject_equal_counts_wrong_content(self):
        target, args = self.fixture(wrong_hash=True)
        failure = json.loads(execute(CLI, "rehearse", *args, success=False))
        self.assertFalse(failure["canCutover"])
        self.assertEqual(failure["rejected"], "database content mismatch")
        self.assertEqual(json.loads((target / "state.json").read_bytes())["phase"], "verified")

    def test_approved_synthetic_commercial_rehearsal(self):
        target, args = self.fixture(edition="commercial")
        result = json.loads(execute(CLI, "rehearse", *args))
        self.assertEqual(result["rehearsal"]["contentSha256"], self.proof["contentSha256"])
        self.assertFalse(result["canCutover"])
        self.assertEqual({p.name for p in target.iterdir()}, {"snapshot", "state.json"})

    def test_reject_impossible_counts_and_legacy_baseline_before_copy(self):
        with self.assertRaisesRegex(Refused, "full relation proof required"):
            parse_baseline(canonical(dict(self.proof, rows=dict(self.rows, users=999))))
        legacy = dict(self.proof)
        legacy.pop("scope")
        with self.assertRaisesRegex(Refused, "wrong baseline"):
            parse_baseline(canonical(legacy))

    def test_reject_different_rows_in_commercial_fixture(self):
        target, args = self.fixture(wrong_rows=True, edition="commercial")
        failure = json.loads(execute(CLI, "rehearse", *args, success=False))
        self.assertFalse(failure["canCutover"])
        self.assertEqual(failure["rejected"], "restored counts or installed user set differ")
        self.assertEqual(json.loads((target / "state.json").read_bytes())["phase"], "verified")


if __name__ == "__main__":
    unittest.main()
