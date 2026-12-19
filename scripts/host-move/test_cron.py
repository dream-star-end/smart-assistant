"""Offline timer receipts: exercise the real gateway writer in a synthetic home."""
import json
import os
from pathlib import Path
import subprocess as sp
import tempfile
import unittest

import cron_proof as cron
from snapshot import Refused, digest

WRITER = """
import {cronDeliveryId} from './packages/gateway/src/cronTypes.ts'
import * as store from './packages/gateway/src/cronStore.ts'
import assert from 'node:assert/strict'
assert.equal(store.OCCURRENCE_DIR,process.env.OPENCLAUDE_HOME+'/cron/occurrences')
const date = 30000210
const record=(jobId,state)=>({version:1,jobId,state,dueMinuteKey:date,sessionKey:'private-session',
  tapeEvents:0,schedule:'* * * * *',updatedAt:Date.now(),deliveryId:cronDeliveryId(jobId,date)})
const sent=record('sent-私密','completed')
const lost=record('lost','executing')
const pending=record('pending','delivery_pending')
const confirm=record('confirm','executing')
store.settleOccurrence(sent)
store.appendOccurrenceTape(lost.deliveryId,{tool:'private-tool',message:'private-message'})
store.writeOccurrence({...lost,tapeEvents:1})
store.writeOccurrence(pending)
store.writePendingConfirmationNotice({job:{id:confirm.jobId},deliveryContext:confirm})
store.settleOccurrence(confirm,'needs_confirmation')
const retry={...sent,phase:'delivery',outputFile:'fixture',failures:1,nextAttemptAt:1,code:'TRANSPORT'}
await store.saveRetryState(new Map([[sent.jobId,retry]]))
await store.saveLastRun({[sent.jobId]:date,[confirm.jobId]:date})
"""

class CronTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="offline-cron-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.ctx = {"uids":[2,5], "edition":"selfhost", "checkpoint":"synthetic"}
        self.home = self.root/"volumes/2/data"
        self.other = self.root/"volumes/5/data"
        self.home.mkdir(parents=True)
        self.other.mkdir(parents=True)
        self.manifest = "b"*64
        self.key = cron.delivery("demo", 123)
        self.body = {"version":1,"jobId":"demo","dueMinuteKey":123,"schedule":"0 2 * * *",
                     "state":"delivered","sessionKey":"private","deliveryId":self.key}

    def put(self, name, obj):
        path = self.home/"cron"/name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(obj))
        return path

    def inspect(self):
        return cron.inspect(self.root, self.ctx, self.manifest)

    def validate(self, result):
        cron.validate(self.ctx, {"manifestSha256":self.manifest, "cron":result}, {"cron":result})

    def test_actual_writer_does_not_authorize_replay(self):
        repo = Path(__file__).resolve().parents[2]
        sp.run(["node","--import","tsx","--input-type=module","-e",WRITER],
               env=dict(PATH=os.environ["PATH"],HOME=str(self.root),OPENCLAUDE_HOME=str(self.home)),
               cwd=repo, stdin=sp.DEVNULL, check=True, timeout=60)
        def frozen():
            return {p.name:digest(p.read_bytes()) for p in self.home.rglob("*") if p.is_file()}
        before = frozen()
        result = self.inspect()
        self.assertEqual(result["counts"], dict(dict.fromkeys(cron.FIELDS,0),active=2,settled=2,
            needsConfirmation=1,notices=1,retryDelivery=1,settledRetries=1,tapes=1))
        self.assertFalse(result["durableClear"])
        self.assertFalse(result["windowVerified"])
        for token in ("sent-","私密","private","lost","TRANSPORT","cron."):
            self.assertNotIn(token,str(result))
        with self.assertRaisesRegex(Refused,"unresolved"):
            self.validate(result)
        self.assertEqual(self.inspect(),result)
        self.assertEqual(before,frozen())

    def test_notices_tapes_and_retries_are_tenant_local(self):
        self.put("occurrences-settled/"+self.key+".json",self.body)
        self.put("last-run.json",{"demo":123})
        clear = self.inspect()
        self.validate(clear)
        self.assertFalse(clear["windowVerified"])
        self.home = self.other
        self.put("occurrence-tapes/"+self.key+".jsonl",{"event":"not a receipt"})
        self.put("retry-state.json",{"demo":{"dueMinuteKey":123,"phase":"execution"}})
        evidence = self.inspect()
        self.assertEqual(evidence["counts"]["settledRetries"],0)
        self.assertEqual(evidence["counts"]["orphanTapes"],1)
        self.assertEqual(evidence["counts"]["retryExecution"],1)
        with self.assertRaises(Refused):
            self.validate(evidence)
        self.put("occurrences/"+self.key+".json",dict(self.body,state="prepared"))
        self.assertEqual(self.inspect()["counts"]["both"],0)

    def test_contradictory_or_incomplete_receipt(self):
        self.put("occurrences-settled/"+self.key+".json",self.body)
        self.put("last-run.json",{"demo":122})
        self.assertEqual(self.inspect()["counts"]["watermarkBehind"],1)
        self.put("occurrences/"+self.key+".json",dict(self.body,state="completed"))
        result = self.inspect()
        self.assertEqual(result["counts"]["both"],1)
        for fake in (result,dict(result,durableClear=True),dict(result,counts=dict(result["counts"],both=False))):
            with self.assertRaises(Refused):
                self.validate(fake)

    def test_identity_and_corruption_fail_closed(self):
        name="occurrences-settled/"+self.key+".json"
        for change in (dict(dueMinuteKey=124),dict(jobId="other"),dict(state="completed"),
                       dict(version=True),dict(deliveryId="different"),dict(dueMinuteKey=0.5)):
            self.put(name,dict(self.body,**change))
            with self.assertRaises(Refused):
                self.inspect()
        f=self.put(name,self.body)
        f.write_text('{"version":1,"version":1,'+json.dumps(self.body)[1:])
        with self.assertRaises(Refused):
            self.inspect()
        f.unlink()
        f.symlink_to(self.root/"never-read")
        with self.assertRaises(Refused):
            self.inspect()
        f.unlink()
        self.put("retry-state.json",{"demo":{"deliveryId":self.key,"dueMinuteKey":124}})
        with self.assertRaises(Refused):
            self.inspect()

    def test_digest_scope_and_unsafe_paths(self):
        evidence=self.inspect()
        self.validate(evidence)
        self.manifest="9"*64
        with self.assertRaises(Refused):
            self.validate(evidence)
        self.assertNotEqual(evidence,self.inspect())
        (self.home/"cron").symlink_to(self.other)
        with self.assertRaises(Refused):
            self.inspect()


if __name__ == "__main__":
    unittest.main()
