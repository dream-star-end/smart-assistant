#!/usr/bin/env python3
"""Generate content evidence from a frozen local PG16 source, never from a dump."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys

TABLES = ("users", "agent_containers", "client_sessions", "credit_ledger", "usage_records",
          "client_session_turn_tape_records", "client_session_turn_tape_model_records",
          "client_session_live_frames", "orders", "user_subscriptions", "org_subscriptions")
PSQL = "/usr/lib/postgresql/16/bin/psql"


def require(value):
    if not value:
        raise ValueError("bad database proof")


def proof_queries():
    # Sorting 32-byte row fingerprints retains multiplicity, ignores heap
    # order and avoids sending raw payloads or user identifiers off the DB.
    sql = """SET LOCAL search_path=pg_catalog;
SET LOCAL row_security=off;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL datestyle='ISO, YMD';
SET LOCAL intervalstyle='postgres';
SET LOCAL extra_float_digits=3;
SET LOCAL bytea_output='hex';
SELECT current_setting('server_version_num')::int / 10000;
SELECT pg_database_size(current_database());
"""
    for name in (*TABLES, "sequences"):
        relation = "public." + name
        if name == "sequences":
            relation = ("(SELECT schemaname,sequencename,start_value,min_value,max_value,"
                        "increment_by,cycle,cache_size,last_value FROM pg_sequences "
                        "WHERE schemaname='public')")
        sql += f"""SELECT ':{name}';
COPY (SELECT encode(sha256(convert_to(row_to_json(r)::text,'UTF8')),'hex') COLLATE "C"
      FROM {relation} AS r ORDER BY 1) TO STDOUT;
"""
    return sql


def proof_sql():
    return ("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n"
            "SET LOCAL statement_timeout='60min';\n" + proof_queries() + "COMMIT;\n").encode()


def collect(db, *, isolated_deps=False):
    # Never feed a connection URI or libpq options through -d.
    require(re.fullmatch("[a-z][a-z0-9_]{0,62}", db))
    sock = Path(os.environ.get("PGHOST", ""))
    require(sock.is_absolute() and sock.resolve() == sock and sock.is_dir())
    env = {k: os.environ[k] for k in ("PGHOST", "PGPORT", "PGUSER") if k in os.environ}
    env.update(PATH="/usr/bin:/bin", LC_ALL="C", PGCONNECT_TIMEOUT="10", PGCLIENTENCODING="UTF8")
    if isolated_deps:
        env["LD_LIBRARY_PATH"] = "/deps"
    with sp.Popen([PSQL, "-XwqAt", "-v", "ON_ERROR_STOP=1", "-d", db], env=env,
                  stdout=sp.PIPE, stdin=sp.PIPE, stderr=sp.DEVNULL) as p:
        try:
            p.stdin.write(proof_sql())
            p.stdin.close()
            result = read_proof(p.stdout)
            require(p.wait() == 0)
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()
    return result


def read_proof(stream, marker=None):
    rows, combined = {}, hashlib.sha256()
    require(int(stream.readline()) == 16)
    size = int(stream.readline())
    name = None
    for line in stream:
        if marker is not None and line == marker:
            break
        if line.startswith(b":"):
            name = line[1:-1].decode()
            require(name in (*TABLES, "sequences") and name not in rows)
            rows[name] = 0
        else:
            require(name and re.fullmatch(rb"[a-f0-9]{64}\n", line))
            rows[name] += 1
        combined.update(line)
    require(tuple(rows) == (*TABLES, "sequences"))
    if marker is not None:
        require(line == marker)
    return {"rows": rows, "contentSha256": combined.hexdigest(), "pgBytes": size, "pgMajor": 16}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True)
    parser.add_argument("--checkpoint", required=True)
    args = parser.parse_args()
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,119}", args.checkpoint))
    require(os.uname().machine == "x86_64")
    print(json.dumps(dict(collect(args.database), arch="x86_64", checkpoint=args.checkpoint)))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, sp.SubprocessError, OSError, RuntimeError):
        print("frozen baseline unavailable", file=sys.stderr)
        sys.exit(1)
