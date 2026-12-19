"""Personal full backups: immutable object names, no copy/rename or generation GC.

Invoked by v5-selfhost-pg-backup-r2.sh under the backup lock. Only the
parent can confirm pg_dump success. A blob alone is NEVER a recovery point.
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

HEX = re.compile("[0-9a-f]{64}")
NAME = re.compile(r"full-[0-9]{8}T[0-9]{6}Z\.dump")
TIER = "selfhost-full-r2/v1"
MAX_MARKER = 512
CONF = Path(os.getenv("V5SB_R2_RCLONE_CONF") or "/etc/openclaude/r2-rclone.conf")
STATE = Path(os.getenv("V5SB_R2_STATE") or "/var/lib/openclaude-v5-selfhost/pg-backup-r2.json")
PINS = STATE.parent / "r2-receipts"
RECIPIENT = os.environ.get("V5SB_R2_GPG_RECIPIENT", "").upper()
BUCKET = os.getenv("V5SB_R2_REMOTE") or "r2:ocv5-personal-backup"
PREFIX = os.getenv("V5SB_R2_PREFIX") or "pg"
ROOT = f"{BUCKET}/{PREFIX}/retained/v1"
RC = [os.getenv("V5SB_RCLONE") or "rclone", "--config", str(CONF)]


class Refused(Exception):
    pass


def require(cond, msg):
    if not cond:
        raise Refused(msg)


def private(path, directory=False):
    s = path.lstat()
    require(path.is_absolute() and s.st_uid == os.geteuid() and not s.st_mode & 0o077
            and (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode)),
            "unsafe config, receipt or output directory")


def publish(path, writer):
    """Never replace an earlier receipt or expose a partially verified download."""
    private(path.parent, True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            writer(f)
            f.flush()
            os.fsync(f.fileno())
            os.link(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def copy(reader, writer, limit, uploading=False):
    count = 0
    digest = hashlib.sha256()
    while data := reader.read(1 << 20):
        count += len(data)
        if count > limit:
            if uploading:
                print("r2: ABORT over cap; nothing committed", file=sys.stderr)
                sys.exit(3)
            raise Refused("oversize ciphertext")
        digest.update(data)
        if writer is not None:
            writer.write(data)
    require(count > 0, "empty ciphertext")
    return count, digest.hexdigest()


def blob(name, nonce):
    return f"{ROOT}/{name}.{nonce}.gpg"


def stage(name, limit):
    nonce = secrets.token_hex(16)
    cmd = [os.getenv("V5SB_GPG") or "gpg", "--no-options", "--homedir",
           os.getenv("V5SB_R2_GPG_HOME") or "/etc/openclaude/backup-gpg",
           "--batch", "--quiet", "--no-tty", "--trust-model", "always",
           "--compress-algo", "none", "--encrypt", "--recipient", RECIPIENT]
    put = RC + ["rcat", blob(name, nonce), "--s3-chunk-size", os.getenv("V5SB_R2_CHUNK") or "64M",
                "--max-transfer", f"{limit}B", "--cutoff-mode", "hard"]
    # Count before forwarding, not after. Stop both children on a short
    # write/limit; any leftover object is uncommitted and still counts as used.
    with sp.Popen(cmd, stdout=sp.PIPE, stderr=sp.DEVNULL) as enc:
        with sp.Popen(put, stdin=sp.PIPE, stdout=sp.DEVNULL, stderr=sp.DEVNULL) as putter:
            try:
                size, digest = copy(enc.stdout, putter.stdin, limit, uploading=True)
                putter.stdin.close()
                require(enc.wait() == 0 and putter.wait() == 0, "encryption or upload failed")
            finally:
                for child in (putter, enc):
                    if child.poll() is None:
                        child.kill()
    info = {"tier": TIER, "scope": hashlib.sha256(ROOT.encode()).hexdigest(),
            "recipient": RECIPIENT, "name": name, "nonce": nonce, "bytes": size, "sha256": digest}
    return json.dumps(info, sort_keys=True, separators=(",", ":")).encode()


def parse(raw, name):
    require(0 < len(raw) <= MAX_MARKER, "invalid marker size")
    info = json.loads(raw)
    require(info["tier"] == TIER and info["name"] == name and info["recipient"] == RECIPIENT
            and info["scope"] == hashlib.sha256(ROOT.encode()).hexdigest()
            and re.fullmatch("[0-9a-f]{32}", info["nonce"]) and HEX.fullmatch(info["sha256"])
            and type(info["bytes"]) is int and 0 < info["bytes"] < (1 << 63), "receipt mismatch")
    return info


def verify(info, out=None):
    obj = blob(info["name"], info["nonce"])
    with sp.Popen(RC + ["cat", obj], stdout=sp.PIPE, stderr=sp.DEVNULL) as reader:
        pair = copy(reader.stdout, out, info["bytes"])
        require(reader.wait() == 0 and pair == (info["bytes"], info["sha256"]),
                "ciphertext read-back mismatch")


def marker(name, pin):
    require(HEX.fullmatch(pin), "invalid receipt pin")
    return f"{ROOT}/{name}.{pin}.json"


def read_marker(name, pin):
    raw = sp.check_output(RC + ["cat", marker(name, pin), "--count", str(MAX_MARKER + 1)],
                          timeout=120, stderr=sp.DEVNULL)
    require(secrets.compare_digest(hashlib.sha256(raw).hexdigest(), pin), "remote marker mismatch")
    return raw


def run(op, name=None, *args):
    require((os.getenv("V5SB_DB") or "openclaude_v5_selfhost") == "openclaude_v5_selfhost",
            "personal only")
    require(re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*:[a-z0-9][a-z0-9.-]*", BUCKET)
            and re.fullmatch(r"[a-z0-9][a-z0-9._-]*", PREFIX)
            and re.fullmatch("[0-9A-F]{40}", RECIPIENT), "invalid destination or recipient")
    private(CONF)
    require(not BUCKET.endswith(":ocv5-commercial-backup"), "commercial destination refused")
    if op == "precheck":
        require(name is None, "unexpected argument")
        return
    require(name and NAME.fullmatch(name), "invalid dump name")
    if op in ("verify-full", "fetch-full"):
        # Independent of the source state directory. The operator supplies
        # the trusted pin (NEVER one learned by listing the untrusted bucket).
        require(len(args) == (2 if op == "fetch-full" else 1), "expected pin and optional output")
        pin = args[0]
        info = parse(read_marker(name, pin), name)
        if op == "fetch-full":
            publish(Path(args[1]), lambda f: verify(info, f))
        else:
            verify(info)
        print(pin)
        return
    PINS.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    PINS.mkdir(mode=0o700, exist_ok=True)
    private(PINS, True)
    pending = PINS / (name + ".pending")
    receipt = PINS / (name + ".json")
    if op == "discard-stage":
        pending.unlink(missing_ok=True)
        return
    require(not receipt.exists(), "already committed")
    if op == "stage-full":
        limit, reserve = map(int, args)
        require(not pending.exists() and 0 < limit < (1 << 63) and reserve == MAX_MARKER,
                "invalid capacity or duplicate stage")
        raw = stage(name, limit)
        parse(raw, name)
        publish(pending, lambda f: f.write(raw))
        return
    require(op == "promote-full" and len(args) == 1, "unsupported operation")
    private(pending)
    raw = pending.read_bytes()
    info = parse(raw, name)
    require(int(args[0]) >= len(raw), "insufficient marker space")
    pin = hashlib.sha256(raw).hexdigest()
    verify(info)
    sp.run(RC + ["rcat", marker(name, pin)], input=raw, check=True, timeout=120,
           stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    require(read_marker(name, pin) == raw, "marker read-back mismatch")
    publish(receipt, lambda f: f.write(raw))
    pending.unlink()
    print(pin, info["bytes"])


if __name__ == "__main__":
    os.umask(0o077)
    try:
        run(*sys.argv[1:])
    except Refused as exc:
        print("r2:", exc, file=sys.stderr)
        sys.exit(1)
    except (OSError, KeyError, ValueError, TypeError, sp.SubprocessError) as exc:
        print("r2:", type(exc).__name__, file=sys.stderr)
        sys.exit(1)
