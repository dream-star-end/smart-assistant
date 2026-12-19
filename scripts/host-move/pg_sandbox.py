"""Disposable offline PG16 restore. Invoked inside the namespace, never on a host."""
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import socket
import subprocess as sp
import sys

PG = "/usr/lib/postgresql/16/bin/"
DB = "drill"
def require(value):
    if not value:
        raise ValueError("invalid isolated recovery state")


def command(*args, archive=False):
    return sp.run([PG + args[0], *args[1:]], check=True,
                  stdin=sys.stdin.buffer if archive else sp.DEVNULL, stdout=sp.PIPE,
                  stderr=sp.DEVNULL, timeout=3600 if archive else 300).stdout


def query(sql):
    return command("psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", DB, "-c",
                   "BEGIN READ ONLY; SET LOCAL search_path=pg_catalog; " + sql + "; COMMIT"
                   ).decode().splitlines()


def cold_evidence():
    # Use the DB references, not just the list of objects the sender remembered.
    sql = """COPY (
        SELECT DISTINCT coalesce(cold_blob_ref, 'missing')
        FROM public.client_session_turn_tape_records
        WHERE payload_encoding='cold_cas' OR visible_payload_encoding='cold_cas'
           OR cold_blob_ref IS NOT NULL
        ORDER BY 1
    ) TO STDOUT"""
    total, summary = 0, hashlib.sha256()
    with sp.Popen([PG + "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", DB, "-c", sql],
                  stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.DEVNULL) as pipe:
        for row in pipe.stdout:
            require(re.fullmatch(rb"cas://sha256/[a-f0-9]{64}\n", row))
            sha = row[-65:-1].decode()
            path = Path("/objects", sha[:2], sha)
            require(path.resolve() == path and path.is_file())
            with path.open("rb") as f:
                require(hashlib.file_digest(f, "sha256").hexdigest() == sha)
            summary.update(row)
            total += 1
        require(pipe.wait() == 0)
    return {"unique": total, "digest": summary.hexdigest()}


def evidence():
    proof = runpy.run_path("/database_proof.py")["collect"](DB, isolated_deps=Path("/deps").is_dir())
    owners = query("""SELECT DISTINCT a.user_id FROM public.agent_containers a
        JOIN public.users u ON u.id=a.user_id
        WHERE a.runtime_channel='v5' AND a.runtime_kind='docker'
        AND a.container_internal_id IS NOT NULL
        AND u.deleted_at IS NULL AND u.status NOT IN ('deleting','deleted')
        ORDER BY a.user_id""")
    # Avoid returning business data or raw postgresql output to the caller.
    roster = [int(uid) for uid in owners]
    require(all(i > 0 for i in roster))
    raw = json.dumps(roster, separators=(",", ":")).encode()
    require(query("SELECT count(*) FROM pg_index WHERE NOT indisvalid OR NOT indisready") == ["0"])
    require(query("SELECT count(*) FROM pg_constraint WHERE NOT convalidated") == ["0"])
    return {"rows": proof["rows"], "scope": proof["scope"], "contentSha256": proof["contentSha256"],
            "dataSha256": proof["dataSha256"],
            "rosterSha256": hashlib.sha256(raw).hexdigest(),
            "cold": cold_evidence(), "network": "loopback-only", "externalWrites": "disabled"}


def main():
    require(os.getuid() == 65534 and os.getgid() == 65534)
    require([name for _, name in socket.if_nameindex()] == ["lo"])
    require(not Path("/run/docker.sock").exists() and not Path("/etc/openclaude").exists())
    require(os.environ["PGHOST"] == "/work" and not Path("/work/db").exists())
    require(Path("/objects").is_dir() and Path("/recovery.py").is_file())
    command("initdb", "-D", "/work/db", "-A", "trust", "--encoding=UTF8", "--no-locale",
            "--username=restore_admin")
    command("pg_ctl", "-D", "/work/db", "-l", "/work/server.log", "-w", "-o",
            "-k /work -p 53218 -c listen_addresses='' -c shared_buffers=16MB "
            "-c max_connections=8 -c max_parallel_workers=0 -c jit=off", "start")
    try:
        command("createdb", DB)
        # Rehearsal only: no owner/ACL readiness claim. No SQL from a bundle
        # is ever sent to the system postmaster.
        command("pg_restore", "--exit-on-error", "--no-owner", "--no-acl", "-d", DB, archive=True)
        report = evidence()
    finally:
        command("pg_ctl", "-D", "/work/db", "-m", "fast", "-w", "stop")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
