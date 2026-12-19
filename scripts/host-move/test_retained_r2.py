#!/usr/bin/env python3
"""No live data or network. Exercise the real unit entry, PG16, GPG and rclone."""
import hashlib
import json
import shutil
import unittest

from test_drive import BACKUP, NAME, SCRIPTS, SinkFixture

R2 = SCRIPTS / "v5-selfhost-pg-backup-r2.sh"


class RetainedTest(SinkFixture):
    def setUp(self):
        super().setUp()
        self.conf.write_text("[r2]\ntype = local\n")
        self.bucket = self.root / "ocv5-personal-backup/pg"
        (self.bucket / "full").mkdir(parents=True)
        self.legacy = self.bucket / "full/full-20261201T010000Z.dump.gpg"
        self.legacy.write_bytes(b"preserve-the-legacy-copy")
        self.retained = self.bucket / "retained/v1"
        wrapper = self.root / "local-only"
        # The local rclone backend lacks S3 multipart listing. No simulated
        # uploads, read-backs, hashing, quota, GPG, pg_dump or pg_restore.
        wrapper.write_text("""#!/bin/sh
set -eu
test "$1" = --config
test "$2" = "$HOME/local.conf"
case "$3" in
 backend) test "$4" = list-multipart-uploads; printf '{}';;
 cat|rcat|lsjson) exec rclone "$@";;
 *) exit 88;;
esac
""")
        wrapper.chmod(0o700)
        self.env.update(V5SB_FULL_DRIVE="0", V5SB_OFFSITE=str(R2), V5SB_RCLONE=str(wrapper),
                        V5SB_R2_RCLONE_CONF=str(self.conf), V5SB_R2_CAP_BYTES="16000000",
                        V5SB_R2_WARN_BYTES="15000000", V5SB_R2_STATE=str(self.root / "state/r2.json"))

    def test_restore_without_source_and_no_rotation(self):
        self.synthetic_database()
        self.call(BACKUP, "run", "--tier", "full")
        st = json.loads(self.state.read_bytes())["full"]
        self.assertEqual((st["result"], st["lastOkSink"], st["verification"]), ("ok", "r2", "ciphertext"))
        name, pin = st["lastOkFile"], st["lastOkReceiptSha256"]
        marker = self.retained / f"{name}.{pin}.json"
        raw = marker.read_bytes()
        self.assertEqual(hashlib.sha256(raw).hexdigest(), pin)
        self.assertEqual((self.state.parent / "r2-receipts" / (name + ".json")).read_bytes(), raw)
        blob, = self.retained.glob("*.gpg")
        before = blob.read_bytes()
        self.assertNotIn(b"PGDMP", before)
        self.call(R2, "discard-full", name, expected=2)
        self.call(R2, "stage-full", name, data=b"duplicate", expected=1)

        # Capacity skip preserves old generation and the independent pin.
        tiny = dict(self.env, V5SB_R2_CAP_BYTES=str(len(before)+512),
                    V5SB_R2_WARN_BYTES=str(len(before)))
        self.call(BACKUP, "run", "--tier", "full", expected=3, env=tiny)
        skipped = json.loads(self.state.read_bytes())["full"]
        self.assertEqual((skipped["result"], skipped["lastOkReceiptSha256"], skipped["lastOkSink"]),
                         ("skipped_over_cap", pin, "r2"))
        self.call(R2, "full", NAME, data=b"second synthetic generation")
        self.assertEqual(len(list(self.retained.glob("*.json"))), 2)
        self.assertEqual(blob.read_bytes(), before)
        self.assertEqual(marker.read_bytes(), raw)
        self.assertEqual(self.legacy.read_bytes(), b"preserve-the-legacy-copy")

        # The receiving operator has no source status, receipts or database.
        # A trusted pin, not the bucket listing, selects an immutable marker.
        shutil.move(self.state.parent, self.root / "offline")
        dest = self.root / "target"
        dest.mkdir(mode=0o700)
        out = dest / "recovered.gpg"
        env = dict(self.env, V5SB_PSQL="/nonexistent", PGHOST="/nonexistent")
        self.call(R2, "verify-full", name, pin, env=env)
        self.call(R2, "fetch-full", name, "0"*64, out, env=env, expected=1)
        self.assertFalse(out.exists())
        self.call(R2, "fetch-full", name, pin, out, env=env)
        self.call(R2, "fetch-full", name, pin, out, env=env, expected=1)
        self.assertEqual(out.read_bytes(), before)
        self.assertEqual(out.stat().st_mode & 0o777, 0o600)
        self.assertFalse(self.state.parent.exists())
        archive = self.call("gpg", "--batch", "--decrypt", out)
        self.call("createdb", "restored_only")
        self.call("pg_restore", "-e", "-d", "restored_only", data=archive)
        self.assertEqual(self.call("psql", "-XAt", "-d", "restored_only", "-c",
                                   "select id from client_session_turn_tape_records"), b"42\n")
        # Equal size is not integrity. Neither malformed marker nor damaged
        # ciphertext may expose a partial recovery file.
        marker.write_bytes(raw[:-1] + b"!")
        self.call(R2, "verify-full", name, pin, env=env, expected=1)
        marker.write_bytes(raw)
        blob.write_bytes(bytes([before[0] ^ 1]) + before[1:])
        self.call(R2, "fetch-full", name, pin, dest / "bad", env=env, expected=1)
        self.assertEqual(list(dest.iterdir()), [out])

    def test_uncommitted_and_mismatched_destination(self):
        self.synthetic_database()
        self.call(R2, "stage-full", NAME, data=b"incomplete")
        self.assertEqual(list(self.retained.glob("*.json")), [])
        self.call(R2, "promote-full", NAME, env=dict(self.env, V5SB_R2_PREFIX="other"), expected=1)
        self.call(R2, "discard-stage", NAME)
        self.call(R2, "promote-full", NAME, expected=1)
        self.assertEqual(list(self.bucket.rglob("*.json")), [])
        self.assertEqual(self.legacy.read_bytes(), b"preserve-the-legacy-copy")
        self.assertFalse(self.state.exists())


if __name__ == "__main__":
    unittest.main()
