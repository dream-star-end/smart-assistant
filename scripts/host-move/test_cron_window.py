"""No live config or effects. Use the real gateway matcher on immutable fixtures."""
import copy
import json
from pathlib import Path
import subprocess as sp
import tempfile
import unittest

import cron_proof
import cron_window
import cron_window_proof as proof
from proofs import key_bytes, pin
from snapshot import Refused, canonical, digest


class Window(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="frozen-window-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.one = self.root/"volumes/2/data"
        self.two = self.root/"volumes/5/data"
        for path in (self.one,self.two):
            path.mkdir(parents=True)
        self.start = 1893456000  # 2030-01-01 00:00 UTC
        self.plan = dict(instance="1"*64,edition="selfhost",epoch=5,source="2"*64,
                         target="3"*64,job="4"*64,kitSha256="5"*64,release="a"*40,
                         scopeSha256="6"*64,windowStart=self.start,windowEnd=self.start+180)
        self.ctx = dict(version=1,edition="selfhost",checkpoint="offline",source="2"*64,
                        target="3"*64,release="a"*40,fenceSha256="7"*64,uids=[2,5],
                        planSha256=digest(canonical(self.plan)))
        self.manifest = "8"*64
        self.policy = [dict(uid=2,timeZone="Asia/Taipei",catchupMinutes=0,seedDefaults=False),
                       dict(uid=5,timeZone="UTC",catchupMinutes=0,seedDefaults=False)]

    def jobs(self, home, *jobs):
        (home/"cron.yaml").write_bytes(canonical({"jobs":list(jobs)}))

    def read(self):
        return cron_window.evaluate(self.root,self.ctx,self.manifest,self.plan,self.policy)

    def receipt(self, home, job, minute, state="delivered"):
        key=cron_proof.delivery(job["id"], minute)
        folder=home/"cron/occurrences-settled"
        folder.mkdir(parents=True, exist_ok=True)
        (folder/(key+".json")).write_bytes(canonical(dict(
            version=1,deliveryId=key,jobId=job["id"],dueMinuteKey=minute,
            state=state,schedule=job["schedule"],sessionKey="secret-destination")))
        (home/"cron/last-run.json").write_bytes(canonical({job["id"]:minute}))

    def test_window_is_half_open_and_receipts_are_per_owner(self):
        job=dict(id="private-schedule",schedule="0,3 8 * * *",prompt="never-dispatch-this")
        self.jobs(self.one, job, dict(id="off",enabled=False,schedule="* * * * *"))
        self.jobs(self.two, job)
        missing = self.read()
        self.assertEqual(missing["counts"]["due"],1)
        self.assertEqual(missing["counts"]["disabled"],1)
        self.assertEqual(missing["counts"]["missing"],1)
        self.assertFalse(missing["accounted"])
        self.receipt(self.two,job,self.start//60)
        self.assertEqual(self.read()["counts"]["missing"],1)
        self.receipt(self.one,job,self.start//60)
        ok=self.read()
        self.assertTrue(ok["accounted"])
        self.assertFalse(ok["canCutover"])
        self.assertEqual(ok["counts"]["delivered"],1)
        self.assertEqual(ok,self.read())
        for word in ("secret-destination","private-schedule","never-dispatch-this"):
            self.assertNotIn(word,str(ok))
        self.receipt(self.one,job,self.start//60,"delivery_terminal")
        self.assertEqual(self.read()["counts"]["terminalFailure"],1)
        self.jobs(self.one,dict(job,schedule="0 8 * * *"))
        self.assertEqual(self.read()["counts"]["conflicts"],1)

    def test_no_merge_on_high_frequency_and_watermark_not_proof(self):
        job=dict(id="minute",schedule="* * * * *")
        self.jobs(self.one,job)
        self.receipt(self.one,job,self.start//60+2)
        result=self.read()
        self.assertEqual(result["counts"]["watermarkOnly"],2)
        self.assertEqual(result["counts"]["delivered"],1)
        self.assertFalse(result["accounted"])

    def test_opening_catchup_and_seed_defaults_require_decisions(self):
        self.policy[0]["catchupMinutes"]=15
        self.policy[1]["seedDefaults"]=True
        self.jobs(self.one, dict(id="deferred",schedule="59 7 * * *",oneshot=True))
        result=self.read()
        self.assertTrue(all(result["counts"][k]==1 for k in
                            ("catchup","due","missing","resumeCandidate","seedUnknown")))
        self.assertFalse(result["accounted"])
        self.jobs(self.one,dict(id="new",schedule="59 7 * * *",createdAt=self.start*1000))
        self.assertEqual(self.read()["counts"]["due"],0)

    def test_ambiguous_schedule_or_policy_never_returns_green(self):
        self.policy.reverse()
        with self.assertRaises(Refused):
            self.read()
        self.policy.reverse()
        self.policy[0]["timeZone"]="Not/AZone"
        with self.assertRaises(Refused):
            self.read()
        self.policy[0]["timeZone"]="Asia/Taipei"
        for yaml in ("jobs: not-a-list", "jobs: []\njobs: []",
                     "jobs:\n- &clone {id: a, schedule: '* * * * *'}\n- *clone",
                     "jobs: [{id: x, schedule: '60 * * * *'}]",
                     "jobs: [{id: x, schedule: '* * * * *'}, {id: x, schedule: '* * * * *'}]"):
            (self.one/"cron.yaml").write_text(yaml)
            with self.assertRaises(Refused):
                self.read()
        self.plan["windowEnd"]+=60
        with self.assertRaises(Refused):
            self.read()

    def test_real_seal_cannot_be_reused_changed_or_silently_omitted(self):
        private, pub, message = (self.root/n for n in ("key","pub","window"))
        sp.run(["openssl","genpkey","-algorithm","Ed25519","-out",private],check=True)
        sp.run(["openssl","pkey","-in",private,"-pubout","-out",pub],check=True)
        def packet(body):
            message.write_bytes(canonical(body)+b"\n")
            signature=sp.check_output(["openssl","pkeyutl","-sign","-rawin","-inkey",
                                       private,"-in",message])
            return {"cronWindow":body,"manifestSha256":self.manifest,
                    "cron":cron_proof.inspect(self.root,self.ctx,self.manifest),
                    "kitSha256":self.plan["kitSha256"],"publisher":pin(pub),
                    "cronWindowKey":key_bytes(pub).hex(),"cronWindowSig":signature.hex()}
        body=self.read()
        request=packet(body)
        observed={"cronWindow":body}
        proof.validate(self.ctx,request,observed,self.plan)
        with self.assertRaises(Refused):
            proof.validate(self.ctx,request,observed,dict(self.plan,windowEnd=self.start+240))
        for key,value in (("manifestSha256","d"*64),("kitSha256","e"*64),
                          ("cronWindowSig","0"*128),("publisher","b"*64)):
            with self.assertRaises(Refused):
                proof.validate(self.ctx,dict(request,**{key:value}),observed)
        bad=copy.deepcopy(body)
        bad["counts"]["delivered"]=True
        with self.assertRaises(Refused):
            proof.validate(self.ctx,packet(bad),{"cronWindow":bad})
        del request["cronWindow"]
        with self.assertRaisesRegex(Refused,"required"):
            proof.validate(self.ctx,request,{})
        self.jobs(self.one,dict(id="unsettled",schedule="* * * * *"))
        blocked=self.read()
        with self.assertRaisesRegex(Refused,"unresolved"):
            proof.validate(self.ctx,packet(blocked),{"cronWindow":blocked})


if __name__ == "__main__":
    unittest.main()
