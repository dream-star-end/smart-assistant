"""PostgreSQL adapter for an *offline, dedicated* restored cluster. No schema installation."""
import json
from pathlib import Path
import re
import stat
import subprocess as sp
import tempfile
import self_node
from drain_proof import FENCE
from ledger_policy import RESTRICTED

from snapshot import Refused, canonical, check, digest
from database_proof import locks, proof_queries, read_proof

PSQL = "/usr/lib/postgresql/16/bin/psql"
# Same pair as V3Supervisor/namingAndLocks.ts (uid | 0 is signed int32).
LIFECYCLE = 0x0CB3D001
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "PGCONNECT_TIMEOUT": "5",
       "PGCLIENTENCODING": "UTF8", "PGOPTIONS": "-c search_path=pg_catalog"}

IDENTITY = """
SELECT jsonb_build_object(
 'system', (SELECT system_identifier::text FROM pg_control_system()),
 'database', current_database(), 'oid', (SELECT oid::text FROM pg_database WHERE datname=current_database()),
 'directory', current_setting('data_directory'), 'socket', current_setting('unix_socket_directories'),
 'port', current_setting('port'), 'user', current_user,
 'major', current_setting('server_version_num')::integer / 10000,
 'local', inet_server_addr() IS NULL AND current_setting('listen_addresses') = '',
 'isolated', NOT EXISTS(SELECT 1 FROM pg_database WHERE NOT datistemplate
                        AND datname NOT IN ('postgres',current_database())),
 'durable', current_setting('fsync')='on' AND current_setting('full_page_writes')='on'
            AND NOT pg_is_in_recovery(),
 'now', floor(extract(epoch FROM clock_timestamp()))::bigint)
"""

# Require an exact, unambiguous installed roster. An incomplete first
# provision, live old container or pending deletion requires reconciliation.
OWNERS = """
WITH latest AS (
 SELECT DISTINCT ON (ac.user_id) ac.user_id, ac.id, ac.host_uuid, ac.container_internal_id,
        ac.updated_at, ac.state, u.deleted_at, u.status
 FROM public.agent_containers ac LEFT JOIN public.users u ON u.id=ac.user_id
 WHERE ac.runtime_channel='v5' AND ac.runtime_kind='docker'
 ORDER BY ac.user_id, (ac.container_internal_id IS NOT NULL) DESC, ac.id DESC
)
SELECT coalesce(jsonb_agg(jsonb_build_object(
  'uid',user_id,'row',id,'host',host_uuid::text,
  'stamp', (extract(epoch FROM updated_at)*1000000)::bigint,
  'eligible', state='vanished' AND nullif(container_internal_id,'') IS NOT NULL
              AND status IN ('active','banned') AND deleted_at IS NULL)
  ORDER BY user_id), '[]'::jsonb)
FROM latest WHERE (status='deleted' AND deleted_at IS NOT NULL) IS NOT TRUE
"""

# The lock sequence deliberately refuses contention instead of waiting
# for an in-flight user provision. No filesystem/Docker work inside the tx.
LOCKS = f"""
LOCK TABLE public.v5_move_batches, public.v5_move_bindings IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.agent_containers, public.users, public.compute_hosts IN SHARE MODE;
DO $lock$
DECLARE u bigint;
BEGIN
 FOR u IN SELECT DISTINCT user_id FROM public.agent_containers
           WHERE runtime_channel='v5' AND runtime_kind='docker' ORDER BY user_id LOOP
   IF NOT pg_try_advisory_xact_lock({LIFECYCLE}, (((u+2147483648) % 4294967296)-2147483648)::integer)
      THEN RAISE EXCEPTION 'lifecycle_busy'; END IF;
 END LOOP;
END $lock$;
"""


def pg(socket, database, user, sql, *, write=False, proof=None, admitted=None, gate=""):
    check(re.fullmatch(r"oc_move_[0-9a-f]{16}", database) and user in ("postgres", "restore_admin"),
          "invalid offline database")
    cmd = private_client(socket, database, user)
    return transaction(cmd, socket, sql, write=write, proof=proof, admitted=admitted, gate=gate)


