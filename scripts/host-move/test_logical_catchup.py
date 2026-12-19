"""M-33/34: real PG16 logical replication; no host database or external input."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess as sp
import sys
import tempfile
import time

import logical_catchup as gate

PG = "/usr/lib/postgresql/16/bin/"
ENV = {"LANG": "C", "LC_ALL": "C", "PATH": "/usr/bin:/bin", "HOME": "/work"}
SRC, DST = 53218, 53219
SCHEMA = """
CREATE TABLE balances(id bigserial PRIMARY KEY, owner_id bigint NOT NULL, cents bigint NOT NULL);
CREATE TABLE barrier(mark text PRIMARY KEY);
CREATE TABLE extras(id bigint NOT NULL);
"""
TABLES = """
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_%' AND c.relkind IN ('r','p')
"""
SCOPE = "SELECT format('%I.%I', n.nspname,c.relname)" + TABLES + " ORDER BY 1"
PUBLISHED = """
SELECT format('%I.%I', schemaname, tablename)
FROM pg_publication_tables WHERE pubname='drill' AND rowfilter IS NULL
AND cardinality(attnames) = (SELECT count(*) FROM pg_attribute
  WHERE attrelid=format('%I.%I', schemaname, tablename)::regclass
    AND attnum>0 AND NOT attisdropped) ORDER BY 1
"""
READY = """
SELECT format('%I.%I', n.nspname,c.relname) FROM pg_subscription_rel r
JOIN pg_subscription s ON s.oid=r.srsubid JOIN pg_class c ON c.oid=r.srrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE s.subname='receiver' AND r.srsubstate='r' ORDER BY 1
"""
ORIGIN = """
SELECT coalesce(pg_replication_origin_progress('pg_' || oid::text, true)
       - '0/0'::pg_lsn,0)::bigint FROM pg_subscription WHERE subname='receiver'
"""
SLOT = """
 FROM pg_replication_slots WHERE slot_name='receiver' AND slot_type='logical'
 AND plugin='pgoutput' AND database=current_database() AND wal_status IN ('reserved','extended')
"""
STOPPED = """
SELECT NOT subenabled AND NOT EXISTS
  (SELECT FROM pg_stat_subscription WHERE subname='receiver' AND pid IS NOT NULL)
