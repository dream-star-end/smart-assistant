"""Generate only disposable test data. No reads from business volumes or the system PG."""
import hashlib
import json
from types import SimpleNamespace
import subprocess as sp

from database_proof import TABLES
from inspect_source import ROLES
from rebind_fixture import DRAIN_FIXTURE, LEDGER
from restore_lab import ENV, sandbox

BLOB = b"synthetic archived conversation"
SHA = hashlib.sha256(BLOB).hexdigest()


def execute(*args, success=True, data=None):
    result = sp.run(args, env=ENV, stdout=sp.PIPE, stderr=sp.PIPE, input=data, timeout=120)
    if result.returncode != (0 if success else 1):
        raise AssertionError(f"{args[0]}: {result.returncode} {result.stdout[:320]} {result.stderr[:300]}")
    return result.stdout


def synthetic_pg(root, swap=False, *, extra_sql=""):
    # The synthetic postmaster itself is disposable, without a network or
    # access to the system cluster. Seed tables have the actual column names
    # used by restore checks, including the filtered user and blob records.
    tables = sorted(set(TABLES) - {"agent_containers", "users", "client_session_turn_tape_records"})
    sql = "".join(f"CREATE TABLE {name}(id BIGSERIAL PRIMARY KEY);" for name in tables)
    sql += f"""
    CREATE TABLE users(id bigint primary key,status text,deleted_at timestamptz,credits bigint);
    INSERT INTO users VALUES (2,'active',null,{300 if swap else 200}),
        (5,'active',null,{200 if swap else 300}),(6,'deleted','2026-01-01T00:00:00Z',0);
    CREATE TABLE compute_hosts(id uuid PRIMARY KEY,status text NOT NULL);
    INSERT INTO compute_hosts VALUES
       ('11111111-1111-1111-1111-111111111111','broken'),
       ('22222222-2222-2222-2222-222222222222','quarantined');
    CREATE TABLE agent_containers(user_id bigint references users(id),
        runtime_channel text,runtime_kind text,container_internal_id text,
        id bigint PRIMARY KEY, host_uuid uuid DEFAULT '11111111-1111-1111-1111-111111111111',
        updated_at timestamptz DEFAULT '2026-12-01T10:00:00Z', state text DEFAULT 'vanished');
    INSERT INTO agent_containers(user_id,runtime_channel,runtime_kind,container_internal_id,id) VALUES
        (2,'v5','docker','new',2),(5,'v5','docker','sleep',5),(6,'v5','docker','forgotten',6);
    CREATE TABLE client_session_turn_tape_records(id bigserial primary key,
        payload_encoding text,visible_payload_encoding text,cold_blob_ref text);
    INSERT INTO client_session_turn_tape_records(payload_encoding,visible_payload_encoding,cold_blob_ref)
        VALUES ('cold_cas','cold_cas','cas://sha256/{SHA}');
    """
    sql += "BEGIN;"+LEDGER+DRAIN_FIXTURE+extra_sql+"COMMIT;"
    seed = """
set -eu
export PATH=/usr/lib/postgresql/16/bin:/usr/bin:/bin
initdb -D /work/db -A trust --encoding=UTF8 --no-locale --username=restore_admin > /dev/null
pg_ctl -D /work/db -l /work/server.log -w -o "-k /work -p 53218 -c listen_addresses='' -c shared_buffers=16MB -c jit=off" start >/dev/null
trap 'pg_ctl -D /work/db -m fast -w stop >/dev/null' EXIT
psql -Xq -v ON_ERROR_STOP=1 -d postgres >/dev/null
python3 -IB /database_proof.py --database postgres --checkpoint offline-test-1 > /work/proof.json
pg_dump -Fc -d postgres
"""
    work = root / ("swapped" if swap else "fixture")
    work.mkdir()
    argv = sandbox(work, root / "frozen/objects")
    data = execute(*argv[:-3], "/bin/sh", "-c", seed, data=sql.encode())
    return data, json.loads((work / "proof.json").read_bytes())


def generate(root):
    if any(root.iterdir()):
        raise ValueError("empty synthetic lab required")
    lab = SimpleNamespace(root=root)
    lab.base = base = root / "frozen"
    lab.dest = root / "sealed"
    for folder in (lab.base, lab.dest):
        folder.mkdir(mode=0o700)
    for part in ("host", "objects", "handoff", "release"):
        (base / part).mkdir()
        if part != "objects":
            (base / part / "fixture").write_text(part)
    for uid in (2, 5):
        for role in ROLES:
            volume = base / "volumes" / str(uid) / role
            volume.mkdir(parents=True)
            (volume / "data-file").write_text(f"{uid}-{role}")
    (base / "host/cursor-external-api-outbox").mkdir()
    lab.cas = base / "objects" / SHA[:2] / SHA
    lab.cas.parent.mkdir()
    lab.cas.write_bytes(BLOB)
    for key in ("issuer", "publisher", "wrong"):
        execute("openssl", "genpkey", "-algorithm", "Ed25519", "-out", root / key)
        execute("openssl", "pkey", "-in", root / key, "-pubout", "-out", root / (key + ".pub"))
    dump, lab.proof = synthetic_pg(root)
    lab.rows = lab.proof["rows"]
    (base / "db.dump").write_bytes(dump)
    return lab
