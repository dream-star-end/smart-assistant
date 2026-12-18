"""Verify macroscopic holes on a cold, local copy (rsync --copy-dest may densify)."""
import errno
import os
from pathlib import Path
import stat
import subprocess as sp
import tempfile

from snapshot import check

GRANULE = 64 << 10


def extent(fd, begin, kind, end):
    try:
        return min(end, os.lseek(fd, begin, kind))
    except OSError as exc:
        if exc.errno == errno.ENXIO:
            return end
        raise


def preserved(path, dest, size):
    check(stat.S_ISREG(dest.lstat().st_mode) and dest.stat().st_size == size
          and dest.resolve() == dest, "unexpected sparse destination")
    with path.open("rb") as src, dest.open("rb") as copy:
        offset = 0
        while offset < size:
            hole = extent(src.fileno(), offset, os.SEEK_HOLE, size)
            if hole == size:
                break
            data = extent(src.fileno(), hole, os.SEEK_DATA, size)
            check(data > hole, "ambiguous filesystem extents")
            lo = ((hole + GRANULE-1) // GRANULE) * GRANULE
            hi = (data // GRANULE) * GRANULE
            if hi > lo and extent(copy.fileno(), lo, os.SEEK_DATA, size) < hi:
                return False
            offset = data
    return True


def failed(error):
    raise error


def sparse_paths(root):
    for parent, _, names in os.walk(root, onerror=failed):
        for name in names:
            path = Path(parent, name)
            st = path.lstat()
            if stat.S_ISREG(st.st_mode) and st.st_size >= GRANULE and st.st_blocks*512 < st.st_size:
                yield path.relative_to(root), st.st_size


def check_copy(source, dest, lock, env, rate, binary="/usr/bin/rsync"):
    # Use a new temporary rsync file, never punch holes or truncate the
    # unfenced source or an existing inode. Include all members of sparse
    # hardlink groups and their real parents; the full tree is rehashed later.
    paths = list(sparse_paths(source))
    if all(preserved(source/p, dest/p, size) for p, size in paths):
        return
    parents = {p.parent for p, _ in paths}
    with tempfile.TemporaryFile(dir=dest.parent) as selected:
        for path, _ in paths:
            selected.write(os.fsencode(path) + b"\0")
        selected.seek(0)
        sp.run([binary, "-aHAXS", "--whole-file", "--ignore-times", "--fsync", "--numeric-ids",
                "--no-devices", "--no-specials", "--from0", "--files-from=-",
                "--bwlimit=" + str(rate), "--", str(source)+"/", str(dest)+"/"], env=env,
               stdin=selected, stdout=sp.DEVNULL, stderr=sp.DEVNULL, pass_fds=(lock,),
               timeout=7200, check=True)
    for parent in parents:
        st = (source / parent).stat()
        check((dest/parent).resolve() == dest/parent, "sparse parent alias")
        os.utime(dest / parent, ns=(st.st_atime_ns, st.st_mtime_ns))
    check(all(preserved(source/p, dest/p, size) for p, size in paths), "lost sparse extents")
