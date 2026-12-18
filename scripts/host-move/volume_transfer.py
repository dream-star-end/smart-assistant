"""Append-only target recovery sequence. No path ever updates a populated Docker volume."""
import fcntl
import json
import os
import subprocess as sp
import time

from restore_lab import FLOOR, free
from snapshot import canonical, check, digest, private_dir, read_metadata, tree_summary
from sparse_files import preserved, sparse_paths
from target import write_record
from volume_engine import ROOT, coordinates, create, inventory
from volume_proof import attest, local_layout, read_docker, roster


def synced(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def budget(path, size, count):
    fs = os.statvfs(path)
    check(fs.f_bavail * fs.f_frsize >= FLOOR + size + count*4096 and fs.f_favail >= count+4096,
          "insufficient target capacity")


def copy(source, destination, facts, lock, deadline, binary, env):
    """Pin the Docker inode, including in rsync's receiver. No --delete or in-place writes."""
    fd = os.open(destination, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        check((st.st_dev, st.st_ino) == (facts["device"], facts["inode"]) and not os.listdir(fd),
              "refusing populated or substituted destination")
        check(time.time() < deadline, "expired materialization")
        argv = [binary, "-aHAXS", "--fsync", "--numeric-ids", "--modify-window=-1",
                "--no-specials", "--no-devices", "--ignore-existing", "--",
                str(source)+"/", f"/proc/self/fd/{fd}/"]
        with sp.Popen(argv, shell=False, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL,
                      env=env, pass_fds=(lock, fd), start_new_session=True) as proc:
            try:
                while proc.poll() is None:
                    check(time.time() < deadline and free(destination) > FLOOR,
                          "volume budget or deadline exceeded")
                    time.sleep(.1)
                check(proc.returncode == 0 and free(destination) > FLOOR, "volume copy failed")
            finally:
                if proc.poll() is None:
                    os.killpg(proc.pid, 9)
                    proc.wait()
        os.fsync(fd)
    finally:
        os.close(fd)


def verified(source, destination, expected):
    # Root metadata, content, links and xattrs, plus physical sparse extents.
    check(tree_summary(destination, single_volume=True)["treeSha256"] == expected,
          "incomplete or changed volume; keep inhibited")
    for rel, size in sparse_paths(source):
        check(preserved(source/rel, destination/rel, size), "lost sparse data")


def token(permit, name):
    return digest(canonical([permit, name]))


def read_state(root, grant, names):
    private_dir(root)
    entries = {p.name for p in root.iterdir()}
    if not entries:
        return {"permit": grant, "done": {}, "pending": None}
    check("state.json" in entries and entries <= {"state.json", ".next"}, "foreign volume journal")
    record = json.loads(read_metadata(root/"state.json"))
    done, pending = record["done"], record["pending"]
    check(record["permit"] == grant and isinstance(done, dict)
          and set(done) == set(names[:len(done)]) and (pending is None or
          (len(done) < len(names) and pending["name"] == names[len(done)]
           and pending["phase"] in ("creating", "copying"))), "wrong volume journal")
    return record


def read_engine(engine, record):
    items = inventory(engine)
    known = set(record["done"])
    pending = record["pending"]
    if pending is not None:
        known.add(pending["name"])
    check(set(items) == known, "unknown or missing Docker volume; reconcile offline")
    return items


def completed(items, rec, name, grant):
    observed = coordinates(items[name], name, token(grant, name))
    stamp = (ROOT/name/"_data").lstat().st_ctime_ns
    check(rec["done"][name] == {**observed, "changedNs": stamp}, "completed volume replaced")


def materialize(journal, source, approval, binary, env, *, status=False):
    """Caller authenticates approval and snapshot; local global lock excludes another recovery."""
    lock = os.open(ROOT, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return run(journal, source, approval, binary, env, status, lock)
    finally:
        os.close(lock)


def run(journal, source, approval, binary, env, status, lock):
    uids, engine, deadline = approval["uids"], approval["engine"], approval["expires"]
    layout = local_layout(source, uids)
    contents, _ = attest(layout)
    check(digest(canonical(contents)) == approval["volumeSha256"], "signed volume mismatch")
    pairs = [(name, uid, role) for uid, roles in roster(uids).items() for role, name in roles.items()]
    names = [p[0] for p in pairs]
    grant = digest(canonical(approval))
    record = read_state(journal, grant, names)
    items = read_engine(engine, record)
    pending = record["pending"]
    for name, uid, role in pairs:
        if name in record["done"]:
            completed(items, record, name, grant)
            verified(layout[uid][role][0], ROOT/name/"_data", contents[uid][role])
        elif name not in items:
            check(not os.path.lexists(ROOT/name), "unregistered volume directory")
    if status and len(record["done"]) != len(names):
        if pending:
            n = pending["name"]
            facts = coordinates(items[n], n, token(grant, n))
            if pending["phase"] == "copying":
                check(facts == pending["facts"], "pending volume replaced")
        return {"phase": "incomplete", "verified": len(record["done"]), "canCutover": False}
    if not status and not record["done"] and not pending:
        budget(ROOT, approval["bytes"], approval["entries"])
    for name, uid, role in pairs[len(record["done"]):]:
        check(not status and time.time() < deadline, "expired materialization")
        src, dest = layout[uid][role][0], ROOT/name/"_data"
        marker = token(grant, name)
        expected = None
        if record["pending"] is None:
            required = tree_summary(src, single_volume=True)
            check(required["treeSha256"] == contents[uid][role], "source changed during transfer")
            budget(ROOT, required.get("bytes", 0), required["entries"])
            read_engine(engine, record)
            check(time.time() < deadline, "expired materialization")
            record["pending"] = {"name": name, "phase": "creating"}
            write_record(journal, record)
            # An ambiguous create can only be resolved via inventory, never
            # by issuing a second create. Missing entries are blockers.
            check(time.time() < deadline, "expired materialization")
            expected = create(name, marker)
        items = read_engine(engine, record)
        facts = coordinates(items[name], name, marker)
        if record["pending"]["phase"] == "creating":
            check((expected is None or expected == facts) and not any(dest.iterdir()),
                  "ambiguous volume create")
            record["pending"] = {"name": name, "phase": "copying", "facts": facts}
            write_record(journal, record)
            copy(src, dest, facts, lock, deadline, binary, env)
        # After a lost copy result we verify in place, never overwrite,
        # even if the interrupted copy appears safe to resume.
        check(record["pending"]["facts"] == facts, "changed pending volume")
        verified(src, dest, contents[uid][role])
        synced(dest.parent)
        synced(ROOT)
        check(coordinates(read_engine(engine, record)[name], name, marker) == facts, "volume identity drift")
        record["done"][name] = {**facts, "changedNs": dest.lstat().st_ctime_ns}
        record["pending"] = None
        write_record(journal, record)
    read_engine(engine, record)
    # Cross-check via the real CLI and checkout adapter, including stopped containers.
    physical = read_docker(uids)
    actual, roots = attest(physical)
    check(actual == contents, "restored tree changed")
    last = read_engine(engine, record)
    for name in names:
        completed(last, record, name, grant)
    check(status or time.time() < deadline, "approval expired; inspect status")
    return {"phase": "materialized", "verified": len(names), "canCutover": False,
            "permit": grant, "volumeSha256": approval["volumeSha256"],
            "physicalSha256": digest(canonical(roots))}