def private_client(socket, database, user):
    check((database in ("postgres", "openclaude_v5_selfhost") or
           re.fullmatch(r"oc_move_[0-9a-f]{16}", database)) and user in ("postgres", "restore_admin"),
          "invalid publication endpoint")
    check(socket.resolve() == socket and socket.is_dir()
          and re.fullmatch(r"/[A-Za-z0-9._/-]+", str(socket)) and str(socket) not in
          ("/", "/run", "/run/postgresql", "/var/run/postgresql", "/tmp"), "invalid private socket")
    st = socket.stat()
    check(not st.st_mode & 0o077 and stat.S_ISSOCK((socket / ".s.PGSQL.53218").lstat().st_mode),
          "private offline socket required")
    return [PSQL, "-XqAtw", "-h", str(socket), "-p", "53218", "-d", database,
            "-U", user, "-v", "ON_ERROR_STOP=1"]


def transaction(cmd, socket, sql, *, write=False, proof=None, admitted=None, gate=""):
    header = ("BEGIN; SET LOCAL synchronous_commit=on;" if write else
              "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;")
    script = header + """
SET LOCAL search_path=pg_catalog;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='30s';
SET LOCAL idle_in_transaction_session_timeout='10s';
""" + sql + "\nCOMMIT;\n"
    if proof is not None:
        fenced_commit(cmd, header, sql, proof, socket, admitted, gate)
        return []
    proc = sp.run(cmd, input=script.encode(), env=ENV, stdout=sp.PIPE, stderr=sp.PIPE, timeout=50)
    ensure_success(proc.returncode, proc.stderr)
    check(len(proc.stdout) <= 16 << 20, "database report too large")
    return [json.loads(line) for line in proc.stdout.splitlines() if line]


def ensure_success(code, err):
    if code:
        # Never forward SQL, PG exception details, a command line with data,
        # or anything echoed by an untrusted restore to the operator log.
        for tag in ("authority_replay", "lifecycle_busy", "roster_drift", "expired_approval",
                    "cluster_drift", "host_drift", "active_writer", "baseline_drift", "work_not_drained"):
            check(tag.encode() not in err, tag)
        check(False, "offline PostgreSQL refused operation; read status before retry")


def fenced_commit(cmd, header, sql, proof, socket, admitted, gate):
    # Hold the application lifecycle/table locks across the actual restored
    # row/sequence scan. Do not send the commit command until all ordered
    # fingerprints have reached Python and matched the approved readback.
    # No external RPC, Docker, or human interaction while these locks are held.
    marker = b"move-proof-complete\n"
    excluded = digest(canonical(admitted[0])) if admitted is not None else None
    prelude = (header + "SET LOCAL search_path=pg_catalog; SET LOCAL lock_timeout='2s';"
               "SET LOCAL statement_timeout='90s'; SET LOCAL idle_in_transaction_session_timeout='15s';"
               + LOCKS + gate + locks() + FENCE + proof_queries(admitted=excluded)
               + "SELECT 'move-proof-complete';\n")
    # A server error may contain a long CONTEXT line. Avoid blocking both
    # pipes and never persist or forward raw diagnostics to caller logs.
    with tempfile.TemporaryFile(dir=socket) as errors, sp.Popen(
            cmd, env=ENV, stdin=sp.PIPE, stdout=sp.PIPE, stderr=errors) as proc:
        def completed():
            errors.seek(0)
            ensure_success(proc.returncode, errors.read(4096))
        try:
            proc.stdin.write(prelude.encode())
            proc.stdin.flush()
            try:
                result = read_proof(proc.stdout, marker)
            except (ValueError, BrokenPipeError):
                proc.stdin.close()
                proc.wait(timeout=10)
                completed()
                raise Refused("invalid locked PG proof") from None
            check(result["contentSha256"] == proof, "restored database content changed")
            if admitted is not None:
                # Only the current receipt was omitted from the original-image
                # hash. Re-read that exact delta inside these same ledger locks.
                grant, batch = admitted
                proc.stdin.write((receipt_sql(grant)+"SELECT 'receipt-end';\n").encode())
                proc.stdin.flush()
                info = json.loads(proc.stdout.readline(65536))
                check(info.pop("now") and info == grant["cluster"], "wrong receipt cluster")
                row = proc.stdout.readline(16 << 20)
                check(row.endswith(b"\n") and row.startswith(b"{"), "missing locked admission")
                checked = validate_receipt([json.loads(row)], grant, batch)
                check(checked["latest"] and proc.stdout.readline(64) == b"receipt-end\n",
                      "stale or duplicate admission")
            proc.stdin.write((sql + "\nCOMMIT;\n").encode())
            proc.stdin.close()
            proc.wait(timeout=50)
            completed()
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()


