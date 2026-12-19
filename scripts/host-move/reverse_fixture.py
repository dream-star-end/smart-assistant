"""Two offline generations, only inside the synthetic test_publish namespace."""
import os
from pathlib import Path
import socket
import sqlite3
import subprocess as sp
import time

from database_proof import collect
from publish_store import FINAL, inspect, publish
from rebind import admission
from rebind_store import consume, pg, prepare, private_client, readback, transaction
import self_node
from snapshot import Refused, check, digest
from test_rebind import DB, USER, fixture, sha, tool
from volume_proof import attest, local_layout, roster

USERS = [2, 5]
FIRST = Path("/work/first")
RETURN = Path("/work/return")
FILE = "5/data/attachment.bin"


def bind(batch, path):
    contents, physical = attest(local_layout(path, USERS))
    for uid, names in roster(USERS).items():
        for key, name in names.items():
            physical[uid][key].update(name=name, created="2025-01-01T00:00:00Z", labelsSha256=sha())
        batch["users"][uid].update(contents=contents[uid], physical=physical[uid])
    return contents


def prime(batch):
    check(Path(__file__).parent == Path("/code") and os.getuid() == os.getgid() == 65534
          and [n for _, n in socket.if_nameindex()] == ["lo"] and not Path("/run/docker.sock").exists(),
          "isolated non-root test required")
    for uid, roles in roster(USERS).items():
        for role in roles:
            root = FIRST / uid / role
            root.mkdir(parents=True)
            (root / "keep").write_text(uid+"-"+role)
    bind(batch, FIRST)


def exercise(case, initial):
    # The original system stays offline. The synthetic admin writes here
    # stand in for a new turn and attachment on the *new* primary only.
    batch = case.batch
    initial_socket = Path(os.environ["PGHOST"])
    check(initial_socket == Path("/work") / ("pg-"+DB) and initial_socket.is_dir(),
          "not the initial temporary cluster")
    first = collect(FINAL)
    client = private_client(initial_socket, FINAL, USER)
    payload = b"after-first-publication"
    (FIRST / FILE).write_bytes(payload)
    with sqlite3.connect(FIRST/"5/data/state.sqlite") as local:
        local.executescript("CREATE TABLE progress(turn int); INSERT INTO progress VALUES(37);")
    local.close()
    transaction(client, initial_socket, f"""
        CREATE TABLE public.pending_results(
          id bigserial PRIMARY KEY, uid int, tape_row bigint, attachment text);
        INSERT INTO public.client_session_turn_tape_records VALUES (37);
        INSERT INTO public.pending_results(uid,tape_row,attachment) VALUES (5,37,'{digest(payload)}');
        """, write=True)
    frozen = collect(FINAL)
    case.assertNotEqual(first["contentSha256"], frozen["contentSha256"])
    old, _ = attest(local_layout(FIRST, USERS))
    case.assertNotEqual(old["5"], batch["users"]["5"]["contents"])
    tool("pg_dump", "-Fc", "-d", FINAL, "-f", "/work/return.dump")
    # Stop the first private postmaster *before* reconstructing the new one.
    case.doCleanups()
    check(not (initial_socket/"db/postmaster.pid").exists(), "first cluster not stopped")
    RETURN.mkdir(mode=0o700)
    sp.run(["/usr/bin/rsync", "-aHAX", "--checksum", str(FIRST)+"/", str(RETURN)+"/"],
           check=True, timeout=20)
    path = Path("/work/next") / ("pg-"+DB)
    path.mkdir(mode=0o700, parents=True)
    os.environ["PGHOST"] = str(path)
    tool("initdb", "-D", str(path/"db"), "-A", "trust", "--encoding=UTF8", "--no-locale",
         "--username="+USER)
    tool("pg_ctl", "-D", str(path/"db"), "-l", "/work/next-log", "-w", "-o",
         "-k "+str(path)+" -p 53218 -c listen_addresses='' -c shared_buffers=16MB "
         "-c max_connections=10 -c jit=off", "start")
    case.addCleanup(tool, "pg_ctl", "-D", str(path/"db"), "-m", "fast", "-w", "stop")
    tool("createdb", DB)
    tool("pg_restore", "--no-owner", "--no-acl", "--exit-on-error", "-d", DB, "/work/return.dump")
    conn = path, DB, USER
    pg(*conn, """CREATE ROLE oc_v5_selfhost NOLOGIN;
      GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO oc_v5_selfhost;
      GRANT SELECT ON public.compute_hosts TO oc_v5_selfhost;""", write=True)
    case.assertEqual(collect(DB)["contentSha256"], frozen["contentSha256"])
    with case.assertRaises(Refused):
        readback(*conn, initial, batch)
    reverse = dict(fixture(), mode="standby", domain=self_node.CHECKOUT, instance=batch["instance"],
                   epoch=batch["epoch"]+2, source=batch["target"], target=batch["source"])
    reverse.update(self_node.pair(reverse["instance"], batch["logicalSelf"],
                                  reverse["source"], reverse["target"]))
    case.assertEqual(bind(reverse, RETURN), old)
    cluster, owners = prepare(*conn, reverse)
    case.assertNotEqual(initial["cluster"]["system"], cluster["system"])
    grant = admission(reverse, initial["issuer"], cluster, owners, frozen["contentSha256"])
    consume(*conn, reverse, grant, owners)
    case.assertTrue(readback(*conn, grant, reverse)["latest"])
    publish(grant, reverse, int(time.time())+180)
    case.assertFalse(inspect(grant, reverse, FINAL)["canCutover"])
    cmd = private_client(path, FINAL, USER)
    proof = transaction(cmd, path, """SELECT jsonb_build_array(
       (SELECT count(*) FROM public.v5_move_batches),
       (SELECT count(*) FROM public.v5_move_bindings),
       (SELECT attachment FROM public.pending_results r
          JOIN public.client_session_turn_tape_records t ON r.tape_row=t.id
          WHERE r.uid=5 AND t.id=37));
       INSERT INTO public.pending_results(uid,tape_row) VALUES(2,38) RETURNING id;""", write=True)
    case.assertEqual(proof, [[2, 4, digest((RETURN/FILE).read_bytes())], 2])
    db = sqlite3.connect("file:/work/return/5/data/state.sqlite?immutable=1&mode=ro", uri=True)
    try:
        case.assertEqual(db.execute("SELECT turn FROM progress").fetchall(), [(37,)])
    finally:
        db.close()
