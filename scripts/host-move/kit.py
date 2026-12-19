"""Build on a clean Ubuntu 24.04 factory, not from user directories or a database cluster."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess as sp

from proofs import ENV, SSL, pin, signed
from snapshot import canonical, check, digest, private_dir, read_metadata

DOMAIN = "oc-v5-recovery-kit/v1"
PG = Path("usr/lib/postgresql/16")
SHARE = Path("usr/share/postgresql/16")
BINS = ("postgres", "initdb", "pg_ctl", "pg_restore", "pg_dump", "psql", "createdb")
AGENT = ("bootstrap", "kit", "boot_probe", "target", "target_profile", "restore_lab",
         "pg_sandbox", "drain_proof", "cron_proof", "cron_window_proof", "sparse_files", "volume_proof", "outbox_proof", "database_proof", "inspect_source", "machine_identity", "proofs", "snapshot")
TOOLS = {str(PG / "bin" / b) for b in BINS} | {"usr/bin/rsync"}
REQUIRED = TOOLS | {str(PG / "lib/pgcrypto.so"), str(SHARE / "extension/pgcrypto.control"),
                    "web/index.html", "deps/libpq.so.5", *("agent/" + a + ".py" for a in AGENT)}


def members(root):
    def reject(exc):
        raise exc
    check(root.is_dir() and root.resolve() == root, "bad runtime root")
    for parent, folders, files in os.walk(root, onerror=reject):
        for name in folders:
            directory = Path(parent, name)
            check(not directory.is_symlink() and not directory.is_mount(), "nested mount or link")
        for name in files:
            path = Path(parent, name)
            st = path.lstat()
            check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, "linked or non-regular artifact")
            yield path.relative_to(root).as_posix(), path


def inventory(payload, installed=False):
    entries = {}
    for key, path in members(payload):
        st = path.stat()
        if installed:
            check(st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) ==
                  (0o500 if key in TOOLS else 0o400), "installed permission drift")
        with path.open("rb") as fd:
            entries[key] = [st.st_size, hashlib.file_digest(fd, "sha256").hexdigest()]
    check(REQUIRED <= entries.keys(), "missing recovery component")
    index = read_metadata(payload / "web/index.html")
    build = re.search(rb'name="oc-build"\s+content="([a-f0-9]{16,64})"', index)
    check(build is not None, "missing frontend build")
    return {"files": len(entries), "bytes": sum(v[0] for v in entries.values()),
            "sha256": digest(canonical(entries)), "webBuild": build[1].decode(),
            "indexSha256": digest(index)}


def add(src, out, key):
    dest = out / key
    dest.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with src.open("rb") as f, dest.open("xb") as g:
        shutil.copyfileobj(f, g, length=1 << 20)
        os.fchmod(g.fileno(), 0o500 if str(key) in TOOLS else 0o400)
        g.flush()
        os.fsync(g.fileno())


def dependencies(programs):
    # ldd is only used for this fixed list of trusted Ubuntu binaries on the
    # factory. Never execute or inspect a downloaded program with it.
    output = sp.check_output(["/usr/bin/ldd", *programs], env=ENV, timeout=60,
                             text=True, stderr=sp.DEVNULL)
    check("not found" not in output, "incomplete factory dependencies")
    for lib, path in sorted(set(re.findall(r"^\s+([\w.+-]+) => (/\S+) ", output, re.M))):
        # Keep the host's glibc, loader and NSS set together.
        if lib in ("libc.so.6", "libm.so.6", "libresolv.so.2", "libpthread.so.0",
                   "libdl.so.2", "librt.so.1"):
            continue
        source = Path(path).resolve(strict=True)
        check(source.is_relative_to("/usr/lib") and source.is_file(), "untrusted library")
        yield lib, source


def build(output, web, key, release):
    private_dir(output)
    check(not any(output.iterdir()) and re.fullmatch("[a-f0-9]{40}", release), "invalid build")
    check(not output.is_relative_to(web) and not key.resolve().is_relative_to(web),
          "mixed factory inputs")
    st = key.lstat()
    check(key.resolve() == key and st.st_uid == os.getuid() and not st.st_mode & 0o077
          and stat.S_ISREG(st.st_mode), "protected signing key required")
    payload = output / "payload"
    for name in AGENT:
        add(Path(__file__).resolve().with_name(name + ".py"), payload, "agent/" + name + ".py")
    for name, src in members(web):
        add(src, payload, "web/" + name)
    for name in sorted(TOOLS):
        add(Path("/") / name, payload, name)
    # initdb loads encoding conversions from the versioned module directory.
    for src in (Path("/") / PG / "lib").glob("*.so"):
        if not (payload / PG / "lib" / src.name).exists():
            add(src, payload, PG / "lib" / src.name)
    share = Path("/") / SHARE
    for src in share.rglob("*"):
        if src.is_symlink():
            check(src.parent.name == "tsearch_data", "unexpected factory symlink")
            continue  # host dictionary links are not portable
        if src.is_file():
            add(src, payload, src.relative_to("/"))
    programs = ["/" + name for name in sorted(TOOLS)] + ["/" + str(PG / "lib/pgcrypto.so")]
    for lib, source in dependencies(programs):
        add(source, payload, "deps/" + lib)
    doc = {"domain": DOMAIN, "arch": "x86_64", "os": "ubuntu-24.04", "release": release,
           "payload": inventory(payload, installed=True)}
    raw = canonical(doc)
    (output / "manifest").write_bytes(raw)
    sp.run([SSL, "pkeyutl", "-sign", "-rawin", "-inkey", str(key), "-in", str(output / "manifest"),
            "-out", str(output / "signature")], env=ENV, stdin=sp.DEVNULL, stderr=sp.DEVNULL,
           timeout=15, check=True)
    return {"kitSha256": digest(raw), **doc}


def verify_kit(root, key, expected, installed=False):
    private_dir(root)
    check({p.name for p in root.iterdir()} == {"payload", "manifest", "signature"}, "kit layout")
    check(not key.resolve().is_relative_to(root), "embedded trust root")
    raw = read_metadata(root / "manifest")
    check(digest(raw) == expected, "wrong kit")
    signed(raw, read_metadata(root / "signature"), key, pin(key))
    doc = json.loads(raw)
    check(doc["domain"] == DOMAIN and doc["arch"] == "x86_64" and doc["os"] == "ubuntu-24.04"
          and re.fullmatch("[a-f0-9]{40}", doc["release"]), "incompatible kit")
    check(doc["payload"] == inventory(root / "payload", installed), "kit content drift")
    return doc