def literal(value):
    # Only generated hex can reach the SQL grammar; no psql variable
    # substitution, interpolation of names, dynamic functions or shell hooks.
    return "convert_from(decode('" + canonical(value).hex() + "','hex'),'UTF8')::jsonb"


def identity(socket, database, user, record):
    now = record.pop("now")
    check(record["database"] == database and record["user"] == user
          and record["socket"] == str(socket) and record["port"] == "53218"
          and record["major"] == 16 and record["local"] and record["isolated"] and record["durable"]
          and Path(record["directory"]).resolve() == socket / "db"
          and re.fullmatch(r"[1-9][0-9]+", record["system"])
          and re.fullmatch(r"[1-9][0-9]+", record["oid"]), "unqualified restored cluster")
    return record, now


def hosts_sql(batch):
    if self_node.single(batch):
        return self_node_sql(batch)
    hosts = literal([batch["sourceHost"], batch["targetHost"]])
    return f"""
SELECT ((SELECT count(*) FROM public.compute_hosts
         WHERE id::text IN (SELECT jsonb_array_elements_text({hosts})))=2
    AND EXISTS(SELECT 1 FROM public.compute_hosts WHERE id::text=({hosts}->>0)
               AND status IN ('broken','quarantined','draining'))
    AND EXISTS(SELECT 1 FROM public.compute_hosts WHERE id::text=({hosts}->>1)
               AND status IN ('bootstrapping','quarantined')))
"""


QUIET = """
SELECT NOT EXISTS(SELECT 1 FROM public.agent_containers
                  WHERE runtime_channel='v5' AND runtime_kind='docker' AND state <> 'vanished')
  AND NOT EXISTS(SELECT 1 FROM pg_stat_activity
                  WHERE datname=current_database() AND pid<>pg_backend_pid()
                  AND backend_type='client backend')
  AND NOT EXISTS(SELECT 1 FROM pg_prepared_xacts WHERE database=current_database())
  AND NOT EXISTS(SELECT 1 FROM pg_subscription WHERE subenabled)
"""


def self_node_sql(batch):
    # Only the inert, independently admitted single-host profile. For a
    # reverse or later move the physical chain must continue at its last tip.
    scope = literal({k: batch[k] for k in ("logicalSelf", "instance", "epoch", "source", "sourceHost")})
    return f"""
SELECT ({RESTRICTED}) AND ({self_node.SELF_SQL}) IS NOT DISTINCT FROM ({scope}->>'logicalSelf')
  AND NOT EXISTS(
      SELECT FROM (SELECT * FROM public.v5_move_batches
                    WHERE epoch<({scope}->>'epoch')::bigint ORDER BY epoch DESC LIMIT 1) prev
      WHERE prev.instance_sha256 IS DISTINCT FROM ({scope}->>'instance')
         OR prev.target_host::text IS DISTINCT FROM ({scope}->>'sourceHost')
         OR prev.approval->>'target' IS DISTINCT FROM ({scope}->>'source')
         OR prev.approval->>'logicalSelf' IS DISTINCT FROM ({scope}->>'logicalSelf')
         OR prev.approval->>'domain' IS DISTINCT FROM '{self_node.ADMISSION}')
"""


