#!/usr/bin/env python3
"""PG16 + GPG + rclone local transport; no SSH, real data or cloud accounts."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import tempfile
import unittest

from bundle_fixture import exercise
from snapshot import REQUIRED

SCRIPTS = Path(__file__).resolve().parents[1]
DRIVER = SCRIPTS / "v5-selfhost-pg-backup-drive.py"
BACKUP = SCRIPTS / "v5-selfhost-pg-backup.sh"
NAME = "full-20301201T010000Z.dump"


class SinkFixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="v5-move-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.gpg = self.root / "test-key"
        self.gpg.mkdir(mode=0o700)
        self.bucket = self.root / "OpenClaude-Selfhost-Backups/v1"
        self.conf = self.root / "local.conf"
        self.conf.write_text("[gdrive]\ntype = local\n")
        self.conf.chmod(0o600)
        (self.root / "run").mkdir()
        self.state = self.root / "state/status.json"
        self.env = {
            "HOME": tmp.name, "GNUPGHOME": str(self.gpg),
            "PATH": "/usr/lib/postgresql/16/bin:/usr/local/bin:/usr/bin:/bin",
            "LC_ALL": "C", "V5SB_FULL_DRIVE": "1", "V5SB_PG_AS": "",
            "V5SB_STATUS": str(self.state), "V5SB_LOCK": tmp.name + "/run/backup.lock",
            "V5SB_DEPLOY_WAIT_SEC": "0", "V5SB_DEPLOY_LOCK": tmp.name + "/run/deploy.lock",
            "V5SB_R2_GPG_HOME": str(self.gpg), "V5SB_DRIVE_CONFIG": str(self.conf),
            "V5SB_DRIVE_STATE": tmp.name + "/receipts",
            "PGHOST": tmp.name, "PGUSER": "move_test_admin", "PGPORT": "52419",
        }
        self.call("gpg", "--batch", "--passphrase", "", "--quick-generate-key",
                  "Offline Test <fixture@example.invalid>", "rsa2048", "encr", "1d")
        self.addCleanup(self.call, "gpgconf", "--kill", "gpg-agent")
        lines = self.call("gpg", "--with-colons", "--list-keys").splitlines()
        self.env["V5SB_R2_GPG_RECIPIENT"] = next(
            line.split(b":")[9].decode() for line in lines if line.startswith(b"fpr:"))

    def call(self, *args, data=b"", expected=0, env=None):
        p = sp.run(args, input=data, env=env or self.env, cwd=self.root,
                   stdout=sp.PIPE, stderr=sp.PIPE, timeout=90)
        self.assertEqual(p.returncode, expected, str((args, p.stdout[-300:], p.stderr[-300:])))
        return p.stdout

    def synthetic_database(self):
        # initdb refuses root. Only its unprivileged child sees this isolated
        # directory, with a synthetic role and a socket not used by system PG.
        prefix = ["/usr/sbin/runuser", "-u", "nobody", "--"] if os.getuid() == 0 else []
        self.assertTrue(Path("/usr/lib/postgresql/16/bin/initdb").is_file())
        sock = self.root / "sock"
        sock.mkdir(mode=0o700)
        if prefix:
            self.root.chmod(0o711)
            shutil.chown(sock, "nobody")
        pg = str(sock / "db")
        self.env["PGHOST"] = str(sock)
        self.call(*prefix, "/usr/lib/postgresql/16/bin/initdb", "-D", pg, "-A", "trust", "-U", "move_test_admin",
                  "--no-locale", "--encoding=UTF8")
        start = [*prefix, "/usr/lib/postgresql/16/bin/pg_ctl", "-D", pg]
        self.call(*start, "-l", str(sock / "log"), "-o",
                  f"-k {sock} -p 52419 -c listen_addresses='' -c shared_buffers=16MB", "-w", "start")
        self.addCleanup(self.call, *start, "-m", "fast", "-w", "stop")
        self.call("createdb", "openclaude_v5_selfhost")
        sql = "".join(f"create table {t}(id integer primary key);" for t in sorted(REQUIRED))
        sql += "insert into client_session_turn_tape_records values(42);"
        self.call("psql", "-X", "-v", "ON_ERROR_STOP=1", "-d", "openclaude_v5_selfhost", "-c", sql)


class SinkTest(SinkFixture):
    def test_encrypted_commit_and_corruption(self):
        self.call(DRIVER, "precheck")
        self.call(DRIVER, "stage-full", NAME, data=b"offline sentinel")
        blob, = self.bucket.glob("*.gpg")
        self.assertNotIn(b"sentinel", blob.read_bytes())
        self.assertEqual(list(self.bucket.glob("*.json")), [])
        pin = self.call(DRIVER, "promote-full", NAME).strip().decode()
        self.assertRegex(pin, "^[0-9a-f]{64}$")
        self.call(DRIVER, "verify-full", NAME, pin)
        self.call(DRIVER, "verify-full", NAME, "0" * 64, expected=1)
        self.call(DRIVER, "stage-full", NAME, data=b"replace", expected=1)
        raw = bytearray(blob.read_bytes())
        raw[1] ^= 1
        blob.write_bytes(raw)
        self.call(DRIVER, "verify-full", NAME, pin, expected=1)
        self.call(DRIVER, "stage-full", "../unsafe", data=b"x", expected=1)
        self.conf.chmod(0o644)
        self.call(DRIVER, "precheck", expected=1)

    def test_capacity_preserves_only_generation(self):
        # Use the real private rclone-local namespace with a tiny policy budget.
        self.bucket.mkdir(parents=True)
        old = self.bucket / "old.gpg"
        old.write_bytes(b"only-generation")
        code = """import importlib.util, sys
