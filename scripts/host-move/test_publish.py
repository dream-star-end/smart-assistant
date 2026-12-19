"""Offline publication + actual Master PG reader, synthetic disposable private PG16 only."""
import os
from pathlib import Path
import socket
import subprocess as sp
import sys
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
if HERE == Path("/code"):
    sys.path.insert(0, "/code")

from checkout import DOMAIN as CHECKOUT
from database_proof import collect, TABLES
from publish import scope, validate
from publish_store import FINAL, inspect, location, publish
from rebind import admission, load_approved
from rebind_fixture import DRAIN_FIXTURE, FIXTURE, SINGLE_FIXTURE, LEDGER, LEDGER_PATH
import self_node
from rebind_store import consume, pg, prepare, private_client, transaction
from restore_lab import ENV, sandbox
from snapshot import canonical, check, Refused
from test_rebind import DB, USER, SOURCE, TARGET, fixture, sha, tool

WORK = Path("/work") / ("pg-"+DB)
CONN = WORK, DB, USER
NODE = r"""
const {Pool} = require("pg")
const assert = require("node:assert/strict")
const {readHostMoveLedger, reboundOwner} = require("./hostMoveStartup.ts")
async function main() {
  const pool=new Pool({database:"openclaude_v5_selfhost",user:"oc_v5_selfhost",max:1})
  try {
    const read=()=>readHostMoveLedger(pool,Buffer.from("fixture"))
    if (process.argv[2] === "wrong-node") {
      await assert.rejects(read,/single self drift/)
    } else if (process.argv[2] === "tampered") {
      await assert.rejects(read,/unpublished target/)
    } else if (process.argv[2] === "denied") {
      await assert.rejects(read,/writable ledger/)
    } else {
      const result=await read()
      assert.equal(result.owners.size,2)
      assert.equal(result.header.receipt,process.argv[2])
      assert.equal(result.owners.get(5).priorId,"5")
      if (process.argv[3] === "single") {
        const a=result.header.approval
        assert.notEqual(a.sourceHost,a.targetHost)
        assert.equal(result.header.host,a.logicalSelf)
        assert.equal(result.owners.get(5).priorHost,a.logicalSelf)
        assert.notEqual(a.logicalSelf,a.targetHost)
      }
      assert.equal(reboundOwner(pool,5,result.header.host),undefined)
      await assert.rejects(pool.query("UPDATE public.v5_move_batches SET epoch=epoch WHERE false"),
        err=>err.code==="42501")
    }
  } finally {
    await pool.end()
  }
}
main().catch(e=>{console.error(e);process.exitCode=1})
"""


def write(sql):
    pg(*CONN, sql, write=True)


def signed_offer(grant, batch):
    issuer = grant["issuer"]
    offer = scope(grant, batch, issuer, batch["target"])
    now = int(time.time())
    body = dict(offer, issued=now, expires=now+120, nonce=sha())
    packet = WORK / "publication.json"
    sig = WORK / "publication.sig"
    packet.write_bytes(canonical(body)+b"\n")
    sp.run(["openssl","pkeyutl","-sign","-rawin","-inkey","/work/synthetic","-in",packet,
            "-out",sig], check=True)
    verified = load_approved(packet, sig, Path("/work/key.pub"), issuer)
    validate(verified, offer, now)
    return offer, verified