def prepare(socket, database, user, batch):
    info, owners, quiet, hosts = pg(socket, database, user,
                                    ";\n".join([IDENTITY, OWNERS, "SELECT to_jsonb(("+QUIET+"))",
                                                  "SELECT to_jsonb(("+hosts_sql(batch)+"))"])+";")
    cluster, now = identity(socket, database, user, info)
    check(hosts and quiet, "unfenced host or active writer")
    check(now < batch["expires"], "expired batch")
    check(owners and [x["uid"] for x in owners] == sorted(int(k) for k in batch["users"])
          and all(o["eligible"] is True and o["host"] == self_node.owner(batch)
                  and type(o["stamp"]) is int and o["row"] > 0 for o in owners),
          "wrong restored owner history")
    return cluster, owners


def consume(socket, database, user, batch, approval, owners):
    # An independent authority has signed approval, including cluster,
    # checkout, owner digest and expiry. Re-check every mutable constraint
    # inside the actual write transaction. No renewal on an unknown result.
    check(digest(canonical(owners)) == approval["ownersSha256"]
          and digest(canonical(batch)+b"\n") == approval["batchSha256"], "incorrect admission")
    if self_node.single(batch):
        check(approval["domain"] == self_node.ADMISSION and self_node.mapping(approval) == self_node.mapping(batch)
              and all(o["host"] == batch["logicalSelf"] for o in owners), "wrong node authorization")
    values = []
    for o in owners:
        uid = str(o["uid"])
        binding = batch["users"][uid]
        values.append({"uid": int(uid), "row": o["row"], "stamp": o["stamp"],
                       "credential": binding["credentialSha256"],
                       "physical": binding["physical"], "contents": binding["contents"]})
    expected = literal(approval["cluster"])
    header = literal({**approval, "receipt": digest(canonical(approval))})
    # pg_stat_activity may return a snapshot: first and only observation
    # for this backend in this transaction, after table and lifecycle locks.
    sql = f"""
{self_node.topology_locks(batch)}
DO $consume$
DECLARE h jsonb := {header}; prior bigint; qty bigint;
BEGIN
 IF (({IDENTITY}) - 'now') IS DISTINCT FROM {expected} THEN RAISE EXCEPTION 'cluster_drift'; END IF;
 IF NOT ({QUIET}) THEN RAISE EXCEPTION 'active_writer'; END IF;
 IF NOT ({hosts_sql(batch)}) THEN RAISE EXCEPTION 'host_drift'; END IF;
 IF ({OWNERS}) IS DISTINCT FROM {literal(owners)} THEN RAISE EXCEPTION 'roster_drift'; END IF;
 SELECT max(epoch) INTO prior FROM public.v5_move_batches;
 IF prior IS NOT NULL AND (prior >= (h->>'epoch')::bigint OR EXISTS(
    SELECT 1 FROM public.v5_move_batches WHERE instance_sha256<>h->>'instance'
        OR job_sha256=h->>'job' OR manifest_sha256=h->>'manifestSha256'
        OR batch_sha256=h->>'batchSha256'))
    THEN RAISE EXCEPTION 'authority_replay'; END IF;
 IF clock_timestamp() >= to_timestamp((h->>'expires')::bigint)
    THEN RAISE EXCEPTION 'expired_approval'; END IF;
 INSERT INTO public.v5_move_batches
   (receipt_sha256, instance_sha256, epoch, job_sha256, source_host, target_host,
    manifest_sha256, batch_sha256, approval, user_count)
 VALUES(h->>'receipt',h->>'instance',(h->>'epoch')::bigint,h->>'job',
        (h->>'sourceHost')::uuid,(h->>'targetHost')::uuid,h->>'manifestSha256',
        h->>'batchSha256',h-'receipt',(h->>'users')::integer);
 INSERT INTO public.v5_move_bindings
   (receipt_sha256, user_id, prior_container_row, prior_observed_us,
    credential_sha256, physical, contents)
 SELECT h->>'receipt', (r->>'uid')::bigint, (r->>'row')::bigint, (r->>'stamp')::bigint,
        r->>'credential', r->'physical', r->'contents'
   FROM jsonb_array_elements({literal(values)}) AS e(r);
 GET DIAGNOSTICS qty = ROW_COUNT;
 IF qty <> (h->>'users')::integer THEN RAISE EXCEPTION 'baseline_drift'; END IF;
 IF clock_timestamp() >= to_timestamp((h->>'expires')::bigint)
    THEN RAISE EXCEPTION 'expired_approval'; END IF;
END $consume$;
"""
    # The broader digest includes both compute_hosts and the ledger. Reject
    # known replays and wrong endpoints explicitly before a long scan. Keep
    # the final transaction checks as well (including quietness and expiry).
    gate = f"""
DO $early$
BEGIN
 IF EXISTS(SELECT FROM public.v5_move_batches WHERE receipt_sha256='{digest(canonical(approval))}')
    THEN RAISE EXCEPTION 'authority_replay'; END IF;
 IF NOT ({hosts_sql(batch)}) THEN RAISE EXCEPTION 'host_drift'; END IF;
END $early$;
"""
    pg(socket, database, user, sql, write=True, proof=approval["contentSha256"], gate=gate)


