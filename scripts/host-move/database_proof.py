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


DOMAIN = "oc-v5-pg-relations/v2"
# pg_* namespaces are reserved by PG. Temporary tables are not persistent.
RELATIONS = """
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
    AND c.relpersistence IN ('p','u')
"""


def locks():
    # Same order in both target transactions; never executed on the source.
    # \gexec executes server-formatted SQL, NOT generated psql commands.
    return r"""
SELECT format('LOCK TABLE ONLY %I.%I IN SHARE MODE NOWAIT',n.nspname,c.relname)
""" + RELATIONS + r""" AND c.relkind IN ('r','p') ORDER BY c.oid
\gexec
"""


def proof_queries(*, admitted=None):
    """One frame per relation, including empty leaves. No raw names or values."""
    require(admitted is None or re.fullmatch("[0-9a-f]{64}", admitted))
    names = ",".join("'" + name + "'" for name in TABLES)
    # Only during publication: compare against the pre-admission image. The
    # exact new receipt and its bindings are independently validated under lock.
    omit = "''"
    if admitted is not None:
        omit = f"""CASE WHEN n.nspname='public' AND c.relname IN
          ('v5_move_batches','v5_move_bindings') THEN
          format(' WHERE t.receipt_sha256 IS DISTINCT FROM %L','{admitted}') ELSE '' END"""
    return rf"""SET LOCAL search_path=pg_catalog;
SET LOCAL row_security=off;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL datestyle='ISO, YMD';
SET LOCAL intervalstyle='postgres';
SET LOCAL extra_float_digits=3;
SET LOCAL bytea_output='hex';
SELECT current_setting('server_version_num')::int / 10000;
SELECT pg_database_size(current_database());
SELECT 'supported' WHERE
  NOT EXISTS(SELECT 1 {RELATIONS} AND c.relkind IN ('f','m'))
  AND NOT EXISTS(SELECT FROM pg_largeobject_metadata)
  AND (SELECT count(*) {RELATIONS} AND c.relkind IN ('r','p') AND NOT c.relispartition
       AND n.nspname='public' AND c.relname IN ({names}))={len(TABLES)};
COPY (SELECT ':extension:' || encode(sha256(convert_to(json_build_array(
       e.extname,e.extversion,n.nspname)::text,'UTF8')),'hex')
       FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
       ORDER BY e.extname COLLATE "C") TO STDOUT;
COPY (SELECT ':definition:'||encode(sha256(convert_to(json_build_array(
   n.nspname,c.relname,
   (SELECT json_agg(json_build_array(k.conname,pg_get_constraintdef(k.oid))
       ORDER BY k.conname COLLATE "C") FROM pg_constraint k WHERE k.conrelid=c.oid),
   (SELECT json_agg(pg_get_indexdef(x.indexrelid) ORDER BY pg_get_indexdef(x.indexrelid) COLLATE "C")
       FROM pg_index x WHERE x.indrelid=c.oid))::text,'UTF8')),'hex')
   {RELATIONS} AND c.relkind IN ('r','p')
   ORDER BY n.nspname COLLATE "C",c.relname COLLATE "C") TO STDOUT;
WITH selected AS (
 SELECT c.oid AS id, n.nspname AS ns,c.relname AS name,c.relkind AS kind,c.relispartition AS part,
   CASE WHEN c.relispartition THEN pg_partition_root(c.oid) ELSE c.oid END AS root,
   {omit} AS suffix,
   encode(sha256(convert_to(json_build_array(
    n.nspname,c.relname,c.relkind,c.relpersistence,c.relispartition,
    pg_get_expr(c.relpartbound,c.oid),pg_get_partkeydef(c.oid),
    (SELECT json_agg(i.inhparent::regclass::text ORDER BY i.inhseqno)
       FROM pg_inherits i WHERE i.inhrelid=c.oid),
    (SELECT json_agg(json_build_array(a.attname,format_type(a.atttypid,a.atttypmod),
       a.attnotnull,a.attidentity,a.attgenerated,a.attcollation::regcollation::text,
       pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
       WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),
    (SELECT json_agg(json_build_array(s.seqtypid::regtype::text,s.seqstart,s.seqincrement,
       s.seqmax,s.seqmin,s.seqcache,s.seqcycle))
       FROM pg_sequence s WHERE s.seqrelid=c.oid),
    (SELECT json_agg(json_build_array(k.conname,k.contype,k.convalidated,k.condeferrable,
        k.condeferred,k.connoinherit,k.confupdtype,k.confdeltype,k.confmatchtype,
        k.confrelid::regclass::text,
        ARRAY(SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY v(num,pos)
              LEFT JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=v.num ORDER BY pos),
        ARRAY(SELECT a.attname FROM unnest(k.confkey) WITH ORDINALITY v(num,pos)
              LEFT JOIN pg_attribute a ON a.attrelid=k.confrelid AND a.attnum=v.num ORDER BY pos))
       ORDER BY k.conname COLLATE "C") FROM pg_constraint k WHERE k.conrelid=c.oid),
    (SELECT json_agg(json_build_array(idx.relname,x.indisunique,x.indisprimary,x.indisvalid,
        x.indisready,x.indisexclusion,x.indnkeyatts,x.indpred IS NOT NULL,x.indexprs IS NOT NULL,
        ARRAY(SELECT a.attname FROM unnest(x.indkey) WITH ORDINALITY v(num,pos)
              LEFT JOIN pg_attribute a ON a.attrelid=x.indrelid AND a.attnum=v.num ORDER BY pos))
        ORDER BY idx.relname COLLATE "C")
       FROM pg_index x JOIN pg_class idx ON idx.oid=x.indexrelid WHERE x.indrelid=c.oid)
    )::text,'UTF8')),'hex') AS fingerprint
 {RELATIONS} AND c.relkind IN ('r','p','S')
)
SELECT format('SELECT %L',':'||s.kind::text||':'||s.part::int||':'||
    CASE WHEN r.relnamespace='public'::regnamespace AND r.relname IN ({names})
         THEN r.relname::text ELSE '-' END||':'||s.fingerprint),
    CASE WHEN s.kind='S' THEN
      format('COPY (SELECT encode(sha256(convert_to(json_build_array(last_value,is_called)::text,
        ''UTF8'')),''hex'') FROM %I.%I) TO STDOUT',s.ns,s.name)
    WHEN s.kind='r' THEN
      format('COPY (SELECT encode(sha256(convert_to(row_to_json(t.*)::text,''UTF8'')),''hex'')
        COLLATE "C" FROM ONLY %I.%I AS t%s ORDER BY 1) TO STDOUT',s.ns,s.name,s.suffix)
    END
  FROM selected s JOIN pg_class r ON r.oid=s.root
  ORDER BY s.ns COLLATE "C",s.name COLLATE "C"
\gexec
SELECT ':end';
"""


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


