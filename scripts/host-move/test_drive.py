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


class DriveWindowTest(unittest.TestCase):
    """Unprivileged IPC, real flock and the actual shell. No network or DB."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="drive-window-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = {
            "HOME": tmp.name, "PATH": "/usr/bin:/bin", "V5SB_PG_AS": "",
            "V5SB_PG_DUMP": tmp.name + "/dump", "V5SB_FULL_DRIVE": "1",
            "V5SB_LOCK": tmp.name + "/run/backup.lock", "V5SB_DEPLOY_WAIT_SEC": "0",
            "V5SB_DEPLOY_LOCK": tmp.name + "/run/deploy.lock",
            "V5SB_STATUS": tmp.name + "/status", "V5SB_DIR": tmp.name + "/dumps",
            "V5SB_WATCH_INTERVAL": "0.05", "V5SB_PG_RESTORE": tmp.name + "/restore",
            "V5SB_CORE_EST_BYTES": "1", "V5SB_MIN_FREE_GIB": "0", "V5SB_ABORT_FREE_GIB": "0",
        }
        (self.root / "run").mkdir()
        self.status = self.root / "status"
        self.old = {"lastOkFile": "prior", "lastOkReceiptSha256": "f"*64}
        self.status.write_text(json.dumps({"full": self.old}))
        self.deploy = Path(self.env["V5SB_DEPLOY_LOCK"])
        self.marker = Path(str(self.deploy)+".backup")
        self.live = self.root / "live"
        self.original = self.root / "version1"
        self.original.mkdir()
        self.live.symlink_to(self.original)
        self.script = self.live / BACKUP.name
        shutil.copy2(BACKUP, self.script)
        self.executable(self.root / "restore", 'echo " TABLE DATA example"')
        self.executable(self.root / "dump", r'''
if flock -nx "$V5SB_DEPLOY_LOCK" true; then exit 42; fi
test -s "$V5SB_DEPLOY_LOCK.backup"
echo PGDMP
echo dump >> "$HOME/events"
exit "${DUMP_RC:-0}"
''')
        self.executable(self.live / DRIVER.name, r'''
op=$1
echo "$op" >> "$HOME/events"
if flock -nx "$V5SB_LOCK" true; then exit 52; fi
case "$op" in
  precheck)
    if [[ "${COMBINED:-no}" == no ]]; then
      flock -nx "$V5SB_DEPLOY_LOCK" true
      test ! -e "$V5SB_DEPLOY_LOCK.backup"
    fi
    exit "${PRE_RC:-0}" ;;
  stage-full)
    if [[ "${EARLY_FAIL:-0}" == 1 ]]; then exit 8; fi
    grep -qx PGDMP
    # Consume to EOF, then acquire EX while the driver itself is still alive.
    cat >/dev/null
    flock -w 8 -x "$V5SB_DEPLOY_LOCK" true
    test ! -e "$V5SB_DEPLOY_LOCK.backup"
    if [[ "${SWITCH:-0}" == 1 ]]; then
      ln -s "$HOME/version2" "$HOME/next"
      mv -Tf "$HOME/next" "$HOME/live"
      unlink "$HOME/version1/v5-selfhost-pg-backup-drive.py"
    fi
    exit "${STAGE_RC:-0}" ;;
  promote-full)
    flock -nx "$V5SB_DEPLOY_LOCK" true
    test ! -e "$V5SB_DEPLOY_LOCK.backup"
    grep -q prior "$V5SB_STATUS"
    printf '%064d\n' 1
    exit "${VERIFY_RC:-0}" ;;
  discard-stage) flock -nx "$V5SB_DEPLOY_LOCK" true ;;
  *) exit 53 ;;
esac
''')

    def executable(self, path, code):
        path.write_text("#!/bin/bash\nset -eu\n" + code + "\n")
        path.chmod(0o700)

    def check_run(self, expected, tier="full", **opts):
        p = sp.run([self.script, "run", "--tier", tier], cwd=self.root,
                   env={**self.env, **opts}, capture_output=True, timeout=30)
        self.assertEqual(p.returncode, expected, (p.stdout, p.stderr))
        self.assertFalse(self.marker.exists())
        events = (self.root / "events").read_text().splitlines()
        (self.root / "events").unlink()
        full = json.loads(self.status.read_bytes())["full"]
        if expected:
            for k, v in self.old.items():
                self.assertEqual(full[k], v)
        return full, events

    def test_pinned_driver_and_release_between_dump_and_upload_completion(self):
        other = self.root / "version2"
        other.mkdir()
        self.executable(other / DRIVER.name, "exit 45")
        self.assertFalse(self.deploy.exists())
        full, events = self.check_run(0, SWITCH="1")
        self.assertEqual(self.live.resolve(), other)
        self.assertEqual((full["result"], full["verification"]), ("ok", "ciphertext"))
        self.assertEqual(events[0], "precheck")
        self.assertEqual(events[-1], "promote-full")
        for key in ("precheckSec", "deployHeldSec", "dumpSec", "uploadTailSec", "verifyCommitSec"):
            self.assertGreaterEqual(full[key], 0)
        self.assertGreaterEqual(full["deployHeldSec"], full["dumpSec"])

    def test_combined_keeps_guard_through_second_dump(self):
        full, events = self.check_run(0, tier="all", COMBINED="yes")
        self.assertEqual(full["result"], "ok")
        self.assertEqual(events.count("dump"), 2)
        self.assertEqual(events[0], "dump")

    def test_failures_preserve_prior_generation(self):
        for field, value, expected, reason in [
            ("PRE_RC", "3", 3, "skipped_over_cap"),
            ("EARLY_FAIL", "1", 1, "sink=8"),
            ("DUMP_RC", "14", 1, "pg_dump=14"),
            ("STAGE_RC", "6", 1, "sink=6"),
            ("STAGE_RC", "3", 3, "aborted_over_cap"),
            ("VERIFY_RC", "9", 1, "promote=9"),
        ]:
            with self.subTest(field=field, value=value):
                data, events = self.check_run(expected, **{field: value})
                self.assertIn(reason, data.get("reason", data["result"]))
                self.assertEqual("promote-full" in events, field == "VERIFY_RC")
                self.assertEqual("discard-stage" in events, field != "PRE_RC")

    def test_busy_at_dump_boundary_cannot_start_stage(self):
        self.executable(self.live / DRIVER.name, 'echo "$1" >> "$HOME/events"')
        with self.deploy.open("w") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            data, events = self.check_run(1)
            self.assertEqual(data["result"], "skipped_deploy_busy")
            self.assertEqual(events, ["precheck"])


class SinkTest(SinkFixture):
    def setUp(self):
        super().setUp()
        # The local transport shares CI's root disk; its df is not Drive's
        # quota. Model only 'about' at the actual reserve boundary, exercise
        # both sides, and keep real rclone for listing, streaming and readback.
        real = shutil.which("rclone", path=self.env["PATH"])
        self.assertIsNotNone(real)
        self.env["TEST_RCLONE"] = real
        self.env["PATH"] = str(self.root) + ":" + self.env["PATH"]
        wrapper = self.root / "rclone"
        wrapper.write_text("""#!/bin/sh
set -eu
test "$1" = --config && test "$2" = "$HOME/local.conf" || exit 71
case " $* " in
  *" about gdrive: --json ") printf '{"free":%s}\\n' "${TEST_DRIVE_FREE:-13958643712}" ;;
  *) exec "$TEST_RCLONE" "$@" ;;
esac
""")
        wrapper.chmod(0o700)

    def test_quota_reserve_is_not_local_free_space(self):
        self.call(DRIVER, "precheck", env={**self.env, "TEST_DRIVE_FREE": str((13 << 30)-1)}, expected=3)
        self.call(DRIVER, "precheck", env={**self.env, "TEST_DRIVE_FREE": str(13 << 30)})
        self.assertFalse(self.bucket.exists())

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
