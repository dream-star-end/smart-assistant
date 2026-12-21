"""Supplement entire missing Web scopes in a private selfhost worktree only."""
from contextlib import ExitStack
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


# This Web-only island has a flat lock closure. Keep the donor @types scope
# (including React peers) intact; never merge packages into a linked scope.
WEB_ROOTS = {'@jitl/quickjs-singlefile-browser-release-sync', 'quickjs-emscripten-core',
             'three', '@types/three'}
WEB_LOCAL = WEB_ROOTS | {'@jitl/quickjs-ffi-types', '@types/stats.js', '@types/webxr',
                         '@dimforge/rapier3d-compat', '@tweenjs/tween.js', 'fflate', 'meshoptimizer'}
LOCAL_GROUPS = {name.split('/')[0] for name in WEB_LOCAL}


def local_plan(root, packages, raw, store):
    web = packages.get(WEB, {})
    direct = set(web.get('dependencies', {})) | set(web.get('devDependencies', {}))
    if not WEB_ROOTS <= direct:
        return set(), False
    dst = root/WEB/'node_modules'
    require(dst.resolve() == dst, 'shared Web parent')
    existing = any(os.path.lexists(dst/group) for group in LOCAL_GROUPS)
    if not existing and all((root/'node_modules'/name/'package.json').is_file() for name in WEB_LOCAL):
        return set(), False
    # Only the known, hoisted layout is safe to relocate. Never interpret
    # arbitrary names from a manifest as copy destinations.
    seen = set()
    stack = list(WEB_ROOTS)
    while stack:
        name = stack.pop()
        if name in seen:
            continue
        require(name in WEB_LOCAL, 'unknown Web dependency')
        seen.add(name)
        key = 'node_modules/' + name
        dep = packages.get(key, {})
        require(dep.get('version') and not dep.get('link') and not dep.get('optional')
                and not dep.get('peerDependencies') and not dep.get('optionalDependencies')
                and WEB+'/'+key not in packages
                and not any(k.startswith(key+'/node_modules/') for k in packages),
                f'unexpected Web dependency layout: {name}')
        stack.extend(dep.get('dependencies', {}))
    require(seen == WEB_LOCAL, 'incomplete Web dependency closure')
    if existing:
        if store and any((dst/g).is_symlink() for g in LOCAL_GROUPS):
            dst = store.flat_existing(dst, raw, sorted(LOCAL_GROUPS))
        validate_local(dst, packages)
    return WEB_ROOTS, not existing


def validate_local(base, packages):
    # Repeated --heal may observe a complete private island, never a partial
    # one. Reject foreign scope members, shadow packages and linked parents.
    for group in LOCAL_GROUPS:
        p = base/group
        require(p.resolve() == p and p.is_dir(), f'partial or linked Web group: {group}')
        if group.startswith('@'):
            expected = {n.split('/')[1] for n in WEB_LOCAL if n.startswith(group+'/')}
            require({q.name for q in p.iterdir()} == expected, f'foreign Web scope: {group}')
    for name in WEB_LOCAL:
        p = base/name
        require(p.resolve() == p and p.is_dir(), f'invalid Web package: {name}')
        for folder, dirs, files in os.walk(p, onerror=reject_error):
            require('node_modules' not in dirs and
                    not any((Path(folder)/f).is_symlink() for f in dirs+files),
                    f'linked or nested Web package: {name}')
        meta = json.loads((p/'package.json').read_bytes())
        dep = packages['node_modules/'+name]
        require(meta.get('name') == name and meta.get('version') == dep['version']
                and meta.get('dependencies', {}) == dep.get('dependencies', {})
                and not meta.get('optionalDependencies') and not meta.get('peerDependencies')
                and not meta.get('bundleDependencies') and not meta.get('bundledDependencies'),
                f'invalid Web package: {name}')


def reject_error(error):
    raise error


def missing(root, packages, provided=()):
    web = packages.get(WEB, {})
    groups = set()
    for name in set(web.get("dependencies", {})) | set(web.get("devDependencies", {})):
        match = SCOPED.fullmatch(name)
        if not match or name in provided or match[1] == "@openclaude":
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


