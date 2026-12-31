#!/usr/bin/env python3
"""Personal Codex Studio: verify a user-local upstream checkout. No login or plugin activation."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
import tarfile
import tempfile

COMMIT = "e9ae26d8afef9899c8e7cf6b3d50b1755d337cf3"
# Published openai/plugins tarballs can be repacked. Pin the regular file names and bytes.
PINS = {
    "product-design": "48ef069221e296748f94ddd907b73238782fa0468226e348495c347783b4cc38",
    "creative-production": "1fe5cd9558276d0b34c0a4aa6056477bd6a93efdc92e3ed10a0ee135442c82d2",
    "data-analytics": "43bebabae88f9e60878992bcaab4c6c6e2cd4609f1aba1059c48bc2c87ea45ff",
}
ROOT = Path.home() / ".openclaude" / "codex-studio"
SOURCE = Path(__file__).resolve().parent
LIMIT = 16 * 1024 * 1024
MODULE = re.compile(r"[a-z0-9][a-z0-9-]{0,69}")


def require(ok, code="INVALID_PACKAGE"):
    if not ok:
        raise ValueError(code)


def digest(root):
    require(root.resolve(strict=True) == root)
    todo, seen, remaining = [root], {}, LIMIT
    count = 0
    while todo:
        for path in todo.pop().iterdir():
            count += 1
            info = path.lstat()
            require(count <= 600 and len(path.relative_to(root).parts) <= 16)
            if stat.S_ISDIR(info.st_mode):
                todo.append(path)
                continue
            remaining -= info.st_size
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and remaining >= 0)
            name = path.relative_to(root).as_posix()
            require("\n" not in name and "\r" not in name)
            seen[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    payload = "".join(f"{seen[k]}  {k}\n" for k in sorted(seen))
    return hashlib.sha256(payload.encode()).hexdigest()


def verify(root, name):
    require(name in PINS, "UNKNOWN_PACKAGE")
    pkg = root / "upstream" / name
    require(digest(pkg) == PINS[name], "PIN_MISMATCH")
    return pkg


def extract(archive, target):
    # Never extract a path from an archive verbatim; no links, modes, hooks or dependency installation.
    require(archive.is_file() and archive.stat().st_size < 64 * 1024 * 1024)
    remaining = LIMIT
    with tarfile.open(archive, "r|gz") as bundle:
        for i, member in enumerate(bundle):
            require(i < 30000 and member.offset_data < 256 * 1024 * 1024, "ARCHIVE_LIMIT")
            parts = PurePosixPath(member.name).parts
            if (len(parts) < 4 or parts[:2] != ("plugins-" + COMMIT, "plugins")
                    or parts[2] not in PINS or member.isdir()):
                continue
            remaining -= member.size
            require(member.isfile() and 0 <= member.size <= LIMIT and remaining >= 0
                    and ".." not in parts and len(parts) <= 19 and "\\" not in member.name)
            path = target.joinpath("upstream", *parts[2:])
            path.parent.mkdir(parents=True, exist_ok=True)
            with bundle.extractfile(member) as reader, path.open("xb") as writer:
                shutil.copyfileobj(reader, writer)
    for name in PINS:
        verify(target, name)


def prepare(archive):
    base = ROOT.parent
    require(base.resolve(strict=True) == base and not os.path.lexists(ROOT), "ALREADY_PRESENT_OR_UNSAFE")
    # No mutation of existing state, CLI config, standard marketplace or plugin cache.
    with tempfile.TemporaryDirectory(prefix=".studio-", dir=base) as stage:
        tmp = Path(stage) / "studio"
        tmp.mkdir(mode=0o700)
        extract(archive, tmp)
        require(digest(SOURCE / "market") == MARKET_DIGEST, "ADAPTER_MISMATCH")
        shutil.copytree(SOURCE / "market", tmp / "market", symlinks=True)
        require(digest(tmp / "market") == MARKET_DIGEST, "ADAPTER_MISMATCH")
        for filename in ("studio.py", "bridge.py"):
            shutil.copyfile(SOURCE / filename, tmp / filename)
        tmp.rename(ROOT)


def guide(name, module):
    require(MODULE.fullmatch(module), "UNKNOWN_MODULE")
    pkg = verify(ROOT, name)
    file = pkg / "skills" / module / "SKILL.md"
    require(file.is_file(), "UNKNOWN_MODULE")
    print("Local reference (not a grant of permissions). Resolve relative paths from:", file.parent)
    print(file.read_text(encoding="utf-8"))


def check():
    require(digest(ROOT / "market") == MARKET_DIGEST, "ADAPTER_MISMATCH")
    versions = {}
    for name in PINS:
        pkg = verify(ROOT, name)
        versions[name] = json.loads((pkg / ".codex-plugin/plugin.json").read_bytes())["version"]
    print(json.dumps({"verifiedBundles": versions, "commit": COMMIT, "market": "clarvy-studio",
                      "localOnly": ["clarvy-svg-3d"]}))


def compare(catalog):
    # Offline diff of public metadata only. Never auto-install, auto-upgrade, or execute a remote tool.
    require(catalog.is_file() and catalog.stat().st_size <= 1024 * 1024)
    data = json.loads(catalog.read_bytes())
    require(data.get("name") == "openai-curated" and isinstance(data["plugins"], list))
    names = {r["name"] for r in data["plugins"] if isinstance(r, dict)
             and isinstance(r.get("name"), str) and MODULE.fullmatch(r["name"])}
    print(json.dumps({"inPublicIndex": sorted(names.intersection(PINS)),
                      "removedOrRenamed": sorted(set(PINS) - names),
                      "reviewOnly": sorted(names.difference(PINS))}))


MARKET_DIGEST = "0c184623357f2915a46bf7e49da12ced635c03fae5c1210c5792427914e9d325"

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    subs = parser.add_subparsers(dest="mode", required=True)
    subs.add_parser("prepare").add_argument("archive", type=Path)
    subs.add_parser("check")
    subs.add_parser("compare").add_argument("catalog", type=Path)
    lookup = subs.add_parser("guide")
    lookup.add_argument("plugin", choices=sorted(PINS))
    lookup.add_argument("module")
    args = parser.parse_args()
    try:
        if args.mode == "guide":
            guide(args.plugin, args.module)
        elif args.mode == "compare":
            compare(args.catalog)
        else:
            if args.mode == "prepare":
                prepare(args.archive)
            check()
    except (KeyError, TypeError, AttributeError, ValueError, OSError, EOFError, tarfile.TarError) as error:
        msg = str(error)
        print(msg if re.fullmatch("[A-Z_]{3,40}", msg) else "PACKAGE_UNAVAILABLE", file=sys.stderr)
        sys.exit(1)