spec = importlib.util.spec_from_file_location("driver", sys.argv[1])
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)
driver.BUDGET = driver.MAX_BYTES
driver.run("precheck")
"""
        self.call("python3", "-B", "-c", code, DRIVER, expected=3)
        self.assertEqual(list(self.bucket.iterdir()), [old])
        self.assertEqual(old.read_bytes(), b"only-generation")

    def test_failed_dump_never_commits(self):
        self.bucket.mkdir(parents=True)
        old = self.bucket / "previous.gpg"
        old.write_bytes(b"prior")
        dump = self.root / "incomplete"
        dump.write_text("#!/bin/sh\nprintf 'PGDMP-partial'; exit 1\n")
        dump.chmod(0o700)
        self.env["V5SB_PG_DUMP"] = str(dump)
        self.call(BACKUP, "run", "--tier", "full", expected=1)
        self.assertEqual(old.read_bytes(), b"prior")
        self.assertFalse(list(self.bucket.glob("*.json")))
        self.assertEqual(json.loads(self.state.read_text())["full"]["result"], "failed")
        with open(self.env["V5SB_DEPLOY_LOCK"], "w") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            self.call(BACKUP, "run", "--tier", "full", expected=1)
        state = json.loads(self.state.read_text())
        self.assertNotIn("core", state)
        self.assertEqual(state["full"]["result"], "skipped_deploy_busy")

    def test_real_dump_restore(self):
        self.synthetic_database()
        self.call(BACKUP, "run", "--tier", "full")
        st = json.loads(self.state.read_text())["full"]
        self.assertEqual((st["result"], st["sink"], st["verification"]), ("ok", "drive", "ciphertext"))
        self.call(DRIVER, "verify-full", st["lastOkFile"], st["lastOkReceiptSha256"])
        blob, = self.bucket.glob("*.gpg")
        archive = self.call("gpg", "--batch", "--decrypt", blob)
        exercise(self, archive)
        self.call("createdb", "restored_only")
        self.call("pg_restore", "-e", "-d", "restored_only", data=archive)
        self.assertEqual(self.call("psql", "-XAt", "-d", "restored_only", "-c",
                                   "select id from client_session_turn_tape_records"), b"42\n")


if __name__ == "__main__":
    unittest.main()