def supplement(root, live=LIVE, releases=RELEASES, cache_hook=None, store=None):
    root = root.resolve(strict=True)
    lock = root / "package-lock.json"
    require((root / ".git").is_file() and not (root / ".git").is_symlink()
            and not lock.is_symlink() and root != Path('/opt/openclaude/openclaude-v5-selfhost')
            and RELEASES not in root.parents, "expected a private worktree")
    raw = lock.read_bytes()
    packages = json.loads(raw)["packages"]
    require((root/'node_modules').resolve(strict=True) == root/'node_modules',
            'shared node_modules')
    provided, install_local = local_plan(root, packages, raw, store)
    groups = missing(root, packages, provided)
    if not groups and not install_local:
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
        items = []
        shared = None
        if install_local:
            island = Path(tmp)/'web'
            for name in sorted(WEB_LOCAL):
                src = source/'node_modules'/name
                require(src.resolve(strict=True) == src, f'linked source: {name}')
                shutil.copytree(src, island/name, symlinks=True)
            validate_local(island, packages)
            if store:
                shared = store.flat_publish(island, raw, sorted(LOCAL_GROUPS))
            items = [(island/g, root/WEB/'node_modules'/g) for g in sorted(LOCAL_GROUPS)]

        # All manifests, sources and destinations must pass before the first
        # move. Preserve the two original OpenUI groups and their cache hook.
        original = [(Path(tmp)/str(i), root/g) for i, g in enumerate(groups)]
        for _, dest in items+original:
            require(dest.parent.resolve() == dest.parent and not os.path.lexists(dest),
                    'unsafe destination')
        with ExitStack() as stack:
            # Destination parents may be swapped after inspection. Pin each
            # component without following links, including the Web subpath.
            parents = {}
            for _, dest in items+original:
                if dest.parent not in parents:
                    fd = None
                    for part in (root, *dest.parent.relative_to(root).parts):
                        if part == 'node_modules':
                            try:
                                os.mkdir(part, dir_fd=fd)
                            except FileExistsError:
                                pass
                        fd = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                        stack.callback(os.close, fd)
                    parents[dest.parent] = fd
            published = []

            def publish(batch, link_root=None):
                for staged, dest in batch:
                    fd = parents[dest.parent]
                    require(dest.parent.resolve() == dest.parent
                            and os.path.samestat(dest.parent.stat(), os.fstat(fd))
                            and not os.path.lexists(dest), 'unsafe destination')
                    if link_root is not None:
                        # Stage the link itself in a private directory for exact rollback.
                        staged = Path(tmp)/('link-' + dest.name)
                        staged.symlink_to(link_root/dest.name)
                    identity = staged.lstat()
                    os.rename(staged, dest.name, dst_dir_fd=fd)
                    published.append((staged, fd, dest.name, identity))

            try:
                publish(items, shared)
                if shared:
                    print(f"  · shared read-only Web dependencies: {shared.parent.name[:12]}")
                if groups and cache_hook and cache_hook(root, raw, groups, tmp):
                    return
                publish(original)
            except BaseException:
                for staged, fd, name, identity in reversed(published):
                    if os.path.samestat(os.stat(name, dir_fd=fd, follow_symlinks=False), identity):
                        os.rename(name, staged, src_dir_fd=fd)
                raise
            print("  · restored private Web dependencies")


if __name__ == "__main__":
    try:
        tree = Path(sys.argv[1]).resolve(strict=True)
        modules = tree / "node_modules"
        require(modules.resolve(strict=True) == modules, "shared node_modules")
        fd = os.open(modules, os.O_DIRECTORY | os.O_NOFOLLOW)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import v5_web_scopes_cache as cache
        trusted = (tree.parent == cache.WORK and os.geteuid() == 0 and
                   not (tree/'package-lock.json').is_symlink() and
                   (tree/'package-lock.json').read_bytes() == (cache.DONOR/'package-lock.json').read_bytes())
        supplement(tree, cache_hook=cache.try_share, store=cache if trusted else None)
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, AttributeError) as exc:
        sys.exit(f"  ✗ worktree Web: {exc}")
