"""Real Cursor FS writer, synthetic files and PG16. Never call the recovery worker."""
import json
from pathlib import Path
import subprocess as sp
import tempfile
import unittest

import outbox_proof as proof
from restore_lab import ENV, restore
from snapshot import Refused, canonical, digest
from test_target import HERE, BLOB, SHA, synthetic_pg

# The writer receives only an empty temporary directory. No pricing service,
# pool, scanner, model call, billing transaction or real customer identifiers.
WRITER = """
import {openCursorExternalApiOutbox} from './packages/commercial/src/billing/cursorExternalApiOutbox.ts'
const dir=process.argv[1]
const box=await openCursorExternalApiOutbox({directory:dir})
const modelId="cursor-synthetic"
const stamp="2026-12-01T01:02:03.000Z"
for (let i=1;i<=14;i++) {
 const charge=i===5 ? "0" : "12"
 const base={schema:1,phase:"intent",billingId:String(i).padStart(32,"0"),userId:"2",
   accountId:"17",modelId,apiKeyId:"9",sessionId:"synthetic-session",turnKey:"turn",
   parentSessionId:null,parentTurnKey:null,delegateAgentId:null,createdAt:stamp,
   basis:{modelId,displayName:"Synthetic",inputPerMtok:"1500",outputPerMtok:"7500",
     cacheReadPerMtok:"150",cacheWritePerMtok:"1875",catalogMultiplier:"1.000",
     settleSurcharge:null,capturedAt:stamp}}
 await box.writeIntent(base)
 if(i===1 || i===13) continue
 await box.writeReady({...base,phase:"ready",sealedAt:stamp,engineStatus:"success",terminalCode:null,
   plan:{costCredits:charge,settleStatus:"success",snapshotJson:JSON.stringify({model_id:modelId})},
   usage:{input_tokens:10,output_tokens:4,cache_read_input_tokens:1,cache_creation_input_tokens:2}})
}
"""

# Exercise the writer's exact usage and four-bucket ledger field names.
SQL = """
ALTER TABLE public.usage_records
 ADD request_id text, ADD user_id bigint, ADD account_id bigint, ADD api_key_id bigint,
 ADD model text, ADD mode text, ADD session_id text, ADD turn_key text,
 ADD parent_turn_key text, ADD parent_session_id text, ADD delegate_agent_id text,
 ADD status text, ADD cost_credits bigint, ADD price_snapshot jsonb,
 ADD input_tokens bigint, ADD output_tokens bigint, ADD cache_read_tokens bigint,
 ADD cache_write_tokens bigint, ADD org_id bigint, ADD ledger_id bigint;
ALTER TABLE public.credit_ledger
 ADD user_id bigint, ADD delta bigint, ADD reason text, ADD bucket text,
 ADD ref_type text, ADD ref_id text, ADD org_id bigint;
INSERT INTO public.usage_records
 SELECT i, lpad(i::text,32,'0'), 2,17,9,'cursor-synthetic','chat','synthetic-session','turn',
   NULL,NULL,NULL,'success',12,'{"model_id":"cursor-synthetic"}'::jsonb,10,4,1,2,99,i
 FROM generate_series(3,14) i;
INSERT INTO public.credit_ledger
 SELECT i,2,-12,'chat','wallet','usage_record',i::text,NULL FROM generate_series(3,14) i WHERE i<>5;
-- #3 regular, #4 split across 4 buckets, #5 exact zero; the rest are ambiguous.
UPDATE public.credit_ledger SET delta=-3 WHERE id=4;
INSERT INTO public.credit_ledger VALUES
 (104,2,-2,'chat','period','usage_record','4',NULL),
 (105,2,-3,'chat','org_wallet','usage_record','4',99),
 (106,2,-4,'chat','org_period','usage_record','4',99);
UPDATE public.usage_records SET cost_credits=0,ledger_id=NULL WHERE id=5;
UPDATE public.usage_records SET user_id=5 WHERE id=6;
UPDATE public.usage_records SET price_snapshot='{}' WHERE id=7;
UPDATE public.credit_ledger SET bucket='org_period',org_id=98 WHERE id=8;
UPDATE public.credit_ledger SET delta=-11 WHERE id=9;
UPDATE public.credit_ledger SET user_id=5 WHERE id=10;
UPDATE public.usage_records SET ledger_id=3 WHERE id=11;
UPDATE public.usage_records SET cache_write_tokens=3 WHERE id=12;
INSERT INTO public.usage_records(id,request_id,user_id) VALUES(114,lpad('14',32,'0'),5);
"""


