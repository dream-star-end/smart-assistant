#!/usr/bin/env python3
"""Offline integrity/sealing layer. Only trusted, private, frozen staging trees.

The caller supplies the expected context and an independent Ed25519 key.
Nothing here acquires a fence, enables service, or writes to a live cluster.
"""
import argparse
import collections
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess as sp
import sys
import tempfile

from inspect_source import ROLES

REQUIRED = frozenset(("users", "agent_containers", "client_sessions", "credit_ledger",
                      "usage_records", "client_session_turn_tape_records",
                      "client_session_turn_tape_model_records", "client_session_live_frames"))
OBJECTS = {"db.dump", "host", "volumes", "objects", "release", "handoff"}
MAX_METADATA = 8 << 20


class Refused(ValueError):
    """Only literal non-sensitive failure reasons, safe for operator reports."""


def check(test, reason):
    if not test:
        raise Refused(reason)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_metadata(path):
    st = path.lstat()
    check(stat.S_ISREG(st.st_mode) and st.st_size <= MAX_METADATA, "invalid metadata")
    return path.read_bytes()


def validate_context(ctx):
    check(set(ctx) == {"version", "checkpoint", "source", "target", "edition",
                       "uids", "release", "planSha256", "fenceSha256"}, "context fields")
    check(ctx["version"] == 1 and ctx["edition"] in ("selfhost", "commercial"), "edition")
    for k in ("checkpoint", "source", "target", "release"):
        check(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,119}", ctx[k]), "bad scope")
    check(ctx["source"] != ctx["target"], "same target")
    for k in ("planSha256", "fenceSha256"):
        check(re.fullmatch(r"[a-f0-9]{64}", ctx[k]) and ctx[k] != "0"*64, "bad proof reference")
    check(isinstance(ctx["uids"], list) and ctx["uids"] and
          all(type(uid) is int and uid > 0 for uid in ctx["uids"]) and
          sorted(set(ctx["uids"])) == ctx["uids"], "invalid owner roster")


def validate_layout(root, ctx, runtime=None):
    check({p.name for p in root.iterdir()} == OBJECTS, "unexpected or missing section")
    for key in OBJECTS - {"db.dump"}:
        check(stat.S_ISDIR((root / key).lstat().st_mode), "section must be directory")
    for key in ("host", "release", "handoff"):
        check(any((root / key).iterdir()), "empty required section")
    users = root / "volumes"
    check({p.name for p in users.iterdir()} == {str(i) for i in ctx["uids"]}, "user roster")
    for user in users.iterdir():
        check(stat.S_ISDIR(user.lstat().st_mode), "volume owner")
        check({p.name for p in user.iterdir()} == set(ROLES), "five volumes required")
        for role in user.iterdir():
            check(stat.S_ISDIR(role.lstat().st_mode), "volume role")
        check(any((user / "data").iterdir()), "empty user data")
    archive = root / "db.dump"
    check(stat.S_ISREG(archive.lstat().st_mode), "unsafe pg archive")
    with archive.open("rb") as f:
        check(f.read(5) == b"PGDMP", "expected PG custom format")
    tool = runtime / "usr/lib/postgresql/16/bin/pg_restore" if runtime else "pg_restore"
    env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
    if runtime:
        env["LD_LIBRARY_PATH"] = str(runtime / "deps")
    listing = sp.check_output([tool, "--list", str(archive)], stderr=sp.DEVNULL,
                              timeout=120, env=env)
    tables = {k.decode("ascii") for k in re.findall(
        rb"^\d+; \d+ \d+ TABLE DATA public ([a-z0-9_]+) ", listing, re.M)}
    check(REQUIRED <= tables, "not full: missing required TABLE DATA")
    # Traverses compressed data too. Never executes SQL.
    sp.run([tool, "--file=/dev/null", str(archive)], check=True,
           stderr=sp.DEVNULL, timeout=7200, env=env)


def file_hash(path):
    with path.open("rb") as f:
        header = f.read(16)
        if header == b"SQLite format 3\0":
            for suffix in ("-wal", "-journal", "-shm"):
                check(not os.path.lexists(str(path) + suffix), "unsealed SQLite sidecar")
            db = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
            try:
                db.execute("pragma trusted_schema=off")
                check(db.execute("pragma integrity_check").fetchall() == [("ok",)], "sqlite integrity")
                check(db.execute("pragma foreign_key_check").fetchone() is None, "sqlite reference")
            finally:
                db.close()
        h = hashlib.sha256(header)
        while chunk := f.read(1 << 20):
            h.update(chunk)
        return h.hexdigest()


