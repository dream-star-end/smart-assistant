"""Publish the sealed live skill manuals on the shared read-only platform mount.

The deployment lock, strong release digest check and durable commit belong to
the caller. No code or validator from the release being published is executed.
The mutable pointer is the sole publication point: open readers keep their
immutable directories, including across rollback.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

SKILLS = Path("packages/commercial/agent-sandbox/ccb-baseline/skills")
GUARD = Path(__file__).resolve().parents[1] / "v5-baseline-security.sh"


def require(ok, reason):
    if not ok:
        raise ValueError("skill manuals: " + reason)


def trusted(path, directory, mode=None):
    st = path.lstat()
    require(st.st_uid == os.geteuid() and not st.st_mode & 0o022, "untrusted owner or permissions")
    if directory:
        require(stat.S_ISDIR(st.st_mode), "expected real directory")
    else:
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, "expected regular unlinked file")
    if mode is not None:
        require(stat.S_IMODE(st.st_mode) == mode, "modified snapshot permissions")
    return st


def check_live(release, live, commit):
    require(live.resolve(strict=True) == release, "not the serving release")
    marker = release / ".complete"
    require(trusted(marker, False).st_size <= 65536, "oversized release marker")
    meta = json.loads(marker.read_bytes())
    require(re.fullmatch("[0-9a-f]{40}", commit) and meta["sourceCommit"] == commit
            and meta["schemaVersion"] == 2 and re.fullmatch("[0-9a-f]{64}", meta["artifactSha256"]),
            "release identity mismatch")


def snapshot(root, *, sealed=False, staging=None):
    """Digest names, entry types and contents; copy verified bytes, not links or metadata."""
    trusted(root, True, 0o555 if sealed else None)
    digest = hashlib.sha256()
    total = 0
    entries = []
    for path in root.rglob("*"):
        if sealed and path == root / ".complete":
            continue
        require(len(entries) < 4096, "too many entries")
        entries.append(path)
    for path in sorted(entries):
        rel = path.relative_to(root)
        require(not path.name.startswith("."), "unexpected hidden entry")
        is_dir = stat.S_ISDIR(path.lstat().st_mode)
        mode = 0o555 if is_dir else 0o444
        st = trusted(path, is_dir, mode if sealed else None)
        digest.update((b"D" if is_dir else b"F") + rel.as_posix().encode() + b"\0")
        if is_dir:
            if staging:
                (staging / rel).mkdir()
            continue
        total += st.st_size
        require(st.st_size <= 8 * 1024**2 and total <= 32 * 1024**2, "size limit exceeded")
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as f:
            data = f.read(st.st_size + 1)
        require(len(data) == st.st_size, "file changed during read")
        if rel.name == "SKILL.md":
            require(data.decode("utf-8").strip(), "empty skill manual")
        digest.update(hashlib.sha256(data).digest())
        if staging:
            (staging / rel).write_bytes(data)
    require(total > 0, "empty baseline")
    return digest.hexdigest()


def publish(release, platform, live, commit, rollback=False):
    for parent in (release, platform):
        require(parent.resolve(strict=True) == parent, "non-canonical root")
        trusted(parent, True)
    check_live(release, live, commit)
    base = platform / "skill-manuals"
    base.mkdir(mode=0o755, exist_ok=True)
    trusted(base, True)
    base.chmod(0o755)
    current = base / "current"
    require(current.is_symlink() or not current.exists(), "invalid current pointer")
    source = release / SKILLS
    try:
        path = release
        for component in SKILLS.parts:
            path = path / component
            trusted(path, True)
        # Apply the same allowlist as the baseline mount. The predecessor
        # exception is available only on a verified official rollback.
        command = "check-structure-release" + ("-legacy-cursor" if rollback else "")
        subprocess.run(["bash", str(GUARD), command, str(release)], check=True,
                       stdout=subprocess.DEVNULL, timeout=15)
        rev = snapshot(source)
        dest = base / rev
        require(not dest.is_symlink(), "linked revision")
        if not dest.exists():
            with tempfile.TemporaryDirectory(dir=base, prefix=".prepare-") as tmp:
                stage = Path(tmp)
                require(snapshot(source, staging=stage) == rev, "source changed")
                (stage / ".complete").write_text(rev + "\n", encoding="ascii")
                for f in stage.rglob("*"):
                    f.chmod(0o555 if f.is_dir() else 0o444)
                stage.chmod(0o555)
                require(snapshot(stage, sealed=True) == rev, "incomplete copy")
                stage.rename(dest)
        require(snapshot(dest, sealed=True) == rev, "altered snapshot")
        marker = dest / ".complete"
        require(trusted(marker, False, 0o444).st_size == 65
                and marker.read_bytes() == (rev + "\n").encode(), "invalid snapshot marker")
        with tempfile.TemporaryDirectory(dir=base, prefix=".switch-") as tmp:
            link = Path(tmp) / "current"
            link.symlink_to(rev)
            check_live(release, live, commit)
            os.replace(link, current)
        return rev
    except Exception:
        # Do not keep advertising a *newer* release after a rollback to an
        # incompatible predecessor. An ordinary forward failure keeps last good.
        if rollback:
            check_live(release, live, commit)
            current.unlink(missing_ok=True)
        raise


if __name__ == "__main__":
    rel, platform_root, live_link, sha, rollback_flag = sys.argv[1:]
    require(rollback_flag in ("0", "1"), "unknown operation")
    print("skill-manuals:", publish(Path(rel), Path(platform_root), Path(live_link),
                                   sha, rollback_flag == "1"))
