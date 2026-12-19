"""No network, unit operations, service environment, or data directories."""
import concurrent.futures
import json
from pathlib import Path
import subprocess as sp
import tempfile
import unittest
from unittest.mock import patch

import rehearsal_ctl as ctl
from snapshot import Refused

REL = "a"*40
PAIR = {"source":"a"*64,"target":"b"*64}
RESULT = dict(servicesStable=True,cleaned=True,release=REL,canCutover=False,
              metrics=dict(peakMiB=509,peakTasks=17,oom=0),
              cases=[dict(case=k,missing=n,delivered=6-n,receipt="c"*64)
                     for k,n in zip(ctl.peer.CASES,(3,3,0,0))])


class Controller(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)/"lab"
        settings = self.root.parent/"profile"
        settings.write_text("V5SB_FULL_COMPRESS=zstd:9\nV5SB_R2_GPG_RECIPIENT=private-value\n")
        self.enterContext(patch.object(ctl,"PROFILE",settings))
        self.enterContext(patch.object(ctl,"STATE",self.root))
        self.enterContext(patch.object(ctl.peer,"policy",return_value=PAIR))
        self.launch = self.enterContext(patch.object(ctl,"launch"))
        self.enterContext(patch.object(ctl.sp,"check_output",return_value=b"ActiveState=active\n"))
        self.run = self.enterContext(patch.object(ctl.sp,"run",return_value=sp.CompletedProcess(
            [],3,b'{"capBytes":90,"usedBytes":80,"coexistBytes":161,"shortfallBytes":71}')))
        def lab(policy,release,web,phase):
            for k in ("isolation","transfer","restore","cleanup"):
                phase(k)
                self.assertEqual(ctl.current(REL,PAIR)[0]["phase"],k)
            return dict(RESULT)
        self.lab = self.enterContext(patch.object(ctl.peer,"rehearse",side_effect=lab))

    def test_disabled_does_not_create_or_contact_anything(self):
        self.assertEqual(ctl.start(REL,None)["state"],"unconfigured")
        self.assertEqual(ctl.current(REL,PAIR)[0]["state"],"idle")
        self.assertFalse(self.root.exists())
        self.launch.assert_not_called()
        self.lab.assert_not_called()
        self.run.assert_not_called()

    def test_concurrent_clicks_single_launch_history_and_proof_drift(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            starts = list(pool.map(lambda _:ctl.start(REL,PAIR),range(10)))
        self.assertTrue(all(r==starts[0] for r in starts))
        token=starts[0]["runId"]
        self.launch.assert_called_once_with(token)
        with self.assertRaises(Refused):
            ctl.worker(REL,"f"*32,PAIR)
        with self.assertRaises(Refused):
            ctl.worker("d"*40,token,PAIR)
        self.assertEqual(ctl.worker(REL,token,PAIR),0)
        self.lab.assert_called_once()
        self.assertEqual(self.run.call_args.args[0][-1],"capacity")
        env = self.run.call_args.kwargs["env"]
        self.assertEqual(env["V5SB_FULL_COMPRESS"],"zstd:9")
        self.assertNotIn("V5SB_R2_GPG_RECIPIENT",env)
        row=ctl.start("d"*40,PAIR)
        self.assertEqual(row["state"],"passed")
        self.assertEqual(row["release"],"d"*40)
        self.assertEqual(row["runRelease"],REL)
        self.assertEqual(row["capacity"]["shortfallBytes"],71)
        self.assertFalse(row["canCutover"])
        self.assertNotIn(PAIR["target"],json.dumps(row))
        self.assertEqual(ctl.current(REL,dict(PAIR,target="e"*64))[0]["state"],"idle")
        self.launch.assert_called_once()
        path=self.root/(token+".json")
        data=json.loads(path.read_bytes())
        data["cases"][0]["receipt"]="1"*64
        path.write_text(json.dumps(data))
        with self.assertRaises(Refused):
            ctl.current(REL,PAIR)

    def test_lost_launch_never_retry_or_assume_success(self):
        self.launch.side_effect=sp.TimeoutExpired("unit",6)
        with self.assertRaises(sp.TimeoutExpired):
            ctl.start(REL,PAIR)
        row,started=ctl.current(REL,PAIR)
        self.assertEqual(row["state"],"starting")
        with patch.object(ctl.time,"time",return_value=started+60), \
                patch.object(ctl.sp,"check_output",return_value=b"ActiveState=inactive\n"):
            self.assertEqual(ctl.start(REL,PAIR)["state"],"interrupted")
        self.launch.assert_called_once()

    def test_partial_remote_failure_never_green_or_leaks_error(self):
        self.lab.side_effect=ValueError("private diagnostic")
        row=ctl.start(REL,PAIR)
        self.assertEqual(ctl.worker(REL,row["runId"],PAIR),1)
        result=ctl.current(REL,PAIR)[0]
        self.assertEqual(result["state"],"failed")
        self.assertIsNone(result["evidence"])
        self.assertNotIn("private diagnostic",json.dumps(result))
        with self.assertRaises(Refused):
            ctl.worker(REL,row["runId"],PAIR)

    def test_no_implicit_credit_or_cleanup(self):
        for change in (dict(servicesStable=False),dict(cleaned=False),dict(canCutover=True),
                       dict(cases=RESULT["cases"][:2]),dict(cases=RESULT["cases"][::-1]),
                       dict(metrics=dict(peakMiB=3,peakTasks=300,oom=1))):
            with self.assertRaises(Refused):
                ctl.summary(dict(RESULT,**change))
        with self.assertRaises(Refused):
            ctl.peer.metrics({"memory.events":"oom 0\noom_kill 1","memory.peak":"12","pids.peak":"3"})
        self.run.return_value=sp.CompletedProcess([],4,b"{}")
        self.assertIsNone(ctl.capacity())


if __name__=="__main__":
    unittest.main()