def readback(socket, database, user, approval, batch):
    result = pg(socket, database, user, receipt_sql(approval))
    cluster, _ = identity(socket, database, user, result[0])
    check(cluster == approval["cluster"], "wrong receipt cluster")
    return validate_receipt(result[1:], approval, batch)


def receipt_sql(approval):
    receipt = digest(canonical(approval))
    return IDENTITY + f""";
SELECT jsonb_build_object(
 'last', b.epoch=(SELECT max(epoch) FROM public.v5_move_batches),
 'approval',b.approval, 'instance',b.instance_sha256, 'job',b.job_sha256, 'epoch',b.epoch,
 'manifest',b.manifest_sha256, 'batch',b.batch_sha256, 'source',b.source_host::text,
 'target',b.target_host::text, 'count',b.user_count,
 'rows', (SELECT jsonb_agg(jsonb_build_object('uid',u.user_id,'row',u.prior_container_row,
      'stamp',u.prior_observed_us,'credential',u.credential_sha256,
      'physical',u.physical,'contents',u.contents) ORDER BY u.user_id)
    FROM public.v5_move_bindings u WHERE u.receipt_sha256=b.receipt_sha256))
FROM public.v5_move_batches b WHERE b.receipt_sha256='{receipt}';
"""


def validate_receipt(rows, approval, batch):
    receipt = digest(canonical(approval))
    if not rows:
        return {"consumed": False, "canCutover": False}
    check(len(rows) == 1, "duplicate receipt")
    b = rows[0]
    check(b["approval"] == approval and b["instance"] == approval["instance"]
          and b["job"] == approval["job"] and b["epoch"] == approval["epoch"]
          and b["source"] == approval["sourceHost"] and b["target"] == approval["targetHost"]
          and b["manifest"] == approval["manifestSha256"] and b["batch"] == approval["batchSha256"]
          and b["count"] == approval["users"] == len(b["rows"]) == len(batch["users"]),
          "incomplete batch")
    previous = []
    for row in b["rows"]:
        item = batch["users"][str(row["uid"])]
        check(row["physical"] == item["physical"] and row["contents"] == item["contents"]
              and row["credential"] == item["credentialSha256"], "changed baseline")
        previous.append({"uid": row["uid"], "row": row["row"], "stamp": row["stamp"],
                         "host": self_node.owner(batch), "eligible": True})
    check(digest(canonical(previous)) == approval["ownersSha256"], "history drift")
    return {"receiptSha256": receipt, "consumed": True, "latest": b["last"],
            "epoch": b["epoch"], "users": b["count"], "canCutover": False}
