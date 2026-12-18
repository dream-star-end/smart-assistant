#!/usr/bin/env python3
"""Install a signed, inert recovery runtime without apt, Docker mutation, or a system Postgres."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys
import tempfile
import time

from kit import add, build, members, verify_kit
from proofs import pin, signed
from restore_lab import ENV, FLOOR, sandbox
from snapshot import Refused, canonical, check, digest, private_dir, read_metadata
from target_profile import profile

DOMAIN = "oc-v5-bootstrap/v1"


def safe_root(root):
    private_dir(root)
    check(re.fullmatch(r"/[a-zA-Z0-9_./-]+", str(root)), "unsafe tool path")
    for path in (root, *root.parents):
        st = path.stat()
        check(st.st_uid == 0 and (not st.st_mode & 0o022 or st.st_mode & 0o1000),
              "unsafe tool ancestor")


def preflight(args, expires):
    root = args.root
    safe_root(root)
    for path in [args.publisher, args.authority, args.kit]:
        check(not path.resolve().is_relative_to(root) and not root.is_relative_to(path.resolve()),
              "mixed installation roots")
    doc = verify_kit(args.kit, args.publisher, args.sha256)
    check(type(expires) is int and time.time() < expires <= int(time.time()) + 86400,
          "expired or overlong bootstrap")
    check(pin(args.authority) != pin(args.publisher), "independent keys required")
    facts = profile(root)
    check((facts["arch"], facts["os"], facts["osVersion"]) == ("x86_64", "ubuntu", "24.04"),
          "unsupported host")
    check(all(os.access(p, os.X_OK) for p in ["/usr/bin/bwrap", "/usr/bin/python3",
                                             "/usr/bin/openssl"]), "missing OS prerequisites")
    if args.mode == "standby":
        check(not facts["conflicts"] and facts["target"] != args.source, "occupied target")
    check(re.fullmatch("[a-f0-9]{64}", args.source) and args.source != "0"*64, "invalid source")
    size = doc["payload"]
    installed = (root / "installed").is_dir()
    check(facts["freeBytes"] >= FLOOR + (1 << 30) + (0 if installed else size["bytes"])
          and facts["freeInodes"] >= 32768 + (0 if installed else size["files"]), "capacity")
    return {"domain": DOMAIN, "kitSha256": args.sha256, "release": doc["release"],
            "publisher": pin(args.publisher), "authority": pin(args.authority),
            "root": str(root), "device": root.stat().st_dev, "inode": root.stat().st_ino,
            "target": facts["target"], "source": args.source, "mode": args.mode, "expires": expires}


def probe(root, runtime, index_hash):
    with tempfile.TemporaryDirectory(dir=root, prefix=".probe-") as tmp:
        work = Path(tmp)
        objects = runtime / "web"
        cmd = sandbox(work, objects, runtime)
        cmd[-4:-4] = ["--ro-bind", str(objects), "/web", "--ro-bind",
                      str(runtime / "agent/boot_probe.py"), "/probe.py"]
        cmd[-1] = "/probe.py"
        result = sp.check_output(cmd, cwd="/", env=ENV, timeout=180, stderr=sp.DEVNULL,
                                 stdin=sp.DEVNULL)
        check(json.loads(result) == {"network": "loopback-only", "pg16Restart": True,
                                     "indexSha256": index_hash}, "boot proof mismatch")
    # Also verify both executable paths used outside the isolated restore.
    for name, expected in (("usr/bin/rsync", b"rsync "), ("usr/lib/postgresql/16/bin/pg_restore",
                                                         b"pg_restore (PostgreSQL) 16.")):
        output = sp.check_output([runtime / name, "--version"], env=tool_env(runtime),
                                 stdin=sp.DEVNULL, timeout=10, stderr=sp.DEVNULL)
        check(output.startswith(expected), "unsupported recovery tool")


def tool_env(runtime):
    return {**ENV, "LD_LIBRARY_PATH": str(runtime / "deps")}


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def installed(root, publisher, authority, sha, mode, source, release):
    safe_root(root)
    base = root / "installed"
    private_dir(base)
    check({p.name for p in root.iterdir()} == {"installed"} and
          {p.name for p in base.iterdir()} == {"runtime", "approval", "signature", "receipt"},
          "unexpected installation state")
    raw = read_metadata(base / "approval")
    signed(raw, read_metadata(base / "signature"), authority, pin(authority))
    request = json.loads(raw)
    check(request["domain"] == DOMAIN and request["publisher"] == pin(publisher)
          and request["authority"] == pin(authority) and request["authority"] != request["publisher"]
          and request["target"] == profile(root)["target"] and request["source"] == source
          and request["mode"] == mode and request["kitSha256"] == sha
          and request["release"] == release and request["root"] == str(root)
          and request["device"] == root.stat().st_dev and request["inode"] == root.stat().st_ino,
          "installation scope drift")
    doc = verify_kit(base / "runtime", publisher, sha, True)
    check(doc["release"] == release, "release drift")
    receipt = {"domain": DOMAIN, "approval": digest(raw), "kitSha256": sha,
               "release": release, "webBuild": doc["payload"]["webBuild"],
               "phase": "isolated-boot-verified", "canCutover": False}
    check(read_metadata(base / "receipt") == canonical(receipt), "installation receipt drift")
    return receipt


def install(args, fd):
    raw = read_metadata(args.request)
    signed(raw, read_metadata(args.signature), args.authority, pin(args.authority))
    expires = json.loads(raw)["expires"]
    approval = preflight(args, expires)
    check(canonical(approval) + b"\n" == raw, "bootstrap scope drift")
    root = args.root
    if not any(root.iterdir()):
        tmp = root / ".installing"
        tmp.mkdir(mode=0o700)
        runtime = tmp / "runtime"
        runtime.mkdir(mode=0o700)
        for key, src in members(args.kit / "payload"):
            add(src, runtime / "payload", key)
        for name in ("manifest", "signature"):
            add(args.kit / name, runtime, name)
        add(args.request, tmp, "approval")
        add(args.signature, tmp, "signature")
        doc = verify_kit(runtime, args.publisher, args.sha256, True)
        probe(root, runtime / "payload", doc["payload"]["indexSha256"])
        check(approval == preflight(args, expires) and read_metadata(tmp / "approval") == raw,
              "changed while preparing")
        signed(raw, read_metadata(tmp / "signature"), args.authority, approval["authority"])
        receipt = {"domain": DOMAIN, "approval": digest(raw), "kitSha256": args.sha256,
                   "release": doc["release"], "webBuild": doc["payload"]["webBuild"],
                   "phase": "isolated-boot-verified", "canCutover": False}
        with (tmp / "receipt").open("xb") as f:
            f.write(canonical(receipt))
            f.flush()
            os.fsync(f.fileno())
        for parent, _, _ in os.walk(tmp, topdown=False):
            sync_dir(parent)
        check({p.name for p in root.iterdir()} == {".installing"}, "foreign standby files")
        tmp.rename(root / "installed")
        os.fsync(fd)
    result = installed(root, args.publisher, args.authority, args.sha256, args.mode,
                       args.source, approval["release"])
    check(result["approval"] == digest(raw), "other installation")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="verb", required=True)
    factory = subs.add_parser("build")
    for k in ("output", "web", "key"):
        factory.add_argument("--" + k, type=Path, required=True)
    factory.add_argument("--release", required=True)
    for verb in ("propose", "install"):
        sub = subs.add_parser(verb)
        for k in ("root", "kit", "publisher", "authority"):
            sub.add_argument("--" + k, required=True, type=Path)
        sub.add_argument("--mode", choices=("rehearsal", "standby"), required=True)
        sub.add_argument("--sha256", required=True)
        sub.add_argument("--source", required=True)
        if verb == "propose":
            sub.add_argument("--expires", type=int, required=True)
        else:
            for k in ("request", "signature"):
                sub.add_argument("--" + k, required=True, type=Path)
    args = parser.parse_args()
    if args.verb == "build":
        return build(args.output, args.web, args.key, args.release)
    check(os.geteuid() == 0, "trusted administration context required")
    safe_root(args.root)
    fd = os.open(args.root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.verb == "propose":
            check(not any(args.root.iterdir()), "occupied directory")
            return preflight(args, args.expires)
        return install(args, fd)
    finally:
        os.close(fd)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(canonical(main()).decode())
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError,
            sp.SubprocessError) as exc:
        reason = str(exc) if isinstance(exc, Refused) else type(exc).__name__
        print(json.dumps({"canCutover": False, "rejected": reason}))
        sys.exit(1)
