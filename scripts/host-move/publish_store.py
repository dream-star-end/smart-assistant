"""Private PG16 publication. No application connection, owner rewrite, login or service start."""
from pathlib import Path
import re

from rebind_store import (IDENTITY, OWNERS, QUIET, hosts_sql, identity, literal, pg,
                          private_client, receipt_sql, transaction, validate_receipt)
from snapshot import canonical, check, digest

FINAL = "openclaude_v5_selfhost"

# Reject a restore retaining the original ACLs or a proxy role which can SET ROLE.
# has_table_privilege does not cover column-level DML. Keep an inert NOLOGIN
# principal and a dedicated trusted ledger owner; never try to fix foreign grants.
RESTRICTED = """
SELECT EXISTS (
  SELECT FROM pg_roles a WHERE a.rolname='oc_v5_selfhost'
    AND NOT (a.rolcanlogin OR a.rolsuper OR a.rolcreaterole OR a.rolcreatedb
             OR a.rolreplication OR a.rolbypassrls)
    AND NOT EXISTS(SELECT FROM pg_auth_members WHERE member=a.oid OR roleid=a.oid)
    AND NOT EXISTS(SELECT FROM pg_database WHERE datdba=a.oid)
    AND has_function_privilege(a.oid,'pg_catalog.pg_control_system()','EXECUTE')
    AND has_schema_privilege(a.oid,'public','USAGE')
    AND has_table_privilege(a.oid,'public.compute_hosts','SELECT')
    AND (SELECT count(*)=2 FROM pg_class c WHERE c.relnamespace='public'::regnamespace
      AND c.relname IN ('v5_move_bindings','v5_move_batches') AND c.relkind='r'
      AND NOT c.relrowsecurity AND NOT c.relispartition AND c.relpersistence='p'
      AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
      AND NOT has_table_privilege(a.oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(a.oid,c.oid,'INSERT,UPDATE,REFERENCES')
      AND NOT has_table_privilege(a.oid,c.oid,'SELECT WITH GRANT OPTION')
      AND NOT has_any_column_privilege(a.oid,c.oid,'SELECT WITH GRANT OPTION')
      AND NOT EXISTS (SELECT FROM aclexplode(c.relacl) x
                      WHERE x.grantee<>c.relowner AND (x.grantee<>a.oid OR x.privilege_type<>'SELECT'))
      AND NOT EXISTS (SELECT FROM pg_attribute t WHERE t.attrelid=c.oid AND t.attacl IS NOT NULL))
)
"""
READABLE = """
SELECT has_table_privilege('oc_v5_selfhost','public.v5_move_batches','SELECT')
   AND has_table_privilege('oc_v5_selfhost','public.v5_move_bindings','SELECT')
"""

# The maintenance connection is always to postgres, never to the database
# being renamed. Require one client and exactly the signed non-template DB.
# OID, private paths and system ID are checked again AFTER the actual rename
# before COMMIT (PG holds the database lock through the transaction).
def maintenance(cluster):
    return f"""
SELECT jsonb_build_object(
 'system', (SELECT system_identifier::text FROM pg_control_system()),
 'database', d.datname, 'oid', d.oid::text, 'user', current_user,
 'socket', current_setting('unix_socket_directories'),
 'directory', current_setting('data_directory'), 'port', current_setting('port'),
 'major', current_setting('server_version_num')::integer / 10000,
 'local', current_database()='postgres' AND inet_server_addr() IS NULL
           AND current_setting('listen_addresses')='',
 'isolated', d.datallowconn AND NOT EXISTS(SELECT FROM pg_database
      WHERE datname NOT IN ('postgres','template0','template1') AND oid<>d.oid)
      AND NOT EXISTS(SELECT FROM pg_stat_activity WHERE backend_type='client backend'
                     AND pid<>pg_backend_pid())
      AND NOT EXISTS(SELECT FROM pg_prepared_xacts)
      AND NOT EXISTS(SELECT FROM pg_subscription WHERE subenabled)
      AND EXISTS(SELECT FROM pg_roles WHERE rolname='oc_v5_selfhost' AND NOT rolcanlogin),
 'durable', current_setting('fsync')='on' AND current_setting('full_page_writes')='on'
            AND NOT pg_is_in_recovery())
FROM pg_database d WHERE d.oid=({literal(cluster)}->>'oid')::oid AND NOT d.datistemplate
"""


