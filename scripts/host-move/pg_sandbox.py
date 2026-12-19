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


def settlement_outcomes():
    # Only the isolated restored PG, never an ambient connection. Inputs go
    # through stdin, not argv, and only a fixed disposition per file comes out.
    raw = Path("/pending.json").read_bytes()
    require(len(raw) <= (32 << 20))
    requests = json.loads(raw)
    require(isinstance(requests, list) and len(requests) <= 4096)
    if not requests:
        return []
    sql = """
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path=pg_catalog;
SET LOCAL row_security=off;
SET LOCAL statement_timeout='90s';
WITH expected AS (
  SELECT x, pos FROM jsonb_array_elements(
    convert_from(decode('PAYLOAD_HEX','hex'),'UTF8')::jsonb) WITH ORDINALITY AS e(x,pos)
), joined AS (
  SELECT x,pos,u.*,count(u.id) OVER (PARTITION BY pos) AS hits,
         row_number() OVER (PARTITION BY pos ORDER BY u.id) AS candidate
    FROM expected LEFT JOIN public.usage_records u ON u.request_id=x->>'billingId'
)
SELECT CASE
  WHEN hits=0 THEN x->>'phase'
  WHEN hits<>1 OR x->>'phase'<>'ready' THEN 'conflict'
  WHEN jsonb_build_array(user_id::text,account_id::text,api_key_id::text,model,mode,
           session_id,turn_key,parent_turn_key,parent_session_id,delegate_agent_id,
           status,cost_credits::text,price_snapshot,
           jsonb_build_array(input_tokens,output_tokens,cache_read_tokens,cache_write_tokens))
       IS DISTINCT FROM jsonb_build_array(x->>'userId',x->>'accountId',x->>'apiKeyId',
           x->>'modelId',x->>'mode',x->>'sessionId',x->>'turnKey',x->>'parentTurnKey',
           x->>'parentSessionId',x->>'delegateAgentId',x->>'status',x->>'cost',
           (x->>'snapshot')::jsonb,x->'tokens') THEN 'conflict'
  WHEN cost_credits=0 AND ledger_id IS NULL AND debits.n=0 THEN 'matched'
  WHEN status='success' AND cost_credits>0 AND debits.valid AND debits.total=cost_credits
       AND debits.n=debits.buckets AND ledger_id=debits.primary_id THEN 'matched'
  ELSE 'conflict' END
FROM joined j CROSS JOIN LATERAL (
  SELECT count(*) AS n, count(DISTINCT l.bucket) AS buckets, -sum(l.delta) AS total,
    bool_and((l.user_id=j.user_id AND l.delta<0 AND l.reason='chat' AND
       ((l.bucket IN ('wallet','period') AND l.org_id IS NULL) OR
        (l.bucket IN ('org_wallet','org_period') AND j.org_id IS NOT NULL AND l.org_id=j.org_id)))
       IS TRUE) AS valid,
    (array_agg(l.id ORDER BY CASE l.bucket WHEN 'wallet' THEN 1 WHEN 'period' THEN 2
       WHEN 'org_wallet' THEN 3 WHEN 'org_period' THEN 4 END))[1] AS primary_id
  FROM public.credit_ledger l WHERE l.ref_type='usage_record' AND l.ref_id::text=j.id::text
) debits WHERE j.candidate=1 ORDER BY pos;
COMMIT;
"""
    payload = json.dumps(requests, ensure_ascii=False, separators=(",", ":")).encode().hex()
    proc = sp.run([PG+"psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", "-d", DB],
                  input=sql.replace("PAYLOAD_HEX", payload).encode(), stdout=sp.PIPE,
                  stderr=sp.DEVNULL, timeout=100, check=True)
    outcomes = proc.stdout.decode("ascii").splitlines()
    require(len(outcomes) == len(requests))
    return outcomes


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
    drain = runpy.run_path("/drain_proof.py")["collect"](query, proof["contentSha256"])
    return {"drain": drain, "settlements": settlement_outcomes(), "rows": proof["rows"], "scope": proof["scope"], "contentSha256": proof["contentSha256"],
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
