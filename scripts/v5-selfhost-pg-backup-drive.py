#!/usr/bin/env python3
"""Opt-in full-only, write-once Drive sink for v5-selfhost-pg-backup.sh.

Only a marker published by promote-full commits a blob. The parent must
check pg_dump's exit first. No list, move, cleanup or delete on legacy R2.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess as sp
import sys
import tempfile

ROOT = "gdrive:OpenClaude-Selfhost-Backups/v1"
GIB = 1 << 30
MAX_BYTES = 12 * GIB
BUDGET = 128 * GIB
STATE = Path(os.getenv("V5SB_DRIVE_STATE", "/var/lib/openclaude-v5-selfhost/drive-receipts"))
CONF = Path(os.getenv("V5SB_DRIVE_CONFIG", "/etc/openclaude/selfhost-drive/rclone.conf"))
RCLONE = ["rclone", "--config", str(CONF), "--retries", "1", "--low-level-retries", "3",
          "--timeout", "3m", "--contimeout", "20s", "--log-level", "ERROR"]
NAME = re.compile(r"full-[0-9]{8}T[0-9]{6}Z\.dump")
HEX = re.compile(r"[0-9a-f]{64}")


class Rejected(Exception):
    pass


def require(cond, reason):
    if not cond:
        raise Rejected(reason)


def private(path, directory=False):
    info = path.lstat()
    require(path.is_absolute() and info.st_uid == os.geteuid()
            and not (info.st_mode & 0o077)
            and (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)),
            "unsafe config or receipt permissions")


def capacity():
    about = json.loads(sp.check_output(RCLONE + ["about", "gdrive:", "--json"],
                                       timeout=90, stderr=sp.DEVNULL))
    free = about.get("free")
    require(type(free) is int and free >= 0, "unknown available space")
    size = sp.run(RCLONE + ["size", ROOT, "--json"], timeout=180,
                  stdout=sp.PIPE, stderr=sp.DEVNULL)
    # A new account may not yet have this directory.
    if size.returncode == 3:
        used = 0
    else:
        size.check_returncode()
        report = json.loads(size.stdout)
        used = report.get("bytes")
        require(type(used) is int and used >= 0 and not report.get("sizeless"),
                "unknown namespace usage")
    if free < MAX_BYTES + GIB or used + MAX_BYTES > BUDGET:
        print("drive: capacity guard; preserve existing generations", file=sys.stderr)
        sys.exit(3)


def stream(reader, writer=None):
    digest = hashlib.sha256()
    count = 0
    while data := reader.read(1 << 20):
        count += len(data)
        require(count <= MAX_BYTES, "encrypted object exceeds budget")
        digest.update(data)
        if writer is not None:
            writer.write(data)
    require(count > 0, "empty object")
    return count, digest.hexdigest()


def encrypt_command():
    recipient = os.getenv("V5SB_R2_GPG_RECIPIENT", "")
    require(re.fullmatch(r"[a-fA-F0-9]{40}", recipient), "missing full public fingerprint")
    home = os.getenv("V5SB_R2_GPG_HOME", "/etc/openclaude/backup-gpg")
    return ["gpg", "--no-options", "--homedir", home, "--batch", "--quiet", "--no-tty",
            "--trust-model", "always", "--compress-algo", "none", "--encrypt",
            "--recipient", recipient]


def stage(blob):
    # No plaintext tempfile. A short read, pipe close or process error can
    # leave a ciphertext orphan, never a marker or a modified old generation.
    with sp.Popen(encrypt_command(), stdout=sp.PIPE, stderr=sp.DEVNULL) as enc:
        with sp.Popen(RCLONE + ["rcat", blob, "--drive-chunk-size", "16M"],
                      stdin=sp.PIPE, stderr=sp.DEVNULL) as upload:
            size, digest = stream(enc.stdout, upload.stdin)
            upload.stdin.close()
            require(enc.wait() == 0 and upload.wait() == 0, "encryption or upload failed")
    return size, digest


def verify(blob, info):
    with sp.Popen(RCLONE + ["cat", blob], stdout=sp.PIPE, stderr=sp.DEVNULL) as proc:
        pair = stream(proc.stdout)
        require(proc.wait() == 0 and pair == (info["bytes"], info["sha256"]),
                "ciphertext read-back mismatch")


def save_once(path, raw):
    with tempfile.NamedTemporaryFile(dir=STATE, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
            os.link(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
    fd = os.open(STATE, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def run(op, name=None, pin=None):
    require(os.environ.get("V5SB_DB", "openclaude_v5_selfhost") == "openclaude_v5_selfhost",
            "selfhost only")
    private(CONF)
    if op == "precheck" and not name:
        encrypt_command()
        capacity()
        return
    require(name and NAME.fullmatch(name), "invalid dump name")
    STATE.mkdir(mode=0o700, exist_ok=True)
    private(STATE, True)
    pending = STATE / (name + ".pending")
    committed = STATE / (name + ".json")
    if op == "discard-stage":
        pending.unlink(missing_ok=True)
        return
    if op == "stage-full":
        require(not pending.exists() and not committed.exists(), "receipt exists")
        nonce = secrets.token_hex(16)
        blob = f"{ROOT}/{name}.{nonce}.gpg"
        size, digest = stage(blob)
        info = {"version": 1, "tier": "selfhost-full", "name": name, "nonce": nonce,
                "bytes": size, "sha256": digest}
        save_once(pending, json.dumps(info, sort_keys=True).encode())
        return
    require(op in ("promote-full", "verify-full"), "unsupported operation")
    src = pending if op == "promote-full" else committed
    private(src)
    raw = src.read_bytes()
    info = json.loads(raw)
    require(info["name"] == name and info["version"] == 1 and info["tier"] == "selfhost-full"
            and re.fullmatch("[a-f0-9]{32}", info["nonce"]) and HEX.fullmatch(info["sha256"])
            and type(info["bytes"]) is int and 0 < info["bytes"] <= MAX_BYTES, "bad receipt")
    fingerprint = hashlib.sha256(raw).hexdigest()
    if op == "verify-full":
        require(pin and HEX.fullmatch(pin) and secrets.compare_digest(pin, fingerprint),
                "receipt pin mismatch")
    base = f"{ROOT}/{name}.{info['nonce']}"
    verify(base + ".gpg", info)
    if op == "promote-full":
        require(not committed.exists(), "duplicate promotion")
        sp.run(RCLONE + ["rcat", base + ".json"], input=raw, check=True,
               timeout=120, stderr=sp.DEVNULL)
    marker = sp.check_output(RCLONE + ["cat", base + ".json", "--count", "4097"],
                             timeout=120, stderr=sp.DEVNULL)
    require(marker == raw, "remote commit marker mismatch")
    if op == "promote-full":
        save_once(committed, raw)
        pending.unlink()
    print(fingerprint)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        run(*sys.argv[1:])
    except Rejected as exc:
        print("drive:", exc, file=sys.stderr)
        sys.exit(1)
    except (OSError, KeyError, ValueError, TypeError, sp.SubprocessError) as exc:
        print("drive:", type(exc).__name__, file=sys.stderr)
        sys.exit(1)