def location(cluster):
    socket = Path(cluster["socket"])
    cmd = private_client(socket, "postgres", cluster["user"])
    rows = transaction(cmd, socket, maintenance(cluster)+";")
    check(len(rows) == 1 and rows[0] in (cluster, dict(cluster, database=FINAL)),
          "unqualified or occupied publication cluster")
    return rows[0]["database"]


def inspect(grant, batch, database):
    c = grant["cluster"]
    socket = Path(c["socket"])
    cmd = private_client(socket, database, c["user"])
    checks = (RESTRICTED, READABLE, QUIET, hosts_sql(batch),
              f"SELECT id::text=({literal(grant)}->>'targetHost') "
              "FROM public.compute_hosts WHERE name='self'")
    # SQL NULL renders as an empty line in psql's tuples-only mode. Never
    # shift the positional result frame when e.g. the self row is absent.
    sql = ";\n".join("SELECT to_jsonb(coalesce(("+item+"),false))" for item in checks)
    result = transaction(cmd, socket, sql+";\n"+OWNERS+";\n"+receipt_sql(grant))
    check(len(result) in (7, 8) and all(type(v) is bool for v in result[:5]),
          "incomplete publication inspection")
    restricted, readable, quiet, hosts, target, owners, observed, *rows = result
    cluster, _ = identity(socket, database, c["user"], observed)
    check(cluster == dict(c, database=database), "wrong restored cluster")
    check(restricted, "unsafe ledger privileges")
    check(quiet and hosts and target and digest(canonical(owners)) == grant["ownersSha256"],
          "target identity or roster drift")
    receipt = validate_receipt(rows, grant, batch)
    check(receipt["consumed"] and receipt["latest"], "missing or stale admission")
    if database == FINAL:
        check(readable, "unsealed publication")
    return receipt


def seal(grant, batch, expires):
    """Under all admission locks, re-hash and grant only SELECT on the private copy."""
    c = grant["cluster"]
    expected = literal(grant)
    sql = f"""
DO $seal$
BEGIN
 IF (({IDENTITY}) - 'now') IS DISTINCT FROM {literal(c)} OR NOT ({RESTRICTED})
    OR NOT ({QUIET}) OR NOT ({hosts_sql(batch)})
    OR NOT EXISTS(SELECT FROM public.compute_hosts WHERE name='self'
                  AND id::text=({expected}->>'targetHost'))
    OR NOT EXISTS(SELECT FROM public.v5_move_batches WHERE approval={expected}
                  AND receipt_sha256='{digest(canonical(grant))}'
                  AND epoch=(SELECT max(epoch) FROM public.v5_move_batches))
   THEN RAISE EXCEPTION 'baseline_drift'; END IF;
 IF clock_timestamp()>=to_timestamp({expires}) THEN RAISE EXCEPTION 'expired_approval'; END IF;
END $seal$;
GRANT SELECT ON TABLE public.v5_move_batches, public.v5_move_bindings TO oc_v5_selfhost;
"""
    pg(Path(c["socket"]), c["database"], c["user"], sql, write=True, proof=grant["contentSha256"])


def publish(grant, batch, expires):
    """Only called with validated, signed, time-bounded inputs and an exclusive host lock."""
    c = grant["cluster"]
    socket = Path(c["socket"])
    check(re.fullmatch(r"oc_move_[0-9a-f]{16}", c["database"]), "staging name required")
    check(type(expires) is int and 0 < expires < 2**53, "bad publication expiry")
    check(location(c) == c["database"], "already named; use status")
    inspect(grant, batch, c["database"])
    seal(grant, batch, expires)
    # The only dynamic identifier comes from confirmed() and the strict
    # staging-only pg() call in seal. Never select a user-supplied destination.
    check_name = maintenance(c)
    def barrier(expected):
        return f"""
DO $publish$
BEGIN
 IF ({check_name}) IS DISTINCT FROM {literal(expected)} THEN RAISE EXCEPTION 'cluster_drift'; END IF;
 IF clock_timestamp()>=to_timestamp({expires}) THEN RAISE EXCEPTION 'expired_approval'; END IF;
END $publish$;
"""
    sql = (barrier(c) + f'ALTER DATABASE "{c["database"]}" RENAME TO openclaude_v5_selfhost;\n'
           + barrier(dict(c, database=FINAL)))
    transaction(private_client(socket, "postgres", c["user"]), socket, sql, write=True)
