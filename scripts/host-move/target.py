#!/usr/bin/env python3
"""Offline target initialization, resumable ingest and network-isolated PG rehearsal."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess as sp
import sys
import time

from bootstrap import installed, tool_env
from volume_proof import volume_digest
from sparse_files import check_copy
from restore_lab import ENV, FLOOR, free, restore
import outbox_proof
import cron_proof
import drain_proof
from snapshot import Refused, canonical, check, digest, private_dir, read_metadata, verify
from target_profile import authorize, eligible, profile, public_pin, target_spec

PHASES = ("prepared", "copying", "verified", "restored")


def write_record(root, record):
    draft = root / ".next"
    if os.path.lexists(draft):
        st = draft.lstat()
        check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == os.getuid(),
              "foreign draft")
        draft.unlink()
    with draft.open("xb") as out:
        out.write(canonical(record))
        out.flush()
        os.fsync(out.fileno())
    os.replace(draft, root / "state.json")
    dfd = os.open(root, os.O_DIRECTORY)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def state(root, pin):
    files = {p.name for p in root.iterdir()}
    if not files:
        record = {"job": pin, "phase": PHASES[0], "canCutover": False}
        write_record(root, record)
        return record
    check("state.json" in files and files <= {"state.json", ".next", "snapshot"}, "occupied target")
    record = json.loads(read_metadata(root / "state.json"))
    check(record["job"] == pin and record["phase"] in PHASES and record["canCutover"] is False,
          "other target job")
    if record["phase"] == "prepared":
        check("snapshot" not in files, "unclaimed snapshot")
    if record["phase"] in ("verified", "restored"):
        check("snapshot" in files, "lost verified snapshot")
    return record


def advance(root, record, phase, **fields):
    check(PHASES.index(phase) == PHASES.index(record["phase"]) + 1, "phase order")
    record.update(phase=phase, **fields)
    write_record(root, record)


def copy_stage(source, destination, lock, runtime=None):
    if not destination.exists():
        destination.mkdir(mode=0o700)
    private_dir(destination)
    argv = [runtime / "usr/bin/rsync" if runtime else "/usr/bin/rsync", "-aHAXS", "--modify-window=-1", "--partial", "--no-whole-file", "--checksum", "--fsync", "--numeric-ids",
            "--no-devices", "--no-specials", "--", str(source) + "/", str(destination) + "/"]
    with sp.Popen(argv, env=tool_env(runtime) if runtime else ENV, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL,
                  start_new_session=True, pass_fds=(lock,)) as proc:
        try:
            start = time.monotonic()
            while proc.poll() is None:
                check(time.monotonic()-start < 14400 and free(destination) > FLOOR,
                      "copy runtime or space limit")
                time.sleep(0.25)
            check(proc.returncode == 0 and free(destination) > FLOOR, "copy failed")
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid, 9)
                proc.wait()


def fresh(args, spec):
    check(time.time() < spec["expires"], "expired approval")
    facts = profile(args.root, args.runtime)
    check(all(facts[k] == v for k, v in spec["identity"].items()), "target drift")
    check(spec["publisher"] == public_pin(args.publisher)
          and spec["authority"] == public_pin(args.authority), "key drift")
    eligible(facts, args.mode, spec["source"], FLOOR, 4096)


def bind_kit(args):
    args.runtime, args.kit_scope = None, {}
    if args.verb == "probe" or not any((args.kit_root, args.kit_publisher, args.kit_sha256)):
        return
    check(all((args.kit_root, args.kit_publisher, args.kit_sha256)), "incomplete kit binding")
    check(not args.kit_root.is_relative_to(args.root) and not args.root.is_relative_to(args.kit_root)
          and not args.kit_root.is_relative_to(args.bundle)
          and not args.bundle.is_relative_to(args.kit_root), "mixed kit and transfer")
    ctx = json.loads(read_metadata(args.context))
    receipt = installed(args.kit_root, args.kit_publisher, args.authority, args.kit_sha256,
                        args.mode, ctx["source"], ctx["release"])
    args.runtime = args.kit_root / "installed/runtime/payload"
    args.kit_scope = {"kitSha256": args.kit_sha256, "installation": receipt["approval"]}


def run_locked(args, lock):
    bind_kit(args)
    facts = profile(args.root, args.runtime)
    if args.verb == "probe":
        return facts
    if args.verb == "propose":
        spec, _, _ = target_spec(args, facts, args.expires)
        check(not any(args.root.iterdir()), "nonempty target")
        return spec
    pin, spec, ctx, base = authorize(args, facts)
    fresh(args, spec)
    record = state(args.root, pin)
    if args.verb == "prepare" and record["phase"] in ("prepared", "copying"):
        return {"job": pin, "phase": record["phase"], "canCutover": False}
    dest = args.root / "snapshot"
    if record["phase"] == "prepared":
        advance(args.root, record, "copying")
    if record["phase"] == "copying":
        copy_stage(args.bundle, dest, lock, args.runtime)
        check_copy(args.bundle, dest, lock, tool_env(args.runtime) if args.runtime else ENV, 32768,
                   args.runtime / "usr/bin/rsync" if args.runtime else "/usr/bin/rsync")
    # A previous receipt cannot excuse missing or altered bytes.
    check(verify(dest, ctx, args.publisher, args.runtime) == spec["manifestSha256"], "target manifest changed")
    fresh(args, spec)
    if record["phase"] == "copying":
        advance(args.root, record, "verified", manifestSha256=spec["manifestSha256"])
    if args.verb == "prepare":
        return {"job": pin, "phase": record["phase"], "canCutover": False}
    volume_sha = volume_digest(dest / "payload/volumes", ctx["uids"])
    capture = dest / "payload/handoff/file-capture.json"
    if os.path.lexists(capture):
        info = json.loads(read_metadata(capture))
        check(info["domain"] == "oc-v5-file-capture/v1" and info["checkpoint"] == ctx["checkpoint"]
              and info["volumeSha256"] == volume_sha, "wrong captured volumes")
    cron = cron_proof.inspect(dest/"payload", ctx, spec["manifestSha256"])
    check(canonical(spec.get("cron")) == canonical(cron), "cron inventory drift")
    outbox = outbox_proof.inspect(dest/"payload", ctx)
    check(canonical(spec["outbox"]) == canonical(outbox[0]), "outbox inventory drift")
    if record["phase"] == "verified":
        check(free(args.root) >= FLOOR + 3*base["pgBytes"], "insufficient restore space")
        result = restore(dest / "payload", args.root, ctx["uids"], base, args.runtime, outbox=outbox)
        result["cron"] = cron
        if "cronWindow" in spec:
            result["cronWindow"] = spec["cronWindow"]
        fresh(args, spec)
        advance(args.root, record, "restored", rehearsal=result, volumeSha256=volume_sha)
    check(record["phase"] == "restored" and record["manifestSha256"] == spec["manifestSha256"]
          and canonical(record["rehearsal"]["scope"]) == canonical(base["scope"])
          and record["rehearsal"]["rows"] == base["rows"]
          and record["rehearsal"]["contentSha256"] == base["contentSha256"]
          and record["rehearsal"]["dataSha256"] == base["dataSha256"]
          and record["rehearsal"]["rosterSha256"] == digest(canonical(ctx["uids"])),
          "invalid receipt")
    check(canonical(record["rehearsal"].get("cron")) == canonical(cron), "cron readback drift")
    check(canonical(record["rehearsal"].get("cronWindow")) == canonical(spec.get("cronWindow")),
          "window readback drift")
    drain_proof.validate(record["rehearsal"])
    outbox_proof.validate(ctx, spec["outbox"], record["rehearsal"].get("outbox"))
    # Older receipts are still readable but cannot become a volume checkout
    # authorization without a new rehearsal.
    check(record.get("volumeSha256", volume_sha) == volume_sha, "volume receipt drift")
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="verb", required=True)
    for verb in ("probe", "propose", "prepare", "rehearse"):
        sub = subs.add_parser(verb)
        sub.add_argument("--root", type=Path, required=True)
        if verb == "probe":
            continue
        sub.add_argument("--cron-window", type=Path)
        sub.add_argument("--cron-signature", type=Path)
        sub.add_argument("--cron-policy", type=Path)
        sub.add_argument("--kit-root", type=Path)
        sub.add_argument("--kit-publisher", type=Path)
        sub.add_argument("--kit-sha256")
        sub.add_argument("--mode", choices=("standby", "rehearsal"), required=True)
        for field in ["context", "baseline", "bundle", "publisher", "authority"]:
            sub.add_argument("--" + field, required=True, type=Path)
        if verb == "propose":
            sub.add_argument("--expires", required=True, type=int)
        else:
            sub.add_argument("--request", required=True, type=Path)
            sub.add_argument("--signature", required=True, type=Path)
    args = parser.parse_args()
    check(os.geteuid() == 0, "run from trusted target administration context")
    private_dir(args.root)
    fd = os.open(args.root, os.O_NOFOLLOW | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = run_locked(args, fd)
        print(canonical(result).decode())
    finally:
        os.close(fd)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError,
            sqlite3.DatabaseError, sp.SubprocessError) as exc:
        reason = str(exc) if isinstance(exc, Refused) else type(exc).__name__
        print(json.dumps({"canCutover": False, "rejected": reason}))
        sys.exit(1)
