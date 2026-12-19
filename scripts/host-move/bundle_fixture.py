"""End-to-end seal, restore and rejection checks on the disposable PG fixture."""
import json
import os
from pathlib import Path
import sqlite3

from inspect_source import ROLES

TOOL = Path(__file__).with_name("snapshot.py")


def exercise(case, archive):
    root = case.root
    base, dest = root / "frozen", root / "bundles"
    for node in (base, dest):
        node.mkdir(mode=0o700)
    for item in ("host", "release", "objects", "handoff"):
        (base / item).mkdir()
        (base / item / "sample").write_text("evidence")
    for uid in ("2", "5"):
        for name in ROLES:
            volume = base / "volumes" / uid / name
            volume.mkdir(parents=True)
            (volume / "fixture").write_text(uid + "-" + name)
    home = base / "volumes/2/data"
    (home / "link").symlink_to("fixture")
    os.link(home / "fixture", home / "hard")
    db = sqlite3.connect(home / "taskboard.db")
    db.executescript("create table flag(id integer primary key);insert into flag values(123);")
    db.close()
    context = {"version": 1, "checkpoint": "checkpoint-1", "source": "src",
               "target": "dst", "edition": "selfhost", "uids": [2, 5],
               "release": "test-release", "planSha256": "1"*64, "fenceSha256": "2"*64}
    path = root / "context.json"
    path.write_text(json.dumps(context))
    key, pub = root / "key", root / "pub"
    case.call("openssl", "genpkey", "-algorithm", "Ed25519", "-out", key)
    case.call("openssl", "pkey", "-in", key, "-pubout", "-out", pub)
    pack = [TOOL, "pack", "--root", base, "--output-parent", dest,
            "--context", path, "--key", key]
    (base / "db.dump").write_bytes(archive)
    (base / "host/cursor-external-api-outbox").mkdir()
    name = json.loads(case.call(*pack))["created"]
    bundle = dest / name
    verify = [TOOL, "verify", "--root", bundle, "--context", path, "--key", pub]
    case.assertFalse(json.loads(case.call(*verify))["canCutover"])
    copied = bundle / "payload"
    case.call("createdb", "bundle_restored")
    case.call("pg_restore", "-e", "-d", "bundle_restored", copied / "db.dump")
    case.assertEqual(case.call("psql", "-XAt", "-d", "bundle_restored", "-c",
                              "select id from client_session_turn_tape_records"), b"42\n")
    db = sqlite3.connect((copied / "volumes/2/data/taskboard.db").as_uri() + "?mode=ro", uri=True)
    case.assertEqual(db.execute("select id from flag").fetchone(), (123,))
    db.close()
    path.write_text(json.dumps(dict(context, checkpoint="mixed-point")))
    case.call(*verify, expected=1)
    path.write_text(json.dumps(context))
    changed = copied / "volumes/2/data/fixture"
    before = changed.stat()
    changed.write_text("9-data")
    os.utime(changed, ns=(before.st_atime_ns, before.st_mtime_ns))
    case.call(*verify, expected=1)
    bad = home / "escape"
    bad.symlink_to("/nonportable")
    case.call(*pack, expected=1)
    bad.unlink()
    wal = home / "taskboard.db-wal"
    wal.write_bytes(b"pending")
    case.call(*pack, expected=1)
    wal.unlink()
    os.link(home / "fixture", base / "volumes/5/data/cross")
    case.call(*pack, expected=1)
    (base / "volumes/5/data/cross").unlink()
    core = case.call("pg_dump", "-Fc", "--exclude-table-data=client_session_turn_tape_records",
                     "-d", "openclaude_v5_selfhost")
    (base / "db.dump").write_bytes(core)
    case.call(*pack, expected=1)
    case.assertEqual(list(dest.iterdir()), [bundle])
