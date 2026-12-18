"""Publish only the committed selfhost coding-suite to the read-only platform mount.

Called under the deployment lock, after commit (including rollback). The platform
directory is already shared read-only with old containers. Never rewrite a
version: tools may be executing there after current moves.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

SKILL = Path("packages/commercial/agent-sandbox/ccb-baseline/skills/coding-suite")
REQUIRED = ("SKILL.md", "references/app-development.md", "scripts/appkit/__main__.py",
            "scripts/appkit/device_pool/__main__.py")


def require(condition):
    if not condition:
        raise ValueError("unexpected AppKit release layout")


def digest(root):
    require(root.is_dir() and not root.is_symlink())
    result = hashlib.sha256()
    for f in sorted(root.rglob("*")):
        require(not f.is_symlink())
        if f.is_dir():
            continue
        require(f.is_file() and f.stat().st_size <= 8 * 1024 * 1024)
        result.update(f.relative_to(root).as_posix().encode() + b"\0")
        result.update(hashlib.sha256(f.read_bytes()).digest())
    require(all((root / name).is_file() for name in REQUIRED))
    return result.hexdigest()


def publish(release, platform, live):
    release = release.resolve(strict=True)
    require(live.resolve(strict=True) == release)
    require(platform.is_dir() and not platform.is_symlink())
    require(re.fullmatch("[a-f0-9]{40}", json.loads((release / ".complete").read_text())["sourceCommit"]))
    base = platform / "appkit-skills"
    require(not base.is_symlink())
    base.mkdir(mode=0o755, exist_ok=True)
    require(base.stat().st_uid == os.geteuid() and not base.stat().st_mode & 0o022)
    base.chmod(0o755)
    current = base / "current"
    require(current.is_symlink() or not current.exists())
    src = release / SKILL
    require(src.resolve() == src)
    # A pre-AppKit rollback must not keep advertising a newer tool.
    if not (src / "scripts/appkit").exists():
        current.unlink(missing_ok=True)
        return "baseline"
    rev = digest(src)
    dest = base / rev
    require(not dest.is_symlink())
    if not dest.exists():
        staging = Path(tempfile.mkdtemp(dir=base, prefix=".prepare-"))
        try:
            candidate = staging / "coding-suite"
            shutil.copytree(src, candidate, symlinks=True)
            require(digest(candidate) == rev)
            for f in candidate.rglob("*"):
                f.chmod(0o755 if f.is_dir() else 0o444)
            candidate.chmod(0o755)
            staging.chmod(0o755)
            staging.rename(dest)
        finally:
            if staging.exists():
                shutil.rmtree(staging)
    require(digest(dest / "coding-suite") == rev)
    with tempfile.TemporaryDirectory(dir=base, prefix=".link-") as tmp:
        pointer = Path(tmp) / "next"
        pointer.symlink_to(rev)
        require(live.resolve(strict=True) == release)
        os.replace(pointer, current)
    return rev


if __name__ == "__main__":
    print("appkit-skills:", publish(*(Path(x) for x in sys.argv[1:])))
