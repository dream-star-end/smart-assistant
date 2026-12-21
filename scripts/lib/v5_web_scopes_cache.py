"""Personal-only sealed Web dependency groups. No live links, workspace bindings or writes to donors."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile

GROUPS = ["node_modules/@openuidev", "packages/web-react/node_modules/@openuidev"]
PEERS = ("react", "react-dom", "@types/react", "@types/react-dom", "@modelcontextprotocol/sdk", "zod")
DONOR = Path("/opt/openclaude/openclaude-v5-selfhost")
CACHE = Path("/var/cache/openclaude-v5/worktree/web-scopes-v1")
ISLAND = CACHE.with_name('web-flat-v1')
WORK = Path("/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace")


def check(ok):
    if not ok:
        raise ValueError("ineligible Web scope cache")


def digest(directory, sealed=False):
    """Bind all bytes and names to the observed source; never accept a cache merely by key."""
    h = hashlib.sha256()
    def walk(p):
        st = p.lstat()
        if sealed:
            check(st.st_uid == os.geteuid() and not st.st_mode & 0o222)
        rel = p.relative_to(directory).as_posix()
        if stat.S_ISDIR(st.st_mode):
            h.update(b'D' + os.fsencode(rel) + b'\0')
            for child in sorted(p.iterdir()):
                walk(child)
        else:
            check(stat.S_ISREG(st.st_mode) and (not sealed or st.st_nlink == 1))
            h.update(b'F' + os.fsencode(rel) + b'\0' + bytes([st.st_mode & 0o111]))
            with p.open('rb') as f:
                d = hashlib.sha256()
                while chunk := f.read(262144):
                    d.update(chunk)
                h.update(d.digest())
    walk(directory)
    return h.hexdigest()


def share(tree, raw, groups, staged, donor=DONOR, cache=CACHE):
    check(groups == GROUPS and donor.resolve(strict=True) == donor)
    packages = json.loads(raw)['packages']
    check((donor/'package-lock.json').read_bytes() == raw)
    # Real-path module resolution outside a worktree would otherwise load
    # another React, or miss the hoisted TS declarations entirely.
    peers = {}
    for name in PEERS:
        key = 'node_modules/' + name
        p = donor/key
        check(p.resolve(strict=True) == p and (tree/key).resolve(strict=True) == p)
        check(not os.path.lexists(tree/'packages/web-react'/key))
        check(json.loads((p/'package.json').read_bytes())['version'] == packages[key]['version'])
        peers[key] = p
    for key, dep in packages.items():
        if any(key.startswith(group + '/') for group in groups):
            for name in set(dep.get("dependencies", {})) | set(dep.get("peerDependencies", {})) | set(dep.get("optionalDependencies", {})):
                if name in PEERS:
                    continue
                if name == 'react-native' and 'node_modules/react-native' not in packages:
                    continue
                # Include sibling modules hoisted into the same staged
                # dependency island, not unrelated root or worktree files.
                candidates = [Path(key)/'node_modules'/name, Path('node_modules')/name]
                candidates += [d/name for d in Path(key).parents if d.name == 'node_modules']
                check(any(str(c) in packages and any(str(c).startswith(g + '/') for g in groups)
                          for c in candidates))
    target = seal(raw, groups, staged, peers, cache)
    for group in groups:
        check((tree/group).parent.resolve() == (tree/group).parent and not os.path.lexists(tree/group))
    links = []
    try:
        for group in groups:
            dest = tree/group
            dest.parent.mkdir(exist_ok=True)
            dest.symlink_to(target/group)
            links.append(dest)
    except OSError:
        for dest in links:
            if dest.is_symlink() and Path(os.readlink(dest)) == target/dest.relative_to(tree):
                dest.unlink()
        raise
    return target.name


def seal(raw, groups, staged, peers, cache):
    """Publish or verify a bounded generation. Called only with fixed internal groups."""
    check(len(groups) == len(staged) and groups)
    check(cache.resolve() == cache)
    cache.mkdir(mode=0o755, exist_ok=True)
    for p in (cache, cache.parent):
        s = p.lstat()
        check(stat.S_ISDIR(s.st_mode) and s.st_uid == os.geteuid() and not s.st_mode & 0o022)
    hashes = [digest(p) for p in staged]
    name = hashlib.sha256(raw + ''.join(hashes).encode()).hexdigest()
    target = cache/name
    with (cache/'.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not os.path.lexists(target):
            # No eviction: existing trees must never get dangling imports.
            check(sum(1 for x in cache.iterdir() if x.is_dir()) < 4)
            with tempfile.TemporaryDirectory(dir=cache) as tmp:
                install = Path(tmp)/'entry'
                for src, group in zip(staged, groups):
                    shutil.copytree(src, install/group, symlinks=True)
                for key, peer in peers.items():
                    dest = install/key
                    dest.parent.mkdir(exist_ok=True, parents=True)
                    dest.symlink_to(peer)
                for base, dirs, files in os.walk(install, topdown=False):
                    for child in files:
                        path = Path(base)/child
                        check(not path.is_symlink())
                        path.chmod(0o555 if path.stat().st_mode & 0o111 else 0o444)
                    if Path(base) != install:
                        Path(base).chmod(0o555)
                # Non-root rename across two parent directories must update
                # the directory's ".." entry. Seal the root before unlocking.
                install.rename(target)
                target.chmod(0o555)
        check(target.resolve(strict=True) == target)
        expected = {Path(k) for k in groups + list(peers)}
        parents = {p for k in expected for p in k.parents}
        for rel in parents:
            parent = target/rel
            st = parent.lstat()
            check(stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid() and not st.st_mode & 0o222)
            check({p.relative_to(target) for p in parent.iterdir()} ==
                  {p for p in expected | parents if p != Path('.') and p.parent == rel})
        for key, peer in peers.items():
            check((target/key).is_symlink() and os.readlink(target/key) == str(peer))
        for group, expected_hash in zip(groups, hashes):
            check(digest(target/group, sealed=True) == expected_hash)
    return target


def flat_existing(dst, raw, names):
    # Revalidate private links during --heal without ever depending on a live release.
    first = Path(os.readlink(dst/names[0]))
    base = first.parent
    check(base.name == 'node_modules' and base.parent.parent == ISLAND and
          base.resolve(strict=True) == base)
    for d in (ISLAND.parent, ISLAND, base.parent, base):
        s = d.lstat()
        check(stat.S_ISDIR(s.st_mode) and s.st_uid == os.geteuid() and not s.st_mode & 0o022)
    check(set(base.parent.iterdir()) == {base} and {x.name for x in base.iterdir()} == set(names))
    for n in names:
        check(os.readlink(dst/n) == str(base/n))
    hashes = [digest(base/n, sealed=True) for n in names]
    check(base.parent.name == hashlib.sha256(raw + ''.join(hashes).encode()).hexdigest())
    return base


def flat_publish(staged, raw, names):
    try:
        target = seal(raw, ['node_modules/'+n for n in names], [staged/n for n in names], {}, ISLAND)
    except (OSError, ValueError, RuntimeError):
        return None  # capacity, permission or cache drift: use the validated private copies
    return target/'node_modules'


def try_share(tree, raw, groups, tmp):
    if tree.parent != WORK or os.geteuid() != 0 or groups != GROUPS:
        return False
    try:
        name = share(tree, raw, groups, [Path(tmp)/str(i) for i in range(len(groups))])
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, AttributeError):
        print("  · Web scope cache unavailable; keeping verified private copies")
        return False
    print(f"  · shared read-only Web scopes: {name[:12]}")
    return True
