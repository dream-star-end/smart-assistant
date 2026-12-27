"""Plan/recheck just flat, disposable TSX files. No per-file processes.

Usage: python3 -I -B v5_disk_gc_tsx.py plan|apply DIR MINUTES PLAN PROTECTED_NUL
The caller supplies a private, fresh plan path and owns release coordination.
Both modes report only "count allocated_bytes" on stdout.
"""
import contextlib
import json
import os
import re
import stat
import sys
import time


KEY = re.compile(r'[0-9]+-[a-f0-9]{40}')
DIRECTORY = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
GONE = (FileNotFoundError, ProcessLookupError)
SKIP_HANDLE = (FileNotFoundError, ProcessLookupError, PermissionError)


def require(condition):
    if not condition:
        raise ValueError('invalid TSX GC input')


def safe_directory(st):
    return stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid() and not st.st_mode & 0o022


@contextlib.contextmanager
def open_cache(root):
    # Do not follow a symlink in *any* component, including a substituted parent.
    if not root:
        yield None
        return
    fd = os.open('/', DIRECTORY)
    try:
        for part in root.split('/')[1:]:
            try:
                child = os.open(part, DIRECTORY, dir_fd=fd)
            except (FileNotFoundError, NotADirectoryError, PermissionError):
                yield None
                return
            os.close(fd)
            fd = child
        yield fd if safe_directory(os.fstat(fd)) else None
    finally:
        os.close(fd)


def references(root, fd, device, protected):
    """One /proc walk per phase, with inode checks even across bind aliases."""
    paths, inodes, namespaces = set(), set(), set()
    with open(protected, 'rb') as src:
        raw = src.read()
    require(not raw or raw.endswith(b'\0'))
    for item in set(raw.split(b'\0')) - {b''}:
        path = os.path.abspath(os.fsdecode(item))
        for p in (path, os.path.realpath(path)):
            if os.path.commonpath((root, p)) == p:
                return None
            paths.add(p)

    dev = f'{os.major(device):02x}:{os.minor(device):02x}'.encode()
    me = str(os.getpid())
    try:
        pids = [name for name in os.listdir('/proc') if name.isdigit()]
    except PermissionError:
        print('TSX retained: cannot read /proc', file=sys.stderr)
        return None
    require(me in pids)
    for pid in pids:
        proc = '/proc/' + pid
        try:
            ns = os.readlink(proc + '/ns/mnt')
            if ns not in namespaces:
                with open(proc + '/mountinfo', 'rb') as mounts:
                    for line in mounts:
                        fields = line.split(None, 5)
                        for value in (fields[3], fields[4]):
                            paths.add(os.fsdecode(re.sub(rb'\\([0-7]{3})',
                                                         lambda m: bytes([int(m[1], 8)]), value)))
                namespaces.add(ns)
            handles = ['cwd', 'exe', *('fd/' + n for n in os.listdir(proc + '/fd'))]
            for handle in handles:
                if pid == me and handle == f'fd/{fd}':
                    continue
                link = proc + '/' + handle
                try:
                    path = os.readlink(link)
                    if path.startswith('/'):
                        st = os.stat(link)
                        if st.st_dev == device:
                            inodes.add(st.st_ino)
                        if path == root or path.startswith(root + '/'):
                            paths.add(path)
                except SKIP_HANDLE:
                    continue
            with open(proc + '/maps', 'rb') as maps:
                for line in maps:
                    fields = line.split(None, 5)
                    if fields[3] == dev and fields[4] != b'0':
                        inodes.add(int(fields[4]))
        except GONE:
            continue
        except PermissionError:
            if pid == me:
                print('TSX retained: incomplete self process visibility', file=sys.stderr)
                return None
            continue
    if root in paths or os.fstat(fd).st_ino in inodes:
        return None
    return paths, inodes


def fingerprint(fd, name, device, cutoff):
    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
    if (stat.S_ISREG(st.st_mode) and not st.st_mode & 0o022 and st.st_uid == os.geteuid() and st.st_nlink == 1
            and st.st_dev == device and max(st.st_mtime_ns, st.st_atime_ns) < cutoff):
        return [st.st_ino, st.st_ctime_ns, st.st_mtime_ns, st.st_atime_ns, st.st_size, st.st_blocks]
    return None


def read_plan(path, root, age):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as src:
        st = os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and
                st.st_nlink == 1 and not st.st_mode & 0o077)
        version, directory, minutes, identity, files = json.load(src)
    require(version == 1 and directory == root and minutes == age and isinstance(files, dict))
    for name, values in files.items():
        require(KEY.fullmatch(name) and isinstance(values, list) and len(values) == 6 and
                all(type(v) is int for v in values))
    return identity, files


def collect(fd, root, age, protected, expected):
    if fd is None:
        return None, {}
    st = os.fstat(fd)
    identity = [st.st_dev, st.st_ino]
    if expected is not None and expected[0] != identity:
        return identity, {}
    cutoff = time.time_ns() - age * 60_000_000_000
    files = {}
    if expected is None:
        for name in os.listdir(fd):
            if KEY.fullmatch(name):
                with contextlib.suppress(FileNotFoundError):
                    stamp = fingerprint(fd, name, st.st_dev, cutoff)
                    if stamp:
                        files[name] = stamp
    else:
        files = expected[1]
    refs = references(root, fd, st.st_dev, protected) if files else None
    if refs is None:
        return identity, {}
    paths, inodes = refs
    done = {}
    for name, stamp in files.items():
        if stamp[0] in inodes or os.path.join(root, name) in paths:
            continue
        if expected is not None:
            try:
                current = os.stat(root, follow_symlinks=False)
                if not safe_directory(current) or not os.path.samestat(st, current):
                    break
                if fingerprint(fd, name, st.st_dev, cutoff) != stamp:
                    continue
                os.unlink(name, dir_fd=fd)
            except FileNotFoundError:
                continue
        done[name] = stamp
    return identity, done


def main(mode, directory, minutes, manifest, protected):
    require(mode in ('plan', 'apply') and minutes.isdecimal())
    # Never reinterpret a path containing symlink/.. as a different target.
    require(not directory or (os.path.isabs(directory) and '..' not in directory.split('/')))
    root = os.path.normpath('/' + directory.lstrip('/')) if directory else ''
    require(root != '/')
    age = int(minutes)
    expected = read_plan(manifest, root, age) if mode == 'apply' else None
    with open_cache(root) as fd:
        identity, files = collect(fd, root, age, protected, expected)
    if mode == 'plan':
        fd = os.open(manifest, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as out:
            json.dump([1, root, age, identity, files], out, separators=(',', ':'))
    print(len(files), sum(v[-1] * 512 for v in files.values()))


if __name__ == '__main__':
    try:
        main(*sys.argv[1:])
    except (OSError, TypeError, ValueError, IndexError) as exc:
        print(f'TSX GC stopped: {type(exc).__name__}', file=sys.stderr)
        sys.exit(1)
