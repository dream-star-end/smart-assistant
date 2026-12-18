"""Normalize SQLite on disposable, cold copies only, never on a live mount."""
import hashlib
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import struct
import tempfile
import time

from snapshot import check, digest, file_hash

SQLITE = b"SQLite format 3\0"


def plain(path):
    st = path.lstat()
    check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, "unsafe sqlite or sidecar")
    return st


def wal_checksum(data, order, previous=(0, 0)):
    # SQLite file format section 4.2 (rolling checksum, not a security hash).
    a, b = previous
    for x, y in struct.iter_unpack(order+"II", data):
        a = (a + x + b) & 0xffffffff
        b = (b + y + a) & 0xffffffff
    return a, b


def wal_boundary(path):
    # A checkpoint API can silently ignore an invalid WAL. Require an exact
    # match between the last committed frame on disk and SQLite's own recovery
    # result. Do not interpret uncommitted tail frames as committed.
    size = plain(path).st_size
    if size == 0:
        return 0
    with path.open("rb") as f:
        header = f.read(32)
        check(len(header) == 32, "short wal header")
        magic, version, page = struct.unpack(">III", header[:12])
        check(magic in (0x377f0682, 0x377f0683) and version == 3007000
              and 512 <= page <= 65536 and not page & (page-1), "invalid wal header")
        check((size-32) % (page+24) == 0, "partial wal frame")
        order = "<" if magic == 0x377f0682 else ">"
        checksum = wal_checksum(header[:24], order)
        check(checksum == struct.unpack(">II", header[24:]), "bad wal header checksum")
        count, commit = (size-32) // (page+24), 0
        for i in range(count):
            frame = f.read(24)
            # Old salts may follow a WAL reset. Refuse ambiguous histories
            # rather than choosing which suffix to throw away.
            check(len(frame) == 24 and frame[8:16] == header[16:24], "ambiguous wal history")
            # Even a damaged commit marker can look like a valid pending
            # tail. Verify those bytes as well, before letting SQLite ignore it.
            check(frame[:4] != bytes(4), "invalid wal page")
            checksum = wal_checksum(frame[:8] + f.read(page), order, checksum)
            check(checksum == struct.unpack(">II", frame[16:24]), "bad wal frame checksum")
            if frame[4:8] != bytes(4):
                commit = i+1
        return commit


def sqlite_files(root):
    dbs, sidecars = set(), set()
    for parent, _, names in os.walk(root, onerror=raise_error):
        for name in names:
            path = Path(parent, name)
            if name.endswith(("-wal", "-shm")):
                sidecars.add(path)
            if not stat.S_ISREG(path.lstat().st_mode):
                continue
            with path.open("rb") as f:
                if f.read(16) == SQLITE:
                    plain(path)
                    dbs.add(path)
    check(all(Path(str(p)[:-4]) in dbs for p in sidecars), "orphan sqlite sidecar")
    result = []
    for path in sorted(dbs):
        wal, shm, journal = (Path(str(path) + ext) for ext in ("-wal", "-shm", "-journal"))
        check(not os.path.lexists(journal), "rollback journal requires separate recovery")
        has_wal = os.path.lexists(wal)
        has_shm = os.path.lexists(shm)
        check(not has_shm or has_wal, "unclassified sqlite sidecar")
        if has_shm:
            check(plain(shm).st_size % 32768 == 0 and shm not in dbs, "invalid shared memory")
        if has_wal:
            plain(wal)
            check(wal not in dbs, "ambiguous sidecar database")
        result.append((path, wal if has_wal else None, shm if has_shm else None))
    return result


def raise_error(exc):
    raise exc


def integrity(db):
    db.execute("PRAGMA trusted_schema=OFF")
    check(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "sqlite integrity")
    check(db.execute("PRAGMA foreign_key_check").fetchone() is None, "sqlite reference")


def page_hash(path):
    # sqlite3_backup may rewrite the file change counter, schema cookie,
    # version-valid-for, writer/read version and SQLite library version.
    # Hash all other bytes, including the b-trees and freelist.
    h = hashlib.sha256()
    with path.open("rb") as fd:
        header = bytearray(fd.read(100))
        check(len(header) == 100 and header[:16] == SQLITE, "invalid sqlite header")
        for a, b in ((18, 20), (24, 28), (40, 44), (92, 100)):
            header[a:b] = bytes(b-a)
        h.update(header)
        while chunk := fd.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def convert(path, wal, shm, temp):
    expected = wal_boundary(wal) if wal else 0
    st = plain(path)
    parent = path.parent
    stamp = parent.stat()
    deadline = time.monotonic()+1800

    def progress(status, remaining, total):
        check(time.monotonic() < deadline, "sqlite backup timeout")

    with tempfile.TemporaryDirectory(dir=temp, prefix=".sqlite-") as d:
        cold, output = Path(d, "original"), Path(d, "backup")
        # These are inside a new, unpublished private copy. Never reuse an
        # inherited shared-memory index when reconstructing a cold database.
        path.rename(cold)
        if wal:
            wal.rename(Path(d, "original-wal"))
        if shm:
            shm.rename(Path(d, "quarantined-shm"))
        source = sqlite3.connect(cold.as_uri()+"?mode=rw", uri=True, timeout=2)
        try:
            source.execute("PRAGMA trusted_schema=OFF")
            if wal:
                busy, frames, flushed = source.execute("PRAGMA wal_checkpoint(FULL)").fetchone()
                check(not busy and frames == flushed == expected, "wal recovery did not match file")
            integrity(source)
            out = sqlite3.connect(output, timeout=2)
            try:
                source.backup(out, pages=256, progress=progress, sleep=0.05)
                check(out.execute("PRAGMA journal_mode=DELETE").fetchone()[0] == "delete",
                      "failed to close sqlite journal")
                integrity(out)
            finally:
                out.close()
        finally:
            source.close()
        check(page_hash(cold) == page_hash(output), "backup pages differ")
        if os.geteuid() == 0:
            os.chown(output, st.st_uid, st.st_gid)
        shutil.copystat(cold, output)
        os.utime(output, ns=(st.st_atime_ns, st.st_mtime_ns))
        copied = output.stat()
        check((copied.st_mode, copied.st_uid, copied.st_gid) ==
              (st.st_mode, st.st_uid, st.st_gid), "sqlite owner or permissions changed")
        check(set(os.listxattr(cold)) == set(os.listxattr(output)), "sqlite xattr set drift")
        for key in os.listxattr(cold):
            check(os.getxattr(cold, key) == os.getxattr(output, key), "sqlite xattr changed")
        with output.open("rb") as fd:
            os.fsync(fd.fileno())
        output.rename(path)
        os.utime(parent, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        return {"committedFrame": expected, "wal": bool(wal), "sha256": file_hash(path)}


def normalize(payload, scratch):
    # Only normalize explicitly staged user/instance storage; never rewrite
    # application artifacts, archived objects, handoff evidence, or dumps.
    report = {}
    for name in ("host", "volumes"):
        for db, wal, shm in sqlite_files(payload / name):
            key = digest(os.fsencode(db.relative_to(payload)))
            report[key] = convert(db, wal, shm, scratch)
    return report
