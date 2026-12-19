"""Real PG16 transactions, never a connection to the host system cluster."""
import os
from pathlib import Path
import secrets
import socket
import subprocess as sp
import sys
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
INSIDE = str(HERE) == "/code"

if INSIDE:
    sys.path.insert(0, "/code")

from rebind import admission, confirmed
from database_proof import bind_reference, collect, TABLES
from rebind_fixture import DRAIN_FIXTURE, FIXTURE, LEDGER, LEDGER_PATH
from rebind_store import LIFECYCLE, consume, pg, prepare, readback
from restore_lab import BIN, ENV, sandbox
from snapshot import Refused, check
from volume_proof import roster

WORK = Path("/work")
DB = "oc_move_1234567890abcdef"
USER = "restore_admin"
CONN = WORK, DB, USER
SOURCE = "11111111-1111-1111-1111-111111111111"
TARGET = "22222222-2222-2222-2222-222222222222"


def sha():
    return secrets.token_hex(32)


def tool(name, *args):
    sp.run([BIN + "/" + name, *args], stdin=sp.DEVNULL, stdout=sp.DEVNULL, check=True, timeout=60)


def write(sql):
    pg(*CONN, sql, write=True)


def report():
    return pg(*CONN, """SELECT jsonb_build_array(
      (SELECT count(*) FROM public.v5_move_batches),
      (SELECT count(*) FROM public.v5_move_bindings));""")[0]


def fixture():
    users = {}
    for uid, roles in roster([2, 5]).items():
        users[uid] = {"physical": {r: {"name": n} for r, n in roles.items()},
                      "contents": {r: sha() for r in roles}, "credentialSha256": sha()}
    return {"mode": "rehearsal", "source": sha(), "target": sha(), "users": users, "epoch": 17,
            "sourceHost": SOURCE, "targetHost": TARGET, "instance": sha(), "job": sha(),
            "intentSha256": sha(), "planSha256": sha(), "restoreSha256": sha(),
            "expires": int(time.time())+600,
            "seal": {"fenceSha256": sha(), "manifestSha256": sha(), "checkpoint": sha()}}