FROM pg_subscription WHERE subname='receiver'
"""


def run(*args):
    return sp.run([PG+args[0], *args[1:]], check=True, env=ENV, stdin=sp.DEVNULL,
                  stdout=sp.PIPE, timeout=25, text=True).stdout.strip()


def sql(port, statement):
    return run("psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", "-h", "/work", "-p", str(port),
               "-U", "restore_admin", "-d", "postgres", "-c", statement)


@contextmanager
def server(port):
    path = "/work/db" + str(port)
    run("initdb", "-D", path, "--encoding=UTF8", "--no-locale", "--username=restore_admin",
        "--auth-local=trust", "--auth-host=reject")
    options = (f"-p {port} -k /work -c listen_addresses='' -c shared_buffers=16MB "
               "-c jit=off -c wal_level=logical -c max_replication_slots=8 "
               "-c max_slot_wal_keep_size=128MB -c wal_receiver_status_interval=1s")
    run("pg_ctl", "-D", path, "-l", path+".log", "-o", options, "-w", "-t", "20", "start")
    try:
        gate.require(sql(port, "SHOW listen_addresses") == "" and
                     sql(port, "SHOW data_directory") == path and
                     int(sql(port, "SHOW server_version_num")) // 10000 == 16, "unexpected PG")
        sql(port, SCHEMA)
        yield
    finally:
        run("pg_ctl", "-D", path, "-m", "fast", "-w", "-t", "20", "stop")


def eventually(condition, reason):
    end = time.monotonic() + 30
    while not condition():
        if time.monotonic() > end:
            raise AssertionError(reason)
        time.sleep(0.15)


def disable():
    sql(DST, "ALTER SUBSCRIPTION receiver DISABLE")
    eventually(lambda: sql(DST, STOPPED) == "t" and
               sql(SRC, "SELECT NOT active"+SLOT) == "t", "slot still in use")


def contents(port):
    return {"public."+table: sql(port, f"""
        SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY {key})::text,
                                        'UTF8')),'hex') FROM public.{table} t
    """) for table, key in (("balances","id"), ("barrier","mark"), ("extras","id"))}


def sequence(port):
    row = sql(port, """SELECT last_value,is_called,(SELECT max(id) FROM balances)
                       FROM public.balances_id_seq""").split("|")
    gate.require(len(row) == 3 and row[1] in ("t","f"), "sequence read")
    return {"public.balances_id_seq": (int(row[0]), row[1] == "t", int(row[2]))}


def exercise():
    work = Path("/work")
    gate.require(os.getuid() == os.geteuid() == 65534 and Path.cwd() == work
                 and work.stat().st_mode & 0o777 == 0o700 and not any(work.iterdir())
                 and [n for _, n in socket.if_nameindex()] == ["lo"]
                 and not Path("/run/postgresql").exists(), "namespace required")
    blocked = []

    def rejected(reason, fn, *args, **kwargs):
        try:
            fn(*args, **kwargs)
        except gate.Blocked as exc:
            if str(exc) != reason:
                raise
            blocked.append(reason)
            return
        raise AssertionError("accepted "+reason)

    with server(SRC), server(DST):
        sql(SRC, "CREATE PUBLICATION drill FOR TABLE balances,barrier")
        scope = sql(SRC, SCOPE).splitlines()
        gate.require(scope == sql(DST, SCOPE).splitlines() and len(scope) == 3, "schema coverage")

        def qualify(wal):
            gate.eligible(scope, sql(SRC, PUBLISHED).splitlines(), wal=wal,
                identity_gaps=int(sql(SRC, "SELECT count(*)"+TABLES+"""
                    AND NOT EXISTS(SELECT FROM pg_index i WHERE i.indrelid=c.oid
                      AND i.indisprimary AND i.indisvalid AND i.indimmediate)""")),
                unsupported=int(sql(SRC, "SELECT count(*)"+TABLES+"""
                    AND (c.relpersistence<>'p' OR c.relkind='p' OR c.relispartition)""")),
                slots_free=int(sql(SRC, """SELECT current_setting('max_replication_slots')::int
                    - count(*) FROM pg_replication_slots""")))

        wal = sql(SRC, "SHOW wal_level")
        rejected("logical WAL unavailable", qualify, "replica")
        rejected("replica identity", qualify, wal)
        for port in (SRC, DST):
            sql(port, "ALTER TABLE extras ADD PRIMARY KEY(id)")
        rejected("publication coverage", qualify, wal)
        sql(SRC, "ALTER PUBLICATION drill ADD TABLE extras")
        qualify(wal)
        sql(SRC, """INSERT INTO balances(owner_id,cents) VALUES (2,100),(5,200);
                    INSERT INTO extras VALUES(9)""")
        sql(DST, f"""CREATE SUBSCRIPTION receiver CONNECTION
            'host=/work port={SRC} user=restore_admin dbname=postgres connect_timeout=3'
            PUBLICATION drill WITH (copy_data=true, streaming=off)""")
        eventually(lambda: sql(DST, READY).splitlines() == scope, "initial copy timeout")
        gate.require(sql(DST, "SELECT sum(cents) FROM balances") == "300", "initial data")
        disable()
        marker = secrets.token_hex(16)
        # The final INSERT and its source-side WAL floor are sampled *inside*
        # the transaction. The exact row must also be visible after commit.
        floor = int(sql(SRC, f"""
            BEGIN;
            UPDATE balances SET cents=150 WHERE owner_id=2;
            DELETE FROM balances WHERE owner_id=5;
            INSERT INTO balances(owner_id,cents) SELECT 5,g FROM generate_series(1,4096) g;
            INSERT INTO barrier VALUES ('{marker}');
            SELECT (pg_current_wal_insert_lsn()-'0/0'::pg_lsn)::bigint;
            COMMIT"""))
        lag = int(sql(DST, ORIGIN))
        observed = sql(DST, "SELECT mark FROM barrier")
        gate.require(not observed and lag < floor, "no delay injected")
        rejected("barrier missing", gate.applied, scope, scope, marker, observed, floor, lag)
        held = int(sql(SRC, "SELECT (pg_current_wal_insert_lsn()-restart_lsn)::bigint"+SLOT))
        free = shutil.disk_usage(work).free
        rejected("slot backlog", gate.budget, held, free, maximum=65536, reserve=1 << 30)
        rejected("disk reserve", gate.budget, held, free, maximum=64 << 20, reserve=free)
        gate.budget(held, free, maximum=64 << 20, reserve=1 << 30)
        sql(DST, "ALTER SUBSCRIPTION receiver ENABLE")
        eventually(lambda: sql(DST, "SELECT mark FROM barrier") == marker
                   and int(sql(DST, ORIGIN)) >= floor, "barrier timeout")
        ready = sql(DST, READY).splitlines()
        observed = sql(DST, "SELECT mark FROM barrier")
        progress = int(sql(DST, ORIGIN))
        rejected("apply lag", gate.applied, scope, ready, marker, observed, floor, lag)
        rejected("initial copy incomplete", gate.applied, scope, ready[:-1],
                 marker, observed, floor, progress)
        gate.applied(scope, ready, marker, observed, floor, progress)
        disable()
        seqs = sql(SRC, "SELECT 'public.'||sequencename FROM pg_sequences WHERE "
                   "schemaname='public' AND increment_by=1 AND NOT cycle").splitlines()
        original = sequence(SRC)
        source = contents(SRC)

        def verify():
            gate.reconciled(scope, source, contents(DST), seqs, original, sequence(DST),
                            stopped=sql(DST, STOPPED) == "t")

        rejected("sequence collision", verify)
        last, called, _ = original[seqs[0]]
        gate.require(called, "source sequence idle")
        sql(DST, f"SELECT setval('balances_id_seq',{last},true)")
        sql(DST, "UPDATE balances SET cents=151 WHERE id=1")
        rejected("table mismatch", verify)
        sql(DST, "UPDATE balances SET cents=150 WHERE id=1")
        verify()
        sql(DST, "DROP SUBSCRIPTION receiver")
        gate.require(sql(SRC,"SELECT count(*) FROM pg_replication_slots") == "0", "retained slot")
        next_id = int(sql(DST, "INSERT INTO balances(owner_id,cents) VALUES(2,10) RETURNING id"))
        gate.require(next_id == last+1, "sequence did not advance")
    gate.require(not list(work.glob(".s.PGSQL.*")), "socket not removed")
    print(json.dumps(dict(domain="oc-v5-logical-lab/v1", canCutover=False, rejected=blocked,
                          tables=len(scope), retainedBytes=held, barrierLsn=floor, appliedLsn=progress,
                          nextId=next_id, remainingSlots=0)))


def main():
    from restore_lab import sandbox
    gate.require(os.geteuid() == 0 and len(sys.argv) == 1, "run as root without arguments")
    with tempfile.TemporaryDirectory(prefix="oc-logical-", dir="/var/tmp") as tmp:
        root = Path(tmp)
        work, objects = root/"work", root/"objects"
        work.mkdir(mode=0o700)
        objects.mkdir(mode=0o700)
        argv = sandbox(work, objects)[:-4]
        for file in (Path(__file__).resolve(), Path(gate.__file__).resolve()):
            argv += ["--ro-bind", str(file), "/"+file.name]
        argv += ["--", "/usr/bin/python3", "-IB", "-c",
                 "import sys; sys.path.insert(0,'/'); import test_logical_catchup as t; t.exercise()"]
        result = sp.run(argv, check=True, stdin=sp.DEVNULL, stdout=sp.PIPE,
                        env=ENV, cwd="/", timeout=150)
    gate.require(not root.exists(), "lab cleanup")
    print(result.stdout.decode().strip())


if __name__ == "__main__":
    main()
