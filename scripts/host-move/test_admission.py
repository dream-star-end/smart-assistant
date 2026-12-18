"""Run only with the synthetic test_bootstrap fixture. No private keys in the PG namespace."""
import base64
import json
import os
from pathlib import Path
import selectors
import socket
import subprocess as sp
import sys
import tempfile

HERE = Path(__file__).resolve().parent
if str(HERE) == "/code":
    sys.path.insert(0, "/code")

from admission_proof import admitted_restore
from proofs import pin, signed
from rebind import admission
from rebind_fixture import LEDGER, LEDGER_PATH
from rebind_store import consume, prepare, readback
from restore_lab import ENV, sandbox
from snapshot import canonical, check
from test_rebind import CONN, DB, USER, tool, write


def worker():
    check(HERE == Path("/code") and os.getuid() == os.getgid() == 65534
          and [n for _, n in socket.if_nameindex()] == ["lo"]
          and os.environ["PGHOST"] == "/work" and not Path("/work/db").exists(),
          "isolated synthetic worker only")
    public = Path("/issuer.pub")
    issuer = pin(public)
    batch = json.loads(Path("/batch").read_bytes())
    signed(canonical(batch)+b"\n", Path("/batch.sig").read_bytes(), public, issuer)
    check(batch["mode"] == "rehearsal", "not a drill")
    tool("initdb", "-D", "/work/db", "-A", "trust", "--encoding=UTF8", "--no-locale", "--username="+USER)
    tool("pg_ctl", "-D", "/work/db", "-l", "/work/log", "-w", "-o",
         "-k /work -p 53218 -c listen_addresses='' -c shared_buffers=16MB "
         "-c max_connections=10 -c jit=off", "start")
    try:
        tool("createdb", DB)
        tool("pg_restore", "--exit-on-error", "--no-acl", "--no-owner", "-d", DB, "/frozen.dump")
        write(LEDGER)
        cluster, owners = prepare(*CONN, batch)
        baseline = json.loads(Path("/baseline").read_bytes())
        approved = admission(batch, issuer, cluster, owners, baseline["contentSha256"])
        print(canonical(approved).decode(), flush=True)
        sig = base64.b64decode(sys.stdin.buffer.readline().strip(), validate=True)
        signed(canonical(approved)+b"\n", sig, public, issuer)
        consume(*CONN, batch, approved, owners)
        print(canonical(readback(*CONN, approved, batch)).decode(), flush=True)
    finally:
        tool("pg_ctl", "-D", "/work/db", "-m", "fast", "-w", "stop")


def exercise(case, stage, root, evidence, cfg, plan, seal, intent):
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        work, objects = Path(tmp)/"work", Path(tmp)/"empty"
        work.mkdir(mode=0o700)
        objects.mkdir(mode=0o700)
        cmd = sandbox(work, objects)
        for src, dst in ((HERE, "/code"), (LEDGER_PATH, "/ledger.sql"), (stage/"snapshot/payload/db.dump", "/frozen.dump"),
                         (root/"issuer.pub", "/issuer.pub"), (evidence/"volumes.json", "/batch"),
                         (evidence/"volumes.sig", "/batch.sig"), (evidence/"baseline", "/baseline")):
            cmd[-4:-4] = ["--ro-bind", str(src), dst]
        cmd[-1] = "/code/test_admission.py"
        with sp.Popen(cmd, stdin=sp.PIPE, stdout=sp.PIPE, cwd="/", env=ENV) as child:
            try:
                with selectors.DefaultSelector() as sel:
                    sel.register(child.stdout, selectors.EVENT_READ)
                    case.assertTrue(sel.select(90))
                offer = child.stdout.readline()
                case.assertTrue(offer)
                record = json.loads(offer)
                case.assertEqual(record["users"], 2)
                case.assertEqual(record["mode"], "rehearsal")
                case.assertEqual(record["job"], plan["job"])
                case.assertEqual(record["cluster"]["database"], DB)
                path = evidence / "admission.json"
                path.write_bytes(offer)
                sig = sp.check_output(["openssl", "pkeyutl", "-sign", "-rawin",
                                       "-inkey", root / "issuer", "-in", path], timeout=10)
                (evidence / "admission.sig").write_bytes(sig)
                output, _ = child.communicate(base64.b64encode(sig)+b"\n", timeout=100)
                case.assertEqual(child.returncode, 0)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
        case.assertTrue(json.loads(output)["consumed"])
        (evidence / "pg-receipt.json").write_bytes(output)
        checked = admitted_restore(evidence, root/"issuer.pub", cfg, plan, seal, intent)
        case.assertEqual(len(checked), 64)


if __name__ == "__main__":
    worker()
