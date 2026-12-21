"""Supplement entire missing Web scopes in a private selfhost worktree only."""
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

LIVE = Path("/opt/openclaude/openclaude-v5-selfhost-live")
RELEASES = Path("/opt/openclaude/openclaude-v5-selfhost-releases")
WEB = "packages/web-react"
SCOPED = re.compile(r"(@[\w-][\w.-]*)/[\w-][\w.-]*")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def missing(root, packages):
    web = packages.get(WEB, {})
    groups = set()
    for name in set(web.get("dependencies", {})) | set(web.get("devDependencies", {})):
        match = SCOPED.fullmatch(name)
        if not match or match[1] == "@openclaude":
            continue
        base = f"{WEB}/node_modules" if f"{WEB}/node_modules/{name}" in packages else "node_modules"
        key = f"{base}/{name}"
        dep = packages.get(key, {})
        if not dep or dep.get("optional") or dep.get("link"):
            continue
        path = root / base
        require(path.resolve() == path, f"shared parent: {base}")
        if (root / key / "package.json").is_file():
            continue
        group = f"{base}/{match[1]}"
        require(not os.path.lexists(root / group), f"partial or linked scope: {group}")
        groups.add(group)
    return sorted(groups)


def supplement(root, live=LIVE, releases=RELEASES, cache_hook=None):
    root = root.resolve(strict=True)
    lock = root / "package-lock.json"
    require((root / ".git").is_file() and not lock.is_symlink(), "expected a private worktree")
    raw = lock.read_bytes()
    packages = json.loads(raw)["packages"]
    groups = missing(root, packages)
    if not groups:
        return
    source = live.resolve(strict=True)
    require(source.parent == releases and source.name.startswith("rel-")
            and ".poisoned" not in source.name and not (source / ".poisoned").exists()
            and not Path(str(source) + ".poisoned").exists(), "untrusted release")
    marker = source / ".complete"
    require(marker.is_file() and not marker.is_symlink(), "missing release marker")
    seal = json.loads(marker.read_bytes())
    require(seal["schemaVersion"] == 2 and re.fullmatch(r"[0-9a-f]{64}", seal["artifactSha256"])
            and re.fullmatch(r"[0-9a-f]{40}", seal["sourceCommit"])
            and source.name.startswith("rel-" + seal["sourceCommit"][:9] + "-")
            and not (source / lock.name).is_symlink() and (source / lock.name).read_bytes() == raw,
            "no sealed release with matching lock")
    # Stage private copies, not symlinks or hard links. Validate *all* selected
    # packages, including nested dependents, before publishing either level.
    def reject_error(error):
        raise error

    with tempfile.TemporaryDirectory(prefix=".web-scope-", dir=root / "node_modules") as tmp:
        for idx, group in enumerate(groups):
            src, staged = source / group, Path(tmp) / str(idx)
            require(src.resolve(strict=True) == src, f"linked source: {group}")
            shutil.copytree(src, staged, symlinks=True)
            for folder, dirs, files in os.walk(staged, onerror=reject_error):
                for name in dirs + files:
                    require(not (Path(folder) / name).is_symlink(), f"link in {group}")
            for name in staged.iterdir():
                require(f"{group}/{name.name}" in packages, f"unexpected package: {name.name}")
            for key, dep in packages.items():
                if not key.startswith(group + "/") or dep.get("optional"):
                    continue
                rel = key[len(group) + 1:]
                require(all(re.fullmatch(r"@?[\w-][\w.-]*", s) for s in rel.split("/")),
                        "invalid dependency path")
                meta = json.loads((staged / rel / "package.json").read_bytes())
                require(not dep.get("link") and meta["version"] == dep["version"]
                        and meta["name"] == key.split("node_modules/")[-1], f"invalid package: {key}")
        if cache_hook is not None and cache_hook(root, raw, groups, tmp):
            return
        for idx, group in enumerate(groups):
            dest = root / group
            require(dest.parent.resolve() == dest.parent and not os.path.lexists(dest), "unsafe destination")
            dest.parent.mkdir(exist_ok=True)
            os.rename(Path(tmp) / str(idx), dest)
            print(f"  · restored private Web scope: {group}")


if __name__ == "__main__":
    try:
        tree = Path(sys.argv[1]).resolve(strict=True)
        modules = tree / "node_modules"
        require(modules.resolve(strict=True) == modules, "shared node_modules")
        fd = os.open(modules, os.O_DIRECTORY | os.O_NOFOLLOW)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from v5_web_scopes_cache import try_share
        supplement(tree, cache_hook=try_share)
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, AttributeError) as exc:
        sys.exit(f"  ✗ worktree Web: {exc}")
