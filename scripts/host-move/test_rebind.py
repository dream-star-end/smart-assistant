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
from database_proof import collect, TABLES
from rebind_fixture import FIXTURE, LEDGER, LEDGER_PATH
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
        write("CREATE ROLE openclaude_app NOLOGIN;"+FIXTURE + LEDGER + extra)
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

    def test_content_drift_outside_users_fails_closed(self):
        approved, owners = self.prep()
        write("INSERT INTO public.credit_ledger VALUES (42);")
        with self.assertRaisesRegex(Refused, "restored database content changed"):
            consume(*CONN, self.batch, approved, owners)
        self.assertEqual(report(), [0, 0])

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