class Pending(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.payload = self.root/"frozen"
        self.folder = self.payload/"host"/proof.NAME
        self.folder.mkdir(parents=True)
        (self.payload/"handoff").mkdir()
        self.ctx = {"edition":"selfhost", "checkpoint":"offline-test-1"}

    def test_actual_writer_commit_matching_and_preservation(self):
        sp.run(["node","--import","tsx","--input-type=module","-e",WRITER,str(self.folder)],
               cwd=HERE.parents[1], env=ENV, check=True, timeout=90)
        cas = self.payload/"objects"/SHA[:2]
        cas.mkdir(parents=True)
        (cas/SHA).write_bytes(BLOB)
        dump, base = synthetic_pg(self.root, extra_sql=SQL)
        (self.payload/"db.dump").write_bytes(dump)
        before = {f.name: digest(f.read_bytes()) for f in self.folder.iterdir()}
        scope, requests = proof.inspect(self.payload, self.ctx)
        self.assertEqual(scope["files"], 14)
        result = restore(self.payload, self.root, [2, 5], base, outbox=(scope, requests))["outbox"]
        self.assertEqual(result, proof.result(scope, ["intent","ready"]+["matched"]*3+["conflict"]*9))
        self.assertEqual(result["counts"], {"intent":1,"ready":1,"matched":3,"conflict":9})
        self.assertFalse(result["clear"])
        self.assertNotIn("synthetic-session", str(result))
        self.assertNotIn("cursor-synthetic", str(result))
        for name in before:
            self.assertNotIn(name[:-5], str(result))
        self.assertEqual(before, {f.name: digest(f.read_bytes()) for f in self.folder.iterdir()})
        proof.validate(self.ctx, scope, result)
        self.assertEqual(result["ordered"], "irmmm"+"c"*9)
        with self.assertRaises(Refused):
            proof.validate(self.ctx, scope, dict(result, ordered="ri"+result["ordered"][2:]))
        for fake in (result, dict(result,clear=True),proof.result(proof.inventory(self.ctx,True,[]),[])):
            with self.assertRaisesRegex(Refused, "unresolved"):
                proof.validate(self.ctx, scope, fake, require_clear=True)

    def test_missing_disabled_mixed_checkpoint_and_empty(self):
        scope, requests = proof.inspect(self.payload, self.ctx)
        self.assertEqual(requests, [])
        proof.validate(self.ctx, scope, proof.result(scope, []), require_clear=True)
        with self.assertRaises(Refused):
            proof.validate(dict(self.ctx,checkpoint="other"), scope, proof.result(scope, []), require_clear=True)
        marker = self.payload/"handoff"/proof.DISABLED
        commercial = dict(self.ctx,edition="commercial")
        marker.write_bytes(canonical(dict(commercial,domain=proof.DOMAIN,enabled=False)))
        with self.assertRaises(Refused):
            proof.inspect(self.payload, commercial)
        self.folder.rmdir()
        scope, _ = proof.inspect(self.payload, commercial)
        self.assertFalse(scope["enabled"])
        proof.validate(commercial, scope, proof.result(scope, []), require_clear=True)
        for ctx in (self.ctx, dict(commercial,checkpoint="other")):
            with self.assertRaises(Refused):
                proof.inspect(self.payload, ctx)
            with self.assertRaises(Refused):
                proof.validate(ctx, scope, proof.result(scope, []), require_clear=True)
        marker.unlink()
        with self.assertRaises(Refused):
            proof.inspect(self.payload, commercial)

    def test_unknown_entries_aliases_and_corrupt_evidence(self):
        entry = self.folder/("a"*32+".json")
        secret = self.root/"private"
        secret.write_text("must not be rendered")
        for raw in [b"{}",b"x"*65537,b'{"schema":1,"schema":1}',b"not-json",
                    canonical({"phase":"intent","schema":1,"billingId":"b"*32})]:
            entry.write_bytes(raw)
            with self.assertRaises(Refused):
                proof.inspect(self.payload, self.ctx)
        entry.unlink()
        entry.symlink_to(secret)
        with self.assertRaises(Refused):
            proof.inspect(self.payload, self.ctx)
        entry.unlink()
        entry.hardlink_to(secret)
        with self.assertRaises(Refused):
            proof.inspect(self.payload, self.ctx)
        entry.unlink()
        (self.folder/".inflight.tmp").write_text("x")
        with self.assertRaisesRegex(Refused,"unknown"):
            proof.inspect(self.payload,self.ctx)


if __name__ == "__main__":
    unittest.main()
