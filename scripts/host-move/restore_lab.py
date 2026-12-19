"""Namespace-only PG verifier. Never fall back to an ambient database."""
import json
import os
from pathlib import Path
import subprocess as sp
import tempfile
import time

import outbox_proof
from database_proof import TABLES
from snapshot import check, canonical, digest

WORKER = Path(__file__).with_name("pg_sandbox.py").resolve()
FLOOR = 8 << 30
BIN = "/usr/lib/postgresql/16/bin"
ENV = {"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C"}


def free(path):
    stat = os.statvfs(path)
    return stat.f_bavail * stat.f_frsize


def sandbox(work, objects, runtime=None):
    # No /run, home, /etc secrets, Docker socket, host network, shell hook or
    # caller-supplied executable. Only this job's empty work dir is writable.
    argv = ["/usr/bin/bwrap", "--die-with-parent", "--new-session", "--unshare-all",
            "--unshare-user", "--disable-userns", "--cap-drop", "ALL",
            "--uid", "65534", "--gid", "65534", "--clearenv"]
    for path in ("/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share/postgresql", "/usr/share/zoneinfo",
                 "/etc/passwd", "/etc/group"):
        if runtime and path in ("/usr/share/postgresql", "/usr/lib"):
            continue
        if Path(path).exists():
            argv += ["--ro-bind", path, path]
    if runtime:
        # Keep Python/loader paths from the OS but construct the PG hierarchy
        # from scratch, even on a machine with no PG packages installed.
        for name in ("x86_64-linux-gnu", "python3.12", "locale"):
            path = "/usr/lib/" + name
            if Path(path).is_dir():
                argv += ["--ro-bind", path, path]
        for path in ("/usr/lib/postgresql", "/usr/share/postgresql", "/deps"):
            argv += ["--ro-bind", str(runtime / path[1:]), path]
        argv += ["--setenv", "LD_LIBRARY_PATH", "/deps"]
    for alias in ("bin", "lib", "lib64"):
        if Path("/usr", alias).exists():
            argv += ["--symlink", "usr/" + alias, "/" + alias]
    for name, value in {**ENV, "PGHOST": "/work", "PGPORT": "53218", "PGUSER": "restore_admin",
                        "HOME": "/work", "TMPDIR": "/work"}.items():
        argv += ["--setenv", name, value]
    for module in ("database_proof.py", "drain_proof.py"):
        argv.extend(["--ro-bind", str(WORKER.with_name(module)), "/" + module])
    return argv + ["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
                   "--ro-bind", str(WORKER), "/recovery.py", "--bind", str(work), "/work",
                   "--ro-bind", str(objects), "/objects", "--chdir", "/work", "--",
                   "/usr/bin/python3", "-IB", "/recovery.py"]


def restore(payload, stage, uids, base, runtime=None, *, outbox):
    rows = base["rows"]
    check(os.geteuid() == 0, "requires isolated target agent")
    check(set(rows) == set((*TABLES, "sequences")) and all(type(n) is int and n >= 0 for n in rows.values()),
          "missing row baseline")
    check(free(stage) > FLOOR, "stage reserve")
    scope, requests = outbox
    with (tempfile.TemporaryDirectory(prefix=".drill-", dir=stage) as tmp,
          tempfile.TemporaryDirectory(prefix=".settlement-", dir=stage) as evidence):
        work = Path(tmp)
        # bwrap maps the caller to uid 65534 in the new namespace.
        # Keep the scratch dir private and owned by the caller on the host.
        view = Path(evidence)/"view.json"
        view.write_bytes(json.dumps(requests, ensure_ascii=False, separators=(",", ":")).encode())
        cmd = sandbox(work, payload / "objects", runtime)
        cmd[-4:-4] = ["--ro-bind", str(view), "/pending.json"]
        start = time.monotonic()
        with (payload / "db.dump").open("rb") as archive, tempfile.TemporaryFile(dir=stage) as output:
            with sp.Popen(cmd, cwd="/", stdin=archive, stdout=output,
                          stderr=sp.DEVNULL, env=ENV, close_fds=True) as proc:
                try:
                    while proc.poll() is None:
                        check(time.monotonic() - start < 7200 and free(stage) > FLOOR,
                              "lab timeout or disk pressure")
                        time.sleep(0.25)
                    check(proc.returncode == 0 and free(stage) > FLOOR, "isolated restore failed")
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait()
            output.seek(0)
            raw = output.read(65537)
            check(len(raw) <= 65536, "oversize lab report")
            report = json.loads(raw)
    check(report["contentSha256"] == base["contentSha256"]
          and report["dataSha256"] == base["dataSha256"]
          and canonical(report["scope"]) == canonical(base["scope"]), "database content mismatch")
    check(report["rows"] == rows and report["rosterSha256"] == digest(canonical(uids)),
          "restored counts or installed user set differ")
    report["outbox"] = outbox_proof.result(scope, report.pop("settlements"))
    return report
