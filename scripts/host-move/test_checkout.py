"""Physical roster/identity rejection tests. No Docker socket or live volumes needed."""
import copy
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
import unittest

from handoff_policy import DOMAIN
from snapshot import Refused, canonical, digest
from test_target import execute
from volume_proof import attest, docker_layout, local_layout, roster

CLI = Path(__file__).with_name("checkout.py")


def exercise(case, root, stage, evidence, plan, seal, runtime):
    """Actual rehearsal checkout. Called after the real kit/PG restore."""
    private = Path(tempfile.mkdtemp(dir=root))
    volumes = private / "volumes"
    shutil.copytree(stage / "snapshot/payload/volumes", volumes)
    volumes.chmod(0o700)
    intent = {"domain": DOMAIN + "/intent", "action": "verify", "phase": "sealed",
              "job": plan["job"], "instance": plan["instance"], "seal": seal,
              "edition": "commercial-drill", "epoch": 2, "nextEpoch": 2, "nextWriter": None,
              "expires": int(time.time())+290, "planSha256": digest(canonical(plan)),
              "previous": "2"*64, "request": "4"*64, "nonce": "8"*64}
    hosts = {"sourceHost": "11111111-1111-1111-1111-111111111111",
             "targetHost": "22222222-2222-2222-2222-222222222222"}
    (private / "intent").write_bytes(canonical(intent))
    (private / "hosts").write_bytes(canonical(hosts))
    args = ["--intent", private / "intent", "--hosts", private / "hosts", "--stage", stage,
            "--volumes", volumes, "--authority", root / "issuer.pub", "--publisher", root / "publisher.pub",
            "--kit-root", runtime, "--kit-publisher", root / "publisher.pub"]
    for name in ("request", "signature", "context"):
        args += ["--"+name, evidence / name]
    batch, sig = evidence / "volumes.json", evidence / "volumes.sig"
    raw = execute(sys.executable, "-B", CLI, "propose", *args)
    doc = json.loads(raw)
    case.assertEqual(set(doc["users"]), {"2", "5"})
    case.assertNotEqual(doc["users"]["2"]["credentialSha256"],
                        doc["users"]["5"]["credentialSha256"])
    batch.write_bytes(raw)
    execute("openssl", "pkeyutl", "-sign", "-rawin", "-inkey", root / "issuer", "-in", batch,
            "-out", sig)
    verify = [sys.executable, "-B", CLI, "check", *args, "--batch", batch, "--approval", sig]
    result = json.loads(execute(*verify))
    case.assertEqual(result, {"approvalSha256": digest(raw), "users": 2,
                              "canCutover": False, "consumed": False})
    (private / "intent").write_bytes(canonical(dict(intent, epoch=4, nextEpoch=4)))
    execute(*verify, success=False)
    (private / "intent").write_bytes(canonical(intent))
    state_file = stage / "state.json"
    previous = state_file.read_bytes()
    state_file.write_bytes(canonical(dict(json.loads(previous), volumeSha256="f"*64)))
    case.assertIn(b"differs from signed snapshot", execute(*verify, success=False))
    state_file.write_bytes(previous)
    data = volumes / "2/data"
    data.rename(private / "prior")
    shutil.copytree(private / "prior", data)
    # Exact same file data, metadata and Docker-style name, but replacement
    # directory. Do not misclassify a changed inode as a valid prior grant.
    case.assertIn(b"volume approval drift", execute(*verify, success=False))
    return intent


class Volumes(unittest.TestCase):
    def setUp(self):
        self.items = []
        for uid, roles in roster([2, 5]).items():
            for role, name in roles.items():
                self.items.append({"Name": name, "Driver": "local", "Scope": "local",
                                   "Options": {}, "CreatedAt": "2026-12-01T09:00:00Z",
                                   "Mountpoint": "/var/lib/docker/volumes/" + name + "/_data",
                                   "Labels": {"com.openclaude.v3.uid": uid,
                                              "com.openclaude.v3.managed": "1",
                                              "com.openclaude.runtime_channel": "v5"}})

    def test_missing_each_role_or_duplicate(self):
        def check(items):
            return docker_layout([2, 5], items, lambda _: False)
        self.assertEqual(set(check(self.items)), {"2", "5"})
        for n in range(len(self.items)):
            with self.subTest(missing=n), self.assertRaises(Refused):
                check(self.items[:n]+self.items[n+1:])
        with self.assertRaises(Refused):
            check(self.items + [self.items[-1]])

    def test_foreign_mount_and_metadata(self):
        for field, new in (("Driver", "other"), ("Options", {"type": "bind"}),
                           ("Scope", "global"), ("Mountpoint", "/tmp/not-ours"),
                           ("com.openclaude.v3.uid", "5"), ("com.openclaude.v3.managed", "0"),
                           ("com.openclaude.runtime_channel", "v3")):
            items = copy.deepcopy(self.items)
            (items[0]["Labels"] if "." in field else items[0])[field] = new
            with self.subTest(field=field), self.assertRaises(Refused):
                docker_layout([2, 5], items, lambda _: False)
        with self.assertRaises(Refused):
            docker_layout([2, 5], self.items, lambda name: name.endswith("-u5"))

    def test_swapped_and_external_hard_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for uid, roles in roster([2, 5]).items():
                for role in roles:
                    p = root / uid / role
                    p.mkdir(parents=True)
                    (p / "sample").write_text(uid+"-"+role)
            before, _ = attest(local_layout(root, [2, 5]))
            (root / "2").rename(root / "temp")
            (root / "5").rename(root / "2")
            (root / "temp").rename(root / "5")
            after, _ = attest(local_layout(root, [2, 5]))
            self.assertNotEqual(digest(canonical(before)), digest(canonical(after)))
            os.link(root / "5/data/sample", root / "2/data/cross")
            with self.assertRaises(Refused):
                attest(local_layout(root, [2, 5]))


if __name__ == "__main__":
    unittest.main()