def tree_summary(root, *, raw=False, single_volume=False):
    # Hard links are permitted only inside the same data boundary; names
    # and xattrs are hashed, not included in the portable public report.
    records, links = {}, {}
    count = collections.Counter()
    root_dev = root.stat().st_dev

    def scan(path, domain):
        before = path.lstat()
        check(before.st_dev == root_dev and not os.path.ismount(path), "nested mount")
        rel = path.relative_to(root)
        meta = [before.st_mode, before.st_uid, before.st_gid, before.st_mtime_ns]
        attrs = sorted(os.listxattr(path, follow_symlinks=False))
        meta.append({key: digest(os.getxattr(path, key, follow_symlinks=False)) for key in attrs})
        if stat.S_ISDIR(before.st_mode):
            for item in sorted(path.iterdir()):
                scan(item, domain)
        elif stat.S_ISREG(before.st_mode):
            if before.st_nlink > 1:
                old = links.setdefault(before.st_ino, [domain, str(rel), before.st_nlink])
                check(old[0] == domain, "cross-boundary hard link")
                old[2] -= 1
                meta.append(old[1])
            if raw:
                with path.open("rb") as fd:
                    content = hashlib.file_digest(fd, "sha256").hexdigest()
            else:
                content = file_hash(path)
            meta.extend([before.st_size, content])
            count["files"] += 1
            count["bytes"] += before.st_size
        elif stat.S_ISLNK(before.st_mode):
            target = os.readlink(path)
            check(not os.path.isabs(target) and (path.parent / target).resolve().is_relative_to(domain),
                  "link leaves data boundary")
            meta.append(target)
        else:
            raise ValueError("nonportable special file")
        after = path.lstat()
        check((before.st_ino, before.st_ctime_ns, before.st_size) ==
              (after.st_ino, after.st_ctime_ns, after.st_size), "snapshot changed")
        records[str(rel)] = digest(canonical(meta))

    if single_volume:
        check(stat.S_ISDIR(root.lstat().st_mode), "missing volume root")
        scan(root, root)
    else:
        for section in sorted(root.iterdir()):
            if section.name == "volumes":
                check(stat.S_ISDIR(section.lstat().st_mode), "bad volumes root")
                for user in sorted(section.iterdir()):
                    check(stat.S_ISDIR(user.lstat().st_mode), "bad volume owner")
                    for role in sorted(user.iterdir()):
                        scan(role, role)
            else:
                scan(section, section)
    check(all(v[2] == 0 for v in links.values()), "external hard link")
    return {**count, "entries": len(records), "treeSha256": digest(canonical(records))}


def seal_body(payload, ctx, runtime=None):
    validate_context(ctx)
    check(stat.S_ISDIR(payload.lstat().st_mode), "missing payload")
    validate_layout(payload, ctx, runtime)
    return canonical({"context": ctx, "inventory": tree_summary(payload)})


def private_dir(path):
    st = path.lstat()
    check(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and
          st.st_mode & 0o077 == 0 and path.resolve() == path, "use a private staging directory")


def verify(bundle, ctx, pub, runtime=None):
    private_dir(bundle)
    check({p.name for p in bundle.iterdir()} == {"payload", "manifest", "sig"}, "incomplete bundle")
    raw = read_metadata(bundle / "manifest")
    read_metadata(bundle / "sig")
    sp.run(["openssl", "pkeyutl", "-verify", "-pubin", "-rawin", "-inkey", str(pub),
            "-in", str(bundle / "manifest"), "-sigfile", str(bundle / "sig")],
           stdout=sp.DEVNULL, stderr=sp.DEVNULL, check=True, timeout=30)
    check(json.loads(raw)["context"] == ctx, "wrong recovery point")
    check(raw == seal_body(bundle / "payload", ctx, runtime), "manifest mismatch")
    return digest(raw)


def pack(source, out_parent, ctx, key):
    private_dir(source)
    private_dir(out_parent)
    check(not out_parent.is_relative_to(source) and not source.is_relative_to(out_parent),
          "overlapping roots")
    key_stat = key.lstat()
    check(stat.S_ISREG(key_stat.st_mode) and not key_stat.st_mode & 0o077 and
          key_stat.st_uid == os.getuid(), "private signing key required")
    raw = seal_body(source, ctx)
    # New bundles must account for the outbox. Keep verification of older
    # archives independent of the current admission policy.
    from outbox_proof import inspect
    inspect(source, ctx)
    # New private directory only; neither a pre-existing output nor a source
    # directory can become a deletion or rsync overwrite target.
    bundle = Path(tempfile.mkdtemp(prefix="recovery-", dir=out_parent))
    payload = bundle / "payload"
    payload.mkdir(mode=0o700)
    sp.run(["rsync", "-aHAXS", "--modify-window=-1", "--numeric-ids", "--no-devices", "--no-specials",
            "--", str(source) + "/", str(payload) + "/"], check=True, stderr=sp.DEVNULL)
    check(raw == seal_body(payload, ctx), "copy differs")
    (bundle / "manifest").write_bytes(raw)
    sp.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(key),
            "-in", str(bundle / "manifest"), "-out", str(bundle / "sig")],
           stdin=sp.DEVNULL, stderr=sp.DEVNULL, check=True, timeout=30)
    return bundle


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("verb", choices=["pack", "verify"])
    parser.add_argument("--context", required=True, type=Path)
    parser.add_argument("--key", required=True, type=Path)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--output-parent", type=Path)
    args = parser.parse_args()
    root = args.root.absolute()
    check(not args.key.resolve().is_relative_to(root), "key cannot be in bundle")
    check(not args.context.resolve().is_relative_to(root), "use independent context")
    ctx = json.loads(read_metadata(args.context))
    if args.verb == "pack":
        check(args.output_parent, "output parent required")
        bundle = pack(root, args.output_parent.absolute(), ctx, args.key)
        print(json.dumps({"created": bundle.name, "canCutover": False}))
    else:
        print(json.dumps({"verifiedSha256": verify(root, ctx, args.key), "canCutover": False}))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError,
            sqlite3.DatabaseError, sp.SubprocessError) as exc:
        reason = str(exc) if isinstance(exc, Refused) else type(exc).__name__
        print(json.dumps({"rejected": reason, "canCutover": False}))
        sys.exit(1)