def valid_scope(scope, rows):
    fields = ("tables", "partitions", "records", "sequences", "extensions")
    return (isinstance(scope, dict) and set(scope) == {"domain", *fields}
            and scope["domain"] == DOMAIN and all(type(scope[k]) is int and scope[k] >= 0 for k in fields)
            and scope["tables"] >= len(TABLES) + scope["partitions"]
            and scope["sequences"] == rows["sequences"]
            and scope["records"] >= sum(rows[k] for k in TABLES))


def read_proof(stream, marker=None):
    require(int(stream.readline()) == 16)
    size = int(stream.readline())
    require(stream.readline() == b"supported\n")
    rows = dict.fromkeys((*TABLES, "sequences"), 0)
    scope = dict(domain=DOMAIN, tables=0, partitions=0, records=0, sequences=0, extensions=0)
    combined = hashlib.sha256(DOMAIN.encode() + b"\n")
    kind = name = None
    seq_rows = 0
    roots = set()
    definitions = hashlib.sha256()
    definition_count = 0
    for line in stream:
        if re.fullmatch(rb":definition:[a-f0-9]{64}\n", line):
            require(kind is None)
            definitions.update(line)
            definition_count += 1
            continue
        combined.update(line)
        if line.startswith(b":"):
            require(kind != "S" or seq_rows == 1)
            if line == b":end\n":
                break
            if re.fullmatch(rb":extension:[a-f0-9]{64}\n", line):
                require(kind is None)
                scope["extensions"] += 1
                continue
            frame = re.fullmatch(rb":([rpS]):([01]):([a-z_]+|-):[a-f0-9]{64}\n", line)
            require(frame)
            kind, part, name = (v.decode() for v in frame.groups())
            require(name == "-" or name in TABLES)
            if kind == "S":
                require(name == "-" and part == "0")
                scope["sequences"] += 1
                seq_rows = 0
            else:
                scope["tables"] += 1
                scope["partitions"] += int(part)
                if name != "-" and part == "0":
                    require(name not in roots)
                    roots.add(name)
        else:
            require(kind in ("r", "S") and re.fullmatch(rb"[a-f0-9]{64}\n", line))
            if kind == "S":
                rows["sequences"] += 1
                seq_rows += 1
            else:
                scope["records"] += 1
                if name != "-":
                    rows[name] += 1
    else:
        raise ValueError("truncated database proof")
    require(roots == set(TABLES) and valid_scope(scope, rows) and definition_count == scope["tables"])
    require(stream.readline() == (marker or b""))
    content = hashlib.sha256(combined.digest()+definitions.digest()).hexdigest()
    return {"rows": rows, "contentSha256": content, "dataSha256": combined.hexdigest(),
            "sourceContentSha256": content, "scope": scope,
            "pgBytes": size, "pgMajor": 16}


def bind_reference(source, reference):
    # PG16 can re-deparse CHECK and partial-index predicates differently after
    # pg_restore. Never rewrite SQL, infer equivalence, or waive the data check.
    # This produces an unsigned proposal for external review, not authorization.
    require(set(reference) == set(source))
    for k in ("checkpoint", "arch", "pgMajor", "rows", "scope", "dataSha256"):
        require(json.dumps(reference[k], sort_keys=True) == json.dumps(source[k], sort_keys=True))
    for item in (source, reference):
        require(item["sourceContentSha256"] == item["contentSha256"]
                and re.fullmatch("[a-f0-9]{64}", item["contentSha256"]))
    return dict(source, contentSha256=reference["contentSha256"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True)
    parser.add_argument("--checkpoint", required=True)
    parser.add_argument("--reference", type=Path,
                        help="trusted proof from an independently restored, reviewed copy of the same dump")
    args = parser.parse_args()
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,119}", args.checkpoint))
    require(os.uname().machine == "x86_64")
    proposal = dict(collect(args.database), arch="x86_64", checkpoint=args.checkpoint)
    if args.reference:
        require(args.reference.is_file() and args.reference.stat().st_size <= 16384)
        proposal = bind_reference(proposal, json.loads(args.reference.read_bytes()))
    print(json.dumps(proposal))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, TypeError, KeyError, sp.SubprocessError, OSError, RuntimeError):
        print("frozen baseline unavailable", file=sys.stderr)
        sys.exit(1)