class Transactions(unittest.TestCase):
    def setUp(self):
        check(INSIDE and os.getuid() == os.getgid() == 65534, "namespace only")
        check([name for _, name in socket.if_nameindex()] == ["lo"]
              and os.environ["PGHOST"] == "/work" and not Path("/run/docker.sock").exists(),
              "invalid namespace")
        # A different, never reused cluster for every failure case.
        tool("initdb", "-D", "/work/db", "-A", "trust", "--encoding=UTF8", "--no-locale",
             "--username=" + USER)
        tool("pg_ctl", "-D", "/work/db", "-l", "/work/log", "-w", "-o",
             "-k /work -p 53218 -c listen_addresses='' -c shared_buffers=16MB "
             "-c max_connections=10 -c jit=off", "start")
        self.addCleanup(tool, "pg_ctl", "-D", "/work/db", "-m", "fast", "-w", "stop")
        tool("createdb", DB)
        extra = "".join("CREATE TABLE public." + name + "(id BIGINT PRIMARY KEY);"
                        for name in TABLES if name not in ("users", "agent_containers"))
        write("CREATE ROLE openclaude_app NOLOGIN;"+FIXTURE + LEDGER + DRAIN_FIXTURE + extra)
        self.batch = fixture()
        self.issuer = sha()

    def prep(self):
        cluster, owners = prepare(*CONN, self.batch)
        return admission(self.batch, self.issuer, cluster, owners, collect(DB)["contentSha256"]), owners

    def test_consume_once_readback(self):
        for table in ("v5_move_batches", "v5_move_bindings"):
            privileges = pg(*CONN, f"""SELECT jsonb_build_array(
                has_table_privilege('openclaude_app','public.{table}','SELECT'),
                has_table_privilege('openclaude_app','public.{table}','INSERT,UPDATE,DELETE,TRUNCATE'));""")
            self.assertEqual(privileges, [[True, False]])
        a, owners = self.prep()
        self.assertEqual([o["row"] for o in owners], [2, 5])
        self.assertFalse(readback(*CONN, a, self.batch)["consumed"])
        consume(*CONN, self.batch, a, owners)
        # Drop reply, issue a different SQL session and read the durable receipt.
        observed = readback(*CONN, a, self.batch)
        self.assertEqual((observed["users"], observed["latest"], observed["canCutover"]), (2, True, False))
        with self.assertRaisesRegex(Refused, "authority_replay"):
            consume(*CONN, self.batch, a, owners)
        self.assertEqual(report(), [1, 2])
        self.assertEqual(prepare(*CONN, self.batch)[1], owners)
        self.assertEqual(pg(*CONN, "SELECT count(*) FROM public.agent_containers;"), [6])

    def test_duplicate_per_user_credential_rolls_back_entire_batch(self):
        users = self.batch["users"]
        users["5"]["credentialSha256"] = users["2"]["credentialSha256"]
        a, owners = self.prep()
        with self.assertRaises(Refused):
            consume(*CONN, self.batch, a, owners)
        self.assertEqual(report(), [0, 0])

    def test_roster_change_and_target_drift(self):
        a, owners = self.prep()
        write("UPDATE public.agent_containers SET updated_at=updated_at+interval '1 second' WHERE id=5;")
        with self.assertRaisesRegex(Refused, "restored database content changed"):
            consume(*CONN, self.batch, a, owners)
        a, owners = self.prep()
        write("UPDATE public.compute_hosts SET status='ready' WHERE id='" + TARGET + "';")
        with self.assertRaisesRegex(Refused, "host_drift"):
            consume(*CONN, self.batch, a, owners)
        self.assertEqual(report(), [0, 0])

    def test_wrong_cluster_expiry_or_active_user(self):
        a, owners = self.prep()
        for key in ("system", "oid", "directory"):
            altered = {**a, "cluster": dict(a["cluster"], **{key: "untrusted"})}
            with self.assertRaisesRegex(Refused, "cluster_drift"):
                consume(*CONN, self.batch, altered, owners)
        with self.assertRaisesRegex(Refused, "expired_approval"):
            consume(*CONN, self.batch, {**a, "expires": 1}, owners)
        with self.assertRaises(Refused):
            confirmed(a, sha(), self.batch)
        write("UPDATE public.agent_containers SET state='active' WHERE id=32;")
        with self.assertRaises(Refused):
            self.prep()
        with self.assertRaisesRegex(Refused, "restored database content changed"):
            consume(*CONN, self.batch, a, owners)
        self.assertEqual(report(), [0, 0])

    def test_signed_busy_baseline_cannot_authorize_replay(self):
        import drain_proof as drain
        # The process completed, the external operation may also have
        # succeeded, but no durable result was recorded for two steps.
        write("""
          INSERT INTO public.ocp_agent_processes
            VALUES ('p','11111111-1111-1111-1111-111111111111',3,3,2,'COMPLETED');
          INSERT INTO public.ocp_step_journal SELECT process_id,root_task_id,n,n,
            CASE WHEN n<3 THEN 1 ELSE 2 END,CASE WHEN n<3 THEN 'RUNNING' ELSE state END
            FROM public.ocp_agent_processes CROSS JOIN generate_series(1,3) n;
          INSERT INTO public.ocp_effect_intents SELECT process_id,root_task_id,step_seq,
            lease_epoch,CASE WHEN step_seq=1 THEN 'UNKNOWN' ELSE 'INTENT' END
            FROM public.ocp_step_journal WHERE step_seq<3;
        """)
        # These rows are present BEFORE approval. Whole-database equality
        # alone cannot prove quiescence. No ledger write even on retry.
        approved, owners = self.prep()
        before = collect(DB)
        counts, = pg(*CONN, drain.SQL+";")
        self.assertEqual(counts, {**dict.fromkeys(drain.RULES,0), "effects":2})
        for _ in range(2):
            with self.assertRaisesRegex(Refused, "work_not_drained"):
                consume(*CONN, self.batch, approved, owners)
            self.assertEqual(report(), [0, 0])
            self.assertEqual(collect(DB)["contentSha256"], before["contentSha256"])
        # Simulate independent adjudication on the fixture; never in the
        # migration tool. A stale approval still cannot be reused.
        write("""UPDATE public.ocp_effect_intents SET status=
              CASE WHEN step_seq=1 THEN 'COMMITTED' ELSE 'FAILED' END;""")
        with self.assertRaisesRegex(Refused, "restored database content changed"):
            consume(*CONN, self.batch, approved, owners)
        new, owners = self.prep()
        consume(*CONN, self.batch, new, owners)
        self.assertEqual(report(), [1, 2])

    def test_drain_ownership_and_unknown_states(self):
        from drain_proof import SQL
        write("""
        INSERT INTO public.turn_dispatches VALUES
          ('terminal','completed',now(),false,null,null),
          ('terminal','executed_error',now(),false,null,null),
          ('terminal','not_accepted',now(),true,null,null),
          ('manual_reconcile',null,null,false,now(),'resolved'),
          ('manual_reconcile',null,null,false,null,null),
          ('admitted',null,null,false,null,null),
          ('accepted',null,null,false,null,null),
          ('rejecting',null,null,false,null,null),
          ('terminal','completed',null,true,null,null);
        INSERT INTO public.prompt_queue_heads(active_item_id) VALUES ('stale'),(null);
        INSERT INTO public.prompt_queue_items VALUES ('delivery_unknown'),('queued'),('blocked');
        INSERT INTO public.turn_control_requests VALUES ('pending'),('leased'),('applied'),('terminal');
        INSERT INTO public.turn_permission_requests VALUES ('responded'),('pending'),('cancelled');
        INSERT INTO public.turn_recovery_jobs VALUES ('forwarded'),('paused'),('completed'),('new-state');
        INSERT INTO public.request_finalize_journal VALUES ('inflight'),('finalizing'),('committed'),('aborted'),(null);
        INSERT INTO public.ocp_agent_processes VALUES
          ('running','11111111-1111-1111-1111-111111111111',1,1,1,'RUNNING'),
          ('done','11111111-1111-1111-1111-111111111111',2,2,2,'COMPLETED');
        INSERT INTO public.ocp_step_journal SELECT process_id,root_task_id,1,1,1,'RUNNING'
          FROM public.ocp_agent_processes;
        INSERT INTO public.ocp_effect_intents
          VALUES ('done','22222222-2222-2222-2222-222222222222',1,1,'COMMITTED'),
                 ('done','11111111-1111-1111-1111-111111111111',1,2,'COMMITTED');
        """)
        counts, = pg(*CONN, SQL+";")
        self.assertEqual(counts, dict(dispatches=6, queueHeads=1, queueItems=3,
            controls=2, permissions=1, recoveries=3, finalizers=3, processes=2, effects=2))

    def test_content_drift_outside_users_fails_closed(self):
        approved, owners = self.prep()
        write("INSERT INTO public.credit_ledger VALUES (42);")
        with self.assertRaisesRegex(Refused, "restored database content changed"):
            consume(*CONN, self.batch, approved, owners)
        self.assertEqual(report(), [0, 0])

    def test_all_relations_and_sequences_not_just_core_tables(self):
        # Odd names exercise server identifier quoting; one root, two leaves,
        # one non-public heap and identical duplicates. Nothing prints raw IDs.
        write("""
         CREATE SCHEMA "Other Space";
         CREATE TABLE "Other Space"."notes'""2026" (note text, uid integer);
         INSERT INTO "Other Space"."notes'""2026" VALUES ('sample',2),('sample',2);
         CREATE TABLE public.private_tasks (uid int, task text) PARTITION BY LIST(uid);
         CREATE TABLE public.active_tasks PARTITION OF public.private_tasks FOR VALUES IN (2);
         CREATE TABLE public.sleeping_tasks PARTITION OF public.private_tasks FOR VALUES IN (5);
         INSERT INTO public.private_tasks VALUES (2,'doc'),(5,'image');
         CREATE SEQUENCE "Other Space".next_task START WITH 20;
        """)
        base = collect(DB)
        self.assertEqual(base["scope"]["partitions"], 2)
        self.assertEqual(base["rows"]["sequences"], 1)
        a, owners = self.prep()
        mutations = [
            ('UPDATE "Other Space"."notes\'""2026" SET note=\'other\';',
             'UPDATE "Other Space"."notes\'""2026" SET note=\'sample\';'),
            ("UPDATE public.private_tasks SET task='swap' WHERE uid=5;",
             "UPDATE public.private_tasks SET task='image' WHERE uid=5;"),
            ("ALTER TABLE public.active_tasks ADD CONSTRAINT active_only CHECK(uid>0);",
             "ALTER TABLE public.active_tasks DROP CONSTRAINT active_only;"),
            ("CREATE TABLE public.empty_table(x int);", "DROP TABLE public.empty_table;"),
            ("""SELECT setval('"Other Space".next_task',21,false);""",
             """SELECT setval('"Other Space".next_task',20,false);"""),
            ("""SELECT setval('"Other Space".next_task',20,true);""",
             """SELECT setval('"Other Space".next_task',20,false);"""),
        ]
        for change, restore in mutations:
            write(change)
            different = collect(DB)
            self.assertEqual(base["rows"], different["rows"])
            self.assertNotEqual(base["contentSha256"], different["contentSha256"])
            with self.assertRaisesRegex(Refused, "restored database content changed"):
                consume(*CONN, self.batch, a, owners)
            self.assertEqual(report(), [0, 0])
            write(restore)
            self.assertEqual(collect(DB)["contentSha256"], base["contentSha256"])
        consume(*CONN, self.batch, a, owners)
        self.assertEqual(report(), [1, 2])

    def test_reference_never_overrides_source_data_or_signed_target(self):
        def frozen():
            return dict(collect(DB), checkpoint="fixed", arch="x86_64")
        write("CREATE TABLE public.documents (k bigserial PRIMARY KEY, label text);"
              "INSERT INTO public.documents(label) VALUES ('same');"
              "CREATE INDEX partial ON public.documents(k) WHERE k>0;")
        source = frozen()
        a, owners = self.prep()
        write("DROP INDEX public.partial; CREATE INDEX partial ON public.documents(k) WHERE k>1;")
        ref = frozen()
        self.assertEqual(source["dataSha256"], ref["dataSha256"])
        self.assertNotEqual(source["contentSha256"], ref["contentSha256"])
        with self.assertRaisesRegex(Refused, "restored database content changed"):
            consume(*CONN, self.batch, a, owners)
        proposal = bind_reference(source, ref)
        self.assertEqual(proposal["sourceContentSha256"], source["contentSha256"])
        self.assertEqual(proposal["contentSha256"], ref["contentSha256"])
        for different in (dict(ref, checkpoint="mixed"), dict(ref, dataSha256=sha()), proposal):
            with self.assertRaises(ValueError):
                bind_reference(source, different)
        write("UPDATE public.documents SET label='different';")
        with self.assertRaises(ValueError):
            bind_reference(source, frozen())
        self.assertEqual(report(), [0, 0])
        self.assertEqual(pg(*CONN, "INSERT INTO public.documents(label) VALUES ('next') RETURNING k;",
                            write=True), [2])

    def test_unknown_storage_and_external_lock_fail_closed(self):
        write("CREATE TABLE public.work_items(k integer);")
        a, owners = self.prep()
        with sp.Popen([BIN+"/psql", "-XqAtw", "-d", DB], stdin=sp.PIPE, stdout=sp.PIPE,
                      text=True) as blocker:
            try:
                blocker.stdin.write("BEGIN; INSERT INTO public.work_items VALUES (1); SELECT 42;\n")
                blocker.stdin.flush()
                self.assertEqual(blocker.stdout.readline(), "42\n")
                with self.assertRaises(Refused):
                    consume(*CONN, self.batch, a, owners)
            finally:
                blocker.stdin.close()
                blocker.wait(timeout=5)
        self.assertEqual(report(), [0, 0])
        write("CREATE MATERIALIZED VIEW public.unchecked AS SELECT 7;")
        with self.assertRaises(ValueError):
            collect(DB)
        write("DROP MATERIALIZED VIEW public.unchecked; SELECT lo_create(0);")
        with self.assertRaises(ValueError):
            collect(DB)

    def test_lifecycle_lock_excludes_admission(self):
        a, owners = self.prep()
        with sp.Popen([BIN + "/psql", "-XqAtw", "-d", DB], stdin=sp.PIPE, stdout=sp.PIPE,
                      text=True) as blocker:
            try:
                blocker.stdin.write(f"BEGIN; SELECT pg_advisory_xact_lock({LIFECYCLE},5); SELECT 1234;\n")
                blocker.stdin.flush()
                self.assertEqual(blocker.stdout.readline(), "\n")
                self.assertEqual(blocker.stdout.readline(), "1234\n")
                with self.assertRaisesRegex(Refused, "lifecycle_busy"):
                    consume(*CONN, self.batch, a, owners)
            finally:
                blocker.stdin.close()
                blocker.wait(timeout=5)
        self.assertEqual(report(), [0, 0])


def run():
    if INSIDE:
        unittest.main()
        return
    check(os.geteuid() == 0, "isolated lab needs root")
    names = unittest.defaultTestLoader.getTestCaseNames(Transactions)
    for name in names:
        with tempfile.TemporaryDirectory(prefix="rebind-pg-") as tmp:
            root = Path(tmp)
            work, objects = root/"work", root/"objects"
            work.mkdir(mode=0o700)
            objects.mkdir(mode=0o700)
            cmd = sandbox(work, objects)
            cmd[-4:-4] = ["--ro-bind", str(HERE), "/code", "--ro-bind", str(LEDGER_PATH), "/ledger.sql"]
            cmd[-1] = "/code/test_rebind.py"
            sp.run([*cmd, "-v", "Transactions."+name], env=ENV, cwd="/", check=True, timeout=150)
    print("disposable clusters verified:", len(names))


if __name__ == "__main__":
    run()
