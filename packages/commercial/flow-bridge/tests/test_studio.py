"""Offline bridge tests. No daemon, browser data, upstream connection or API key."""
import importlib.util
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

BASE = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("flow_bridge", BASE / "flow_bridge.py")
bridge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bridge)


class StudioTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.job = dict(job_id="testjob", job_nonce="not-in-container", kind="video",
                        model="veo-lite", mode="t2v", duration_sec=8, aspect="16:9",
                        prompt="blue sky", max_flow_credits=10, timeout_sec=180,
                        source_refs=[], studio_browser=True)
        self.client = Mock(studio=("driver", "program"))
        self.client.call.return_value = {"cancel": False}
        self.a = bridge.Assignment(self.client, self.job, threading.Event(), 5, bridge.LIMITS)
        self.a.invoke = Mock(side_effect=AssertionError("unexpected legacy execution"))
        self.a.cancel.wait = Mock()
        self.ready = dict(code="READY", project="project_x", quote=10)

    def run_job(self):
        return self.a.generate("legacy", "default", self.root)

    def test_opt_in_is_local_only(self):
        with patch.dict(bridge.os.environ, {}, clear=True):
            self.assertIsNone(bridge.studio_programs("http://127.0.0.1:18790"))
            bridge.os.environ["OC_FLOW_STUDIO_BROWSER"] = "1"
            with self.assertRaises(bridge.Failure):
                bridge.studio_programs("https://example.org")
            self.assertTrue(bridge.studio_programs("http://127.0.0.1:18790"))
        self.client.studio = None
        with self.assertRaisesRegex(bridge.Failure, "OFFLINE"):
            self.run_job()

    def test_busy_login_consent_over_cap(self):
        for reply, error in [({"code": "LOGIN"}, "LOGIN"), ({"code": "BUSY"}, "BUSY"),
                             ({"code": "CONSENT"}, "EXIT_46"), ({**self.ready, "quote": 11}, "SETUP")]:
            self.a.studio_action = Mock(return_value=reply)
            with self.assertRaisesRegex(bridge.Failure, error):
                self.run_job()
            self.a.studio_action.assert_called_once()
            self.client.call.assert_not_called()

    def test_cancel_between_ready_and_submit(self):
        self.a.studio_action = Mock(return_value=self.ready)
        self.client.call.return_value = {"cancel": True}
        with self.assertRaises(bridge.Cancelled):
            self.run_job()
        self.a.studio_action.assert_called_once()

    def test_ambiguous_after_click_never_replays(self):
        self.a.studio_action = Mock(side_effect=[self.ready, {"code": "SENT", "before": 0}, OSError()])
        with self.assertRaisesRegex(bridge.Failure, "UNCERTAIN"):
            self.run_job()
        self.assertEqual(self.a.studio_action.call_count, 3)

    def test_framing_single_submit_and_chunk_delivery(self):
        # Exercise the real parent wire and bounded media receiver with an isolated
        # fake child instead of docker. This includes one read-only collect retry.
        self.client.studio = ("""
import json,sys
req=json.loads(sys.stdin.buffer.readline())
j=req['job']
assert 'job_nonce' not in j and 'token' not in j
if j['step']=='prepare':
    assert 'prompt' not in j and j['cap']==10
    print(json.dumps(dict(code='READY',quote=5,project='project_x')))
elif j['step']=='submit':
    assert j['quote']==5 and j['project']=='project_x'
    print(json.dumps(dict(code='SENT',before=8)))
else:
    assert j['step']=='collect' and j['before']==8
    if sys.argv[1]=='3':
        print(json.dumps(dict(code='WAIT')))
    else:
        print(json.dumps(dict(code='OK')),flush=True)
        sys.stdout.buffer.write(b'1234ftypvideo')
""", "program")
        popen = subprocess.Popen
        calls = []

        def launch(cmd, **kwargs):
            self.assertEqual(cmd[:9], ["/usr/bin/docker", "exec", "-i", "--user", "1000",
                                       "oc-v5-u3", "/usr/bin/python3", "-I", "-B"])
            calls.append(cmd)
            return popen(cmd[6:] + [str(len(calls))], **kwargs)

        with patch.object(bridge.subprocess, "Popen", launch):
            result = self.run_job()
        self.assertEqual(len(calls), 4)
        self.assertEqual(result["flow_project_id"], "project_x")
        self.assertEqual(result["flow_credits"], 5)
        self.assertEqual(result["files"][0]["mime"], "video/mp4")
        self.assertEqual(self.client.call.call_args.args[0], "PUT")
        self.assertEqual(self.client.call.call_args.args[2], b"1234ftypvideo")