class Publication(unittest.TestCase):
    def setUp(self):
        check(HERE == Path("/code") and os.getuid() == os.getgid() == 65534
              and [n for _, n in socket.if_nameindex()] == ["lo"]
              and not Path("/run/docker.sock").exists() and os.environ["PGHOST"] == "/work",
              "disposable namespace only")
        WORK.mkdir(mode=0o700)
        os.environ["PGHOST"] = str(WORK)
        tool("initdb", "-D", str(WORK/"db"), "-A", "trust", "--encoding=UTF8", "--no-locale",
             "--username="+USER)
        tool("pg_ctl", "-D", str(WORK/"db"), "-l", "/work/log", "-w", "-o",
             "-k "+str(WORK)+" -p 53218 -c listen_addresses='' -c shared_buffers=16MB "
             "-c max_connections=10 -c jit=off", "start")
        self.addCleanup(tool, "pg_ctl", "-D", str(WORK/"db"), "-m", "fast", "-w", "stop")
        tool("createdb", DB)
        extra = "".join("CREATE TABLE public." + name + "(id BIGINT PRIMARY KEY);"
                        for name in TABLES if name not in ("users", "agent_containers"))
        solo = self._testMethodName.startswith("test_single_")
        schema = SINGLE_FIXTURE if solo else FIXTURE+"""
          ALTER TABLE public.compute_hosts ADD COLUMN name text UNIQUE;
          UPDATE public.compute_hosts SET name='self' WHERE id='22222222-2222-2222-2222-222222222222';
        """
        write(schema+LEDGER+DRAIN_FIXTURE+extra+"""
          CREATE ROLE oc_v5_selfhost NOLOGIN;
          GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO oc_v5_selfhost;
          GRANT SELECT ON public.compute_hosts TO oc_v5_selfhost;
        """)
        from proofs import pin
        sp.run(["openssl","genpkey","-algorithm","Ed25519","-out","/work/synthetic"],check=True)
        sp.run(["openssl","pkey","-in","/work/synthetic","-pubout","-out","/work/key.pub"],check=True)
        self.batch = dict(fixture(), mode="standby", domain=CHECKOUT)
        if solo:
            b = self.batch
            b.update(self_node.pair(b["instance"], SOURCE, b["source"], b["target"]),
                     domain=self_node.CHECKOUT)
        for n, user in enumerate(self.batch["users"].values()):
            for i, root in enumerate(user["physical"].values()):
                root.update(created="2025-01-01T00:00:00Z", labelsSha256=sha(), device=11,
                            inode=500+n*10+i, changedNs=1788888888888888888)
        if self._testMethodName == "test_single_reverse_after_new_write":
            from reverse_fixture import prime
            prime(self.batch)
        cluster, owners = prepare(*CONN, self.batch)
        self.grant = admission(self.batch, pin(Path("/work/key.pub")), cluster, owners,
                               collect(DB)["contentSha256"])
        consume(*CONN, self.batch, self.grant, owners)
        self.expected, self.request = signed_offer(self.grant, self.batch)

    def apply(self):
        publish(self.grant, self.batch, self.request["expires"])

    def test_single_node_database_and_master(self):
        before = collect(DB)["contentSha256"]
        self.apply()
        self.assertEqual(collect(FINAL)["contentSha256"], before)
        proof = inspect(self.grant, self.batch, FINAL)
        self.assertFalse(proof["canCutover"])
        client = private_client(WORK, FINAL, USER)
        self.assertEqual(transaction(client, WORK, "SELECT to_jsonb(id::text) FROM public.compute_hosts;"),
                         [SOURCE])
        transaction(client, WORK, "ALTER ROLE oc_v5_selfhost LOGIN;", write=True)
        sp.run(["/usr/bin/node", "/probe.cjs", proof["receiptSha256"], "single"], check=True, timeout=15)
        transaction(client, WORK, "UPDATE public.compute_hosts SET host='192.0.2.1';", write=True)
        sp.run(["/usr/bin/node", "/probe.cjs", "wrong-node"], check=True, timeout=15)

    def test_single_reverse_after_new_write(self):
        from reverse_fixture import exercise
        self.apply()
        exercise(self, self.grant)

    def test_single_chain_and_ineligible_profiles(self):
        b = self.batch
        def later(source, target):
            return dict(b, **self_node.pair(b["instance"], SOURCE, source, target),
                        epoch=b["epoch"]+2, source=source, target=target, job=sha())
        reverse = later(b["target"], b["source"])
        self.assertEqual(prepare(*CONN, reverse)[1][0]["host"], SOURCE)
        for wrong in (later(b["source"],sha()), dict(reverse, sourceHost=TARGET),
                      dict(reverse, mode="rehearsal"), dict(reverse, domain=CHECKOUT)):
            with self.assertRaises(Refused):
                prepare(*CONN, wrong)
        with self.assertRaises(Refused):
            self_node.pair(b["instance"], SOURCE, b["source"], b["source"])
        write("ALTER ROLE oc_v5_selfhost LOGIN;")
        with self.assertRaises(Refused):
            prepare(*CONN, reverse)
        write("ALTER ROLE oc_v5_selfhost NOLOGIN; INSERT INTO public.agent_migrations VALUES('started');")
        with self.assertRaises(Refused):
            self.apply()
        write("UPDATE public.agent_migrations SET phase='committed';"
              "UPDATE public.compute_hosts SET agent_cert_pem='unexpected';")
        with self.assertRaises(Refused):
            self.apply()
        write("UPDATE public.compute_hosts SET agent_cert_pem=NULL;"
              "INSERT INTO public.compute_hosts(id,name,status) VALUES(gen_random_uuid(),'extra','broken');")
        with self.assertRaises(Refused):
            self.apply()
        self.assertEqual(location(self.grant["cluster"]), DB)

    def test_receipt_loss_and_real_master(self):
        c = self.grant["cluster"]
        self.assertEqual(location(c), DB)
        self.apply()
        self.assertEqual(location(c), FINAL)
        proof = inspect(self.grant, self.batch, FINAL)
        self.assertEqual(proof["receiptSha256"], self.expected["receiptSha256"])
        self.assertFalse(proof["canCutover"])
        with self.assertRaisesRegex(Refused,"already named"):
            self.apply()
        cmd = private_client(WORK, FINAL, USER)
        self.assertEqual(transaction(cmd, WORK, "SELECT to_jsonb(rolcanlogin) FROM pg_roles "
                                     "WHERE rolname='oc_v5_selfhost';"), [False])
        # Only the ephemeral test harness enables this role, never the publisher.
        transaction(cmd, WORK, "ALTER ROLE oc_v5_selfhost LOGIN;", write=True)
        sp.run(["/usr/bin/node", "/probe.cjs", proof["receiptSha256"]], check=True, timeout=15)
        with self.assertRaises(Refused):
            location(c)
        transaction(cmd, WORK, "GRANT UPDATE(epoch) ON public.v5_move_batches TO oc_v5_selfhost;",
                    write=True)
        sp.run(["/usr/bin/node", "/probe.cjs", "denied"], check=True, timeout=15)
        transaction(cmd, WORK, "REVOKE UPDATE(epoch) ON public.v5_move_batches FROM oc_v5_selfhost;"
                    "UPDATE public.v5_move_batches SET epoch=epoch+1;", write=True)
        sp.run(["/usr/bin/node", "/probe.cjs", "tampered"], check=True, timeout=15)

    def test_new_work_blocks_publication(self):
        write("INSERT INTO public.prompt_queue_items VALUES ('delivery_unknown');")
        with self.assertRaisesRegex(Refused, "work_not_drained"):
            self.apply()
        self.assertEqual(location(self.grant["cluster"]), DB)
        self.assertEqual(pg(*CONN, "SELECT count(*) FROM public.prompt_queue_items;"), [1])

    def test_admission_does_not_mask_unrelated_rows(self):
        baseline = collect(DB)
        write("CREATE TABLE public.pending_callbacks(k bigint);")
        with self.assertRaisesRegex(Refused, "restored database content changed"):
            self.apply()
        self.assertEqual(location(self.grant["cluster"]), DB)
        write("DROP TABLE public.pending_callbacks;")
        self.assertEqual(collect(DB)["contentSha256"], baseline["contentSha256"])
        self.apply()
        self.assertEqual(collect(FINAL)["contentSha256"], baseline["contentSha256"])

    def test_locked_readback_of_current_delta(self):
        from publish_store import seal
        write("UPDATE public.v5_move_bindings SET credential_sha256=repeat('c',64) WHERE user_id=2;")
        with self.assertRaisesRegex(Refused, "changed baseline"):
            seal(self.grant, self.batch, self.request["expires"])
        self.assertEqual(location(self.grant["cluster"]), DB)

    def test_wrong_role_or_grant(self):
        q, expected = self.request, self.expected
        for patch in ({"destination":"postgres"}, {"epoch":18}, {"receiptSha256":sha()},
                      {"edition":"commercial"}, {"expires":q["issued"]+301}, {"extra":True}):
            with self.assertRaises(Refused):
                validate(dict(q, **patch), expected, time.time())
        with self.assertRaises(Refused):
            validate(q, expected, q["expires"])
        validate(q, expected, q["expires"], status=True)
        packet = WORK / "publication.json"
        packet.write_bytes(canonical(dict(q, nonce=sha()))+b"\n")
        with self.assertRaisesRegex(Refused,"signature"):
            load_approved(packet, WORK/"publication.sig", Path("/work/key.pub"), self.grant["issuer"])
        with self.assertRaises(Refused):
            scope(self.grant, self.batch, self.grant["issuer"], sha())
        write("GRANT SELECT ON public.v5_move_bindings TO PUBLIC;")
        with self.assertRaisesRegex(Refused, "privileges"):
            self.apply()
        write("REVOKE SELECT ON public.v5_move_bindings FROM PUBLIC;")
        # An inherited writer, column-level write and wrong self are all fatal.
        write("CREATE ROLE unsafe; GRANT unsafe TO oc_v5_selfhost;")
        with self.assertRaisesRegex(Refused,"privileges"):
            self.apply()
        write("REVOKE unsafe FROM oc_v5_selfhost; GRANT UPDATE(epoch) ON public.v5_move_batches TO oc_v5_selfhost;")
        with self.assertRaisesRegex(Refused,"privileges"):
            self.apply()
        write("REVOKE UPDATE(epoch) ON public.v5_move_batches FROM oc_v5_selfhost;"
              "UPDATE public.compute_hosts SET name=NULL WHERE name='self';")
        with self.assertRaisesRegex(Refused,"identity"):
            self.apply()
        self.assertEqual(location(self.grant["cluster"]), DB)

    def test_source_style_owner_or_expiry(self):
        with self.assertRaisesRegex(Refused, "expired_approval"):
            publish(self.grant, self.batch, int(time.time())-1)
        self.assertEqual(pg(*CONN, "SELECT to_jsonb(has_table_privilege('oc_v5_selfhost',"
                            "'public.v5_move_batches','SELECT'));"), [False])
        write("ALTER TABLE public.v5_move_batches OWNER TO oc_v5_selfhost;")
        with self.assertRaisesRegex(Refused, "privileges"):
            self.apply()
        self.assertEqual(location(self.grant["cluster"]), DB)

    def test_database_conflict_and_drift(self):
        for k in ("oid", "system"):
            with self.assertRaises(Refused):
                location(dict(self.grant["cluster"], **{k:"123"}))
        write("INSERT INTO public.credit_ledger VALUES(1);")
        with self.assertRaisesRegex(Refused,"content changed"):
            self.apply()
        self.assertEqual(location(self.grant["cluster"]), DB)
        tool("createdb", FINAL)
        with self.assertRaisesRegex(Refused,"occupied"):
            self.apply()
        self.assertEqual(pg(*CONN,"SELECT count(*) FROM public.v5_move_batches;"),[1])


def run():
    check(os.geteuid()==0, "trusted administrator only")
    repo = HERE.parents[1]
    with tempfile.TemporaryDirectory(prefix="publish-pg-") as tmp:
        root = Path(tmp)
        script = root/"probe.cjs"
        sp.run([repo/"node_modules/.bin/esbuild","--bundle","--platform=node","--external:pg-native",
                "--format=cjs","--outfile="+str(script)],input=NODE.encode(),check=True,timeout=45,
               cwd=repo/"packages/commercial/src/agent-sandbox/v3supervisor")
        for name in unittest.defaultTestLoader.getTestCaseNames(Publication):
            work, empty = root/name, root/(name+"-empty")
            work.mkdir(mode=0o700)
            empty.mkdir(mode=0o700)
            cmd = sandbox(work, empty)
            for p, dst in ((HERE,"/code"),(LEDGER_PATH,"/ledger.sql"),(script,"/probe.cjs")):
                cmd[-4:-4] = ["--ro-bind",str(p),dst]
            cmd[-1] = "/code/test_publish.py"
            sp.run([*cmd,"-v","Publication."+name],env=ENV,cwd="/",check=True,timeout=150)


if __name__ == "__main__":
    if HERE == Path("/code"):
        unittest.main()
    else:
        run()
