"""Exercise staged transfer with a real PG archive and cold copies of real WAL bytes."""
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest import mock

import capture
from inspect_source import ROLES
from snapshot import Refused, canonical, verify
from test_target import BLOB, SHA, CLI as TARGET, execute, synthetic_pg
from machine_identity import identity

CLI = Path(__file__).with_name("capture.py")


class ColdCapture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.base = Path(tmp.name)
        (cls.base / "frozen/objects").mkdir(parents=True)
        cls.dump, cls.baseline = synthetic_pg(cls.base)

    def setUp(self):
        self.dir = root = Path(tempfile.mkdtemp(dir=self.base))
        self.source, self.stage = root / "source", root / "stage"
        self.source.mkdir(mode=0o700)
        self.stage.mkdir(mode=0o700)
        (self.source / "host/cursor-external-api-outbox").mkdir(parents=True)
        (self.source / "host/note").write_text("release 1")
        for uid in (2, 5):
            for role in ROLES:
                path = self.source / "volumes" / str(uid) / role
                path.mkdir(parents=True)
                (path / "sample").write_text(str(uid) + "-" + role)
        ctx = {"version": 1, "source": "1"*64, "target": identity(), "uids": [2, 5],
               "edition": "selfhost", "planSha256": "a"*64, "release": "e"*40}
        self.scope = root / "scope"
        self.scope.write_bytes(canonical(ctx))
        self.seed = [sys.executable, "-B", CLI, "seed", "--source", self.source, "--work",
                     self.stage, "--context", self.scope]
        self.context = root / "context"
        self.ctx = dict(ctx, fenceSha256="b"*64, checkpoint="c"*64)
        self.context.write_bytes(canonical(self.ctx))
        self.key = root / "secret"
        self.pub = root / "publisher"
        execute("openssl", "genpkey", "-algorithm", "Ed25519", "-out", self.key)
        execute("openssl", "pkey", "-in", self.key, "-pubout", "-out", self.pub)
        self.seal = [*self.seed[:3], "seal", *self.seed[4:-1], self.context, "--key", self.key]

    def complete(self):
        for part in ("objects", "handoff", "release"):
            (self.source / part).mkdir()
            (self.source / part / "probe").write_text("ok")
        (self.source / "db.dump").write_bytes(self.dump)
        cold = self.source / "objects" / SHA[:2]
        cold.mkdir()
        (cold / SHA).write_bytes(BLOB)

    def wal(self, name):
        live = self.dir / ("origin-" + name)
        db = sqlite3.connect(live)
        self.addCleanup(db.close)
        db.executescript("""PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
          CREATE TABLE sample(k INTEGER PRIMARY KEY, v TEXT);
          INSERT INTO sample VALUES (7,'committed'); PRAGMA cache_size=2;
          BEGIN IMMEDIATE; INSERT INTO sample VALUES (8,'pending');""")
        db.executemany("INSERT INTO sample(v) VALUES(?)", [("x"*8000,)]*60)
        dest = self.source / "volumes/2/data" / name
        for ext in ("", "-wal", "-shm"):
            shutil.copy2(str(live)+ext, str(dest)+ext)
        return dest

    def test_incremental_and_sqlite(self):
        data = self.source / "volumes/2/data"
        sample = data / "sample"
        with (data / "sparse").open("wb") as fd:
            fd.seek(8 << 20)
            fd.write(b"end")
        os.setxattr(sample, "user.capture", b"evidence")
        (data / "rename").write_text("moved")
        (data / "gone").write_text("not in final")
        (data / "alias").symlink_to("gone")
        self.assertEqual(json.loads(execute(*self.seed))["phase"], "seeded")
        self.complete()
        stat = sample.stat()
        sample.write_text("z-data")
        os.utime(sample, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        (data / "gone").unlink()
        (data / "rename").rename(data / "moved")
        (data / "alias").unlink()
        (data / "alias").symlink_to("moved")
        os.link(data / "moved", data / "hard")
        db = self.wal("sessions.sqlite")
        before = [Path(str(db)+s).read_bytes() for s in ("", "-wal", "-shm")]
        rep = json.loads(execute(*self.seal))
        self.assertEqual((rep["phase"], rep["wal"], rep["sqlite"]), ("sealed", 1, 1))
        self.assertEqual(before, [Path(str(db)+s).read_bytes() for s in ("", "-wal", "-shm")])
        self.assertFalse(rep["canCutover"])
        self.assertEqual(verify(self.stage / "seal", self.ctx, self.pub), rep["manifestSha256"])
        copy = self.stage / "seal/payload/volumes/2/data"
        self.assertEqual((copy / "sample").read_text(), "z-data")
        self.assertEqual(os.getxattr(copy / "sample", "user.capture"), b"evidence")
        sparse = (copy / "sparse").stat()
        self.assertLess(sparse.st_blocks * 512, sparse.st_size)
        self.assertEqual(os.readlink(copy / "alias"), "moved")
        self.assertTrue((copy / "hard").samefile(copy / "moved"))
        self.assertFalse((copy / "gone").exists() or (copy / "rename").exists())
        self.assertTrue((self.stage / "seed/payload/volumes/2/data/gone").exists())
        self.assertFalse((copy / "sessions.sqlite-wal").exists())
        result = sqlite3.connect((copy / "sessions.sqlite").as_uri()+"?mode=ro&immutable=1", uri=True)
        self.addCleanup(result.close)
        self.assertEqual(result.execute("SELECT * FROM sample").fetchall(), [(7, "committed")])
        execute(*self.seal, success=False)
        self.check_target(rep)

    def check_target(self, rep):
        root = self.dir
        dest = root / "target"
        dest.mkdir(mode=0o700)
        issuer = root / "issuer"
        execute("openssl", "genpkey", "-algorithm", "Ed25519", "-out", issuer)
        execute("openssl", "pkey", "-in", issuer, "-pubout", "-out", root / "authority")
        baseline = dict(self.baseline, checkpoint=self.ctx["checkpoint"])
        (root / "baseline").write_bytes(canonical(baseline))
        args = ["--mode", "rehearsal", "--root", dest, "--bundle", self.stage / "seal",
                "--context", self.context, "--baseline", root / "baseline", "--publisher", self.pub,
                "--authority", root / "authority"]
        request = root / "request"
        request.write_bytes(execute(TARGET, "propose", *args, "--expires", str(int(time.time())+600)))
        sig = root / "approval"
        execute("openssl", "pkeyutl", "-sign", "-rawin", "-inkey", issuer, "-in", request, "-out", sig)
        receipt = json.loads(execute(TARGET, "rehearse", *args, "--request", request, "--signature", sig))
        self.assertEqual(receipt["phase"], "restored")
        self.assertEqual(receipt["manifestSha256"], rep["manifestSha256"])
        proof = json.loads((dest / "snapshot/payload/handoff/file-capture.json").read_bytes())
        self.assertEqual(receipt["volumeSha256"], proof["volumeSha256"])
        sparse = (dest / "snapshot/payload/volumes/2/data/sparse").stat()
        self.assertLess(sparse.st_blocks * 512, sparse.st_size)

    def test_missing_frozen_settlement_directory_blocks_seal(self):
        execute(*self.seed)
        self.complete()
        (self.source/"host/cursor-external-api-outbox").rmdir()
        rejected = json.loads(execute(*self.seal, success=False))
        self.assertFalse(rejected["canCutover"])
        self.assertIn("settlement evidence", rejected["rejected"])
        self.assertFalse((self.stage/"seal/manifest").exists())

    def test_wal_corruption_and_ambiguous_sidecars(self):
        self.complete()
        cold = self.wal("file.db")
        wal = Path(str(cold)+"-wal")
        raw = bytearray(wal.read_bytes())
        raw[70] ^= 1
        wal.write_bytes(raw)
        execute(*self.seal, success=False)
        self.assertFalse((self.stage / "seal").exists())
        self.assertTrue(wal.exists())

    def test_resume_and_checksum(self):
        original = capture.transfer

        def interrupted(args, payload, previous, lock):
            (payload / "host").mkdir()
            (payload / "host/note").write_text("damaged!!")
            raise OSError("interrupted")

        with mock.patch.object(capture, "transfer", interrupted), \
                mock.patch.object(sys, "argv", list(map(str, self.seed[2:]))):
            with self.assertRaisesRegex(OSError, "interrupted"):
                capture.main()
        self.assertIs(original, capture.transfer)
        note = self.source / "host/note"
        stat = note.stat()
        note.write_text("release 2")
        execute(*self.seed, success=False)
        note.write_text("release 1")
        os.utime(note, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        execute(*self.seed)
        self.assertEqual((self.stage / "seed/payload/host/note").read_text(), "release 1")

    def test_capacity_and_tenant_boundary(self):
        with mock.patch("capture.free", return_value=capture.FLOOR), \
                mock.patch.object(sys, "argv", list(map(str, self.seed[2:]))):
            with self.assertRaisesRegex(Refused, "capacity"):
                capture.main()
        self.assertFalse(any(self.stage.iterdir()))
        other = self.source / "volumes/5/data/cross"
        os.link(self.source / "volumes/2/data/sample", other)
        execute(*self.seed, success=False)
        other.unlink()
        other.symlink_to("../../2/data/sample")
        execute(*self.seed, success=False)
        self.assertFalse(any(self.stage.iterdir()))

    def test_sqlite_reference_and_sidecar_rejection(self):
        self.complete()
        orphan = self.source / "host/orphan-wal"
        orphan.write_bytes(b"unknown")
        execute(*self.seal, success=False)
        self.assertFalse(any(self.stage.iterdir()))
        orphan.unlink()
        db = sqlite3.connect(self.source / "host/foreign.sqlite")
        db.executescript("CREATE TABLE owner(id integer primary key);"
                         "CREATE TABLE child(uid integer references owner(id));"
                         "INSERT INTO child VALUES (1);")
        db.close()
        reason = execute(*self.seal, success=False)
        self.assertIn(b"sqlite reference", reason)
        self.assertFalse((self.stage / "seal").exists())

    def test_preseed_drift_and_foreign_files(self):
        (self.stage / "keep").write_text("foreign")
        execute(*self.seed, success=False)
        self.assertEqual((self.stage / "keep").read_text(), "foreign")
        (self.stage / "keep").unlink()
        execute(*self.seed)
        self.complete()
        (self.stage / "seed/payload/host/note").write_text("changed")
        execute(*self.seal, success=False)
        self.assertFalse((self.stage / "seal").exists())


if __name__ == "__main__":
    unittest.main()
