"""Disposable two-authority installation plus signed target restore using that installation."""
import json
from pathlib import Path
import tempfile
import time
import unittest

import test_target as lab
import test_checkout
import test_admission
from machine_identity import identity
from restore_binding import checked_restore, restore_binding
from snapshot import Refused

BOOT = lab.HERE / "bootstrap.py"


class KitTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Borrow only the synthetic PG generator. Do not run its test suite twice.
        cls.addClassCleanup(lab.RecoveryTest.doClassCleanups)
        lab.RecoveryTest.setUpClass()
        cls.root = r = lab.RecoveryTest.root
        web = r / "web"
        web.mkdir()
        (web / "index.html").write_text('<meta name="oc-build" content="1234567890abcdef">')
        (r / "kit").mkdir(mode=0o700)
        cls.build = json.loads(lab.execute("python3", "-B", BOOT, "build", "--web", web,
                              "--output", r / "kit", "--release", "a"*40, "--key", r / "publisher"))
        cls.source = "3"*64

    def setup_args(self):
        r = self.root
        dest = Path(tempfile.mkdtemp(dir=r))
        args = ["python3", "-B", BOOT, "propose", "--mode", "rehearsal",
                "--root", dest, "--kit", r / "kit", "--publisher", r / "publisher.pub",
                "--authority", r / "issuer.pub", "--sha256", self.build["kitSha256"],
                "--source", self.source]
        tmp = Path(tempfile.mkdtemp(dir=r))
        request = tmp / "request"
        request.write_bytes(lab.execute(*args, "--expires", str(int(time.time())+600)))
        sig = tmp / "sig"
        lab.execute("openssl", "pkeyutl", "-sign", "-rawin", "-inkey", r / "issuer",
                    "-in", request, "-out", sig)
        args[3] = "install"
        return dest, args + ["--request", request, "--signature", sig]

    def test_install_and_consume(self):
        dest, args = self.setup_args()
        raw = lab.execute(*args)
        receipt = json.loads(raw)
        self.assertEqual(receipt["phase"], "isolated-boot-verified")
        self.assertFalse(receipt["canCutover"])
        installed = dest / "installed/runtime/payload"
        before = (installed / "web/index.html").stat().st_ino
        self.assertEqual(lab.execute(*args), raw)
        self.assertEqual((installed / "web/index.html").stat().st_ino, before)
        kit = ["--kit-root", dest, "--kit-publisher", self.root / "publisher.pub",
               "--kit-sha256", self.build["kitSha256"]]
        plan = {"source": self.source, "target": identity(), "kitSha256": kit[-1],
                "release": "a"*40, "edition": "commercial-drill", "epoch": 1, "job": "d"*64,
                "instance": "e"*64, "scopeSha256": "f"*64, "windowStart": int(time.time()),
                "windowEnd": int(time.time()) + 600}
        stage, options = lab.RecoveryTest().fixture(kit=kit, edition="commercial", plan=plan)
        req = json.loads(options[options.index("--request")+1].read_bytes())
        self.assertEqual(req["installation"], receipt["approval"])
        self.assertTrue(req["cronWindow"]["accounted"])
        policy = options[options.index("--cron-policy")+1]
        original = policy.read_bytes()
        changed = json.loads(original)
        changed[0]["timeZone"] = "UTC"
        policy.write_text(json.dumps(changed))
        lab.execute(lab.CLI, "prepare", *options, success=False)
        self.assertFalse(any(stage.iterdir()))
        policy.write_bytes(original)
        bad = options.copy()
        bad[bad.index("--cron-signature")+1] = options[options.index("--signature")+1]
        lab.execute(lab.CLI, "prepare", *bad, success=False)
        self.assertFalse(any(stage.iterdir()))
        result = json.loads(lab.execute(lab.CLI, "rehearse", *options))
        self.assertEqual(result["phase"], "restored")
        self.assertEqual(result["rehearsal"]["network"], "loopback-only")
        self.assertFalse(result["canCutover"])
        evidence = Path(tempfile.mkdtemp(dir=self.root))
        for name in ("request", "signature", "context", "baseline"):
            (evidence / name).write_bytes(options[options.index("--" + name)+1].read_bytes())
        (evidence / "state.json").write_bytes((stage / "state.json").read_bytes())
        cfg = {"edition": plan["edition"], "pins": {"authority": req["authority"]}}
        seal = {k: req[k] for k in ("fenceSha256", "checkpoint", "manifestSha256")}
        authority = self.root / "issuer.pub"
        self.assertEqual(len(restore_binding(evidence, authority, cfg, plan, seal)), 64)
        with self.assertRaises(FileNotFoundError):
            checked_restore(evidence, authority, cfg, plan, seal, {})
        intent = test_checkout.exercise(self, self.root, stage, evidence, plan, seal, dest)
        self.assertEqual(len(checked_restore(evidence, authority, cfg, plan, seal, intent)), 64)
        test_admission.exercise(self, stage, self.root, evidence, cfg, plan, seal, intent)
        with self.assertRaises(Refused):
            checked_restore(evidence, authority, cfg, plan, seal, dict(intent, nonce="a"*64))
        with self.assertRaisesRegex(Refused, "wrong restore mode"):
            restore_binding(evidence, authority, dict(cfg, edition="selfhost"), plan, seal)
        with self.assertRaisesRegex(Refused, "mixed restore point"):
            restore_binding(evidence, authority, cfg, plan, dict(seal, checkpoint="b"*64))
        lab.execute(lab.CLI, "rehearse", *options[:options.index("--kit-root")],
                    *options[options.index("--request"):], success=False)
        (installed / "web/index.html").unlink()
        lab.execute(*args, success=False)
        lab.execute(lab.CLI, "rehearse", *options, success=False)
        self.assertTrue((stage / "snapshot").is_dir())

    def test_wrong_target_or_key_and_foreign_state(self):
        dest, args = self.setup_args()
        other = Path(tempfile.mkdtemp(dir=self.root))
        for flag, wrong in [("--root", other), ("--authority", self.root / "publisher.pub"),
                            ("--publisher", self.root / "wrong.pub"), ("--sha256", "1"*64),
                            ("--mode", "standby"), ("--source", "9"*64)]:
            changed = args.copy()
            changed[changed.index(flag)+1] = wrong
            with self.subTest(flag=flag):
                lab.execute(*changed, success=False)
                self.assertFalse(any(dest.iterdir()) or any(other.iterdir()))
        (dest / "unrelated").write_bytes(b"keep")
        lab.execute(*args, success=False)
        self.assertEqual((dest / "unrelated").read_bytes(), b"keep")
        self.assertFalse((dest / "installed").exists())

    def test_link_and_artifact_drift(self):
        dest, args = self.setup_args()
        web = self.root / "kit/payload/web"
        before = (web / "index.html").read_bytes()
        try:
            (web / "link").symlink_to("/etc/passwd")
            lab.execute(*args, success=False)
            (web / "link").unlink()
            (web / "index.html").unlink()
            (web / "index.html").write_bytes(before + b"x")
            lab.execute(*args, success=False)
            self.assertFalse(any(dest.iterdir()))
        finally:
            (web / "link").unlink(missing_ok=True)
            (web / "index.html").write_bytes(before)
            (web / "index.html").chmod(0o400)


if __name__ == "__main__":
    unittest.main()
