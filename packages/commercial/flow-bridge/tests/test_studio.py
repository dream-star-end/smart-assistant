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
            for bad in (
                "https://example.org",
                "https://127.0.0.1:443",
                "http://10.0.0.1:80",
                "http://localhost:18790",
                "http://127.0.0.1",
                "http://127.0.0.1:0",
                "http://127.0.0.1:70000",
                "http://127.0.0.1:80/extra",
                "http://user@127.0.0.1:80",
            ):
                with self.subTest(bad=bad):
                    with self.assertRaises(bridge.Failure):
                        bridge.studio_programs(bad)
            for good in ("http://127.0.0.1:18790", "http://127.0.0.1:80", "http://127.0.0.1:18792"):
                with self.subTest(good=good):
                    self.assertTrue(bridge.studio_programs(good))
        self.client.studio = None
        with self.assertRaisesRegex(bridge.Failure, "OFFLINE"):
            self.run_job()

    def test_pool_container_validation_and_host_header(self):
        with patch.dict(bridge.os.environ, {}, clear=True):
            self.assertEqual(bridge.resolve_pool_container(), "oc-v5-u3")
            bridge.os.environ["OC_FLOW_POOL_CONTAINER"] = "oc-v5-u900001"
            self.assertEqual(bridge.resolve_pool_container(), "oc-v5-u900001")
            self.assertEqual(bridge.resolve_pool_container("oc-v5-u42"), "oc-v5-u42")
            for bad in ("", "oc-v5-u0", "oc-v5-u01", "oc-v5-u3;id", "oc-v5-u12345678901", "other"):
                with self.subTest(bad=bad):
                    with self.assertRaises(bridge.Failure):
                        bridge.resolve_pool_container(bad)

        # studio_action uses custom client.pool_container
        self.client.pool_container = "oc-v5-u900001"
        self.client.studio = ("import json; print(json.dumps({'code': 'READY'}))", "program")
        seen_cmds = []
        popen = subprocess.Popen

        def launch(cmd, **kwargs):
            seen_cmds.append(cmd)
            return popen(cmd[6:], **kwargs)

        with patch.object(bridge.subprocess, "Popen", launch):
            res = self.a.studio_action({"step": "prepare"}, [], self.root / "out.png")
        self.assertEqual(res["code"], "READY")
        self.assertEqual(seen_cmds[0][:6], ["/usr/bin/docker", "exec", "-i", "--user", "1000", "oc-v5-u900001"])

        # Host header validation & transmission over loopback HTTP
        self.assertEqual(bridge.validate_host_header("claudeai.chat"), "claudeai.chat")
        self.assertEqual(bridge.validate_host_header("claudeai.chat:443"), "claudeai.chat:443")
        self.assertIsNone(bridge.validate_host_header(None))
        for bad_host in ("bad host", "a\r\nb", "http://claudeai.chat", "claudeai.chat:99999", "-bad.com"):
            with self.subTest(bad_host=bad_host):
                with self.assertRaises(bridge.Failure):
                    bridge.validate_host_header(bad_host)

        from http.server import BaseHTTPRequestHandler, HTTPServer
        received_hosts = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                received_hosts.append(self.headers.get("Host"))
                self.send_response(204)
                self.end_headers()

            def log_message(self, *args):
                pass

        srv = HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.handle_request, daemon=True)
        t.start()
        try:
            with patch.dict(bridge.os.environ, {"OC_FLOW_STUDIO_BROWSER": "1"}, clear=True):
                c = bridge.Client(
                    f"http://127.0.0.1:{port}",
                    "fbr_" + "a" * 30,
                    pool_container="oc-v5-u900001",
                    host_header="claudeai.chat",
                )
                self.assertEqual(c.pool_container, "oc-v5-u900001")
                self.assertEqual(c.host_header, "claudeai.chat")
                self.assertIsNotNone(c.studio)
                c.call("POST", "/poll", {})
        finally:
            t.join(timeout=5)
            srv.server_close()
        self.assertEqual(received_hosts, ["claudeai.chat"])

    def test_only_sealed_empty_pool_preflight_is_reported(self):
        self.job['pool_slot'] = 2
        self.a.studio_action = Mock(return_value=dict(code="SETUP", project="project_test", empty_seal="d"*64))
        result = self.run_job()
        self.assertFalse(result["ok"])
        self.assertEqual(result["flow_project_id"], "project_test")
        self.assertEqual(result["empty_seal"], "d"*64)
        self.a.studio_action.assert_called_once()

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

    def test_large_first_frame_survives_slow_reader_without_relaunch(self):
        # A cold docker exec can take longer than our 500ms cancellation tick.
        self.client.studio = ("""
import sys, json, time, hashlib
time.sleep(0.8)
req = json.loads(sys.stdin.buffer.readline())
assert req['job']['step'] == 'prepare'
data = sys.stdin.buffer.read()
print(json.dumps(dict(code='READY', digest=hashlib.sha256(data).hexdigest())))
""", "program")
        src = self.root / 'first.png'
        src.write_bytes(bytes(range(256)) * 8192)
        self.a.deadline = bridge.time.monotonic() + 5
        popen = subprocess.Popen
        with patch.object(bridge.subprocess, 'Popen',
                          side_effect=lambda cmd, **kw: popen(cmd[6:], **kw)) as launch:
            result = self.a.studio_action(dict(step='prepare'), [src], self.root / 'clip.mp4')
        launch.assert_called_once()
        self.assertEqual(result['digest'], bridge.hashlib.sha256(src.read_bytes()).hexdigest())

    def test_collect_only_recovers_same_assignment_after_driver_and_download_failures(self):
        self.job.update(pool_slot=2)
        calls = []
        replies = iter([self.ready, dict(code="SENT", before=0), dict(code="WAIT", stage="tile"),
                        dict(code="RETRY", stage="driver"), dict(code="WAIT", stage="controls"),
                        dict(code="RETRY", stage="transfer"), dict(code="OK")])

        def action(params, sources, output):
            calls.append(params.copy())
            reply = next(replies)
            if reply["code"] == "OK":
                output.write_bytes(b"1234ftypvideo")
            return reply

        self.a.studio_action = action
        with self.assertLogs(bridge.LOG, "INFO") as logs:
            result = self.run_job()
        self.assertEqual(result["files"][0]["mime"], "video/mp4")
        self.assertEqual(result["flow_credits"], 10)
        self.assertEqual([c["step"] for c in calls], ["prepare", "submit"] + ["collect"]*5)
        self.assertEqual(len({c["marker"] for c in calls}), 1)
        for c in calls[2:]:
            self.assertEqual((c["slot"], c["project"], c["before"]), (2, "project_x", 0))
            self.assertNotIn("prompt", c)
            self.assertEqual(c["deadline"], calls[0]["deadline"])
        log = "\n".join(logs.output)
        self.assertIn("stage=driver", log)
        self.assertIn("stage=transfer", log)
        self.assertNotIn("project_x", log)
        self.assertNotIn(calls[0]["marker"], log)

    def test_collect_budget_does_not_reset_on_wait_or_accept_untrusted_stages(self):
        retry = dict(code="RETRY", stage="download")
        for tail in ([retry, dict(code="WAIT"), retry, retry], [dict(code="RETRY", stage="download\nprivate")],
                     [dict(code="RETRY", stage=["private"])], [dict(code="UNCERTAIN", stage="download")],
                     [dict(code="BUSY")], [dict(code="LOGIN")], [dict(code="SETUP")]):
            with self.subTest(tail=tail):
                self.a.studio_action = Mock(side_effect=[self.ready, dict(code="SENT", before=0), *tail])
                with self.assertLogs(bridge.LOG, "WARNING") as logs:
                    with self.assertRaisesRegex(bridge.Failure, "UNCERTAIN"):
                        self.run_job()
                self.assertEqual(self.a.studio_action.call_count, 2 + len(tail))
                self.assertNotIn("private", "\n".join(logs.output))

    def test_no_collect_recovery_on_ambiguous_submit_or_cancel(self):
        self.a.studio_action = Mock(side_effect=[self.ready, dict(code="RETRY", stage="driver")])
        with self.assertRaisesRegex(bridge.Failure, "UNCERTAIN"):
            self.run_job()
        self.assertEqual(self.a.studio_action.call_count, 2)
        self.a.studio_action = Mock(side_effect=[self.ready, dict(code="SENT", before=0),
                                                 dict(code="RETRY", stage="driver")])
        self.a.cancel.wait.side_effect = [False, bridge.Cancelled()]
        with self.assertRaises(bridge.Cancelled):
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

    def test_collect_forwards_valid_media_id_and_drops_invalid(self):
        self.job["pool_slot"] = 2
        seal = "a" * 64
        for raw_mid, expected_ids in [
            ("media_abc12345-XYZ", ["media_abc12345-XYZ"]),
            ("short", []),
            ("../escape1234", []),
            (12345678, []),
            (None, []),
        ]:
            with self.subTest(raw_mid=raw_mid):
                out_file = self.root / "result.mp4"
                if out_file.exists():
                    out_file.unlink()
                collect_reply = {"code": "OK", "seal": seal}
                if raw_mid is not None:
                    collect_reply["mediaId"] = raw_mid

                def fake_action(params, sources, output, reply=collect_reply):
                    if params["step"] == "prepare":
                        return self.ready
                    if params["step"] == "submit":
                        return {"code": "SENT", "before": 0}
                    output.write_bytes(b"1234ftypvideo")
                    return reply

                self.a.studio_action = Mock(side_effect=fake_action)
                result = self.run_job()
                self.assertTrue(result["ok"])
                self.assertEqual(result["flow_media_ids"], expected_ids)
                self.assertEqual(result["project_seal"], seal)


class ResumeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "task"
        self.root.mkdir()
        self.bookmark = self.base / ".studio-flow-project"
        spec = importlib.util.spec_from_file_location("studio_runner", BASE / "studio_runner.py")
        self.runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.runner)
        self.runner.HOME = self.base
        self.runner.browser = Mock(return_value={"code": "PROJECT", "project": "project_abc"})
        self.deadline = int(self.runner.time.time() * 1000) + 30000

    def restore(self):
        return self.runner.restore("code", self.deadline, self.root)

    def test_first_ready_project_survives_worker_restart_without_a_second_login(self):
        with patch.object(subprocess, "run", return_value=Mock(returncode=0)) as cli:
            self.assertEqual(self.restore()["code"], "PROJECT")
            self.assertEqual(cli.call_args.args[0][2], "https://flow.google.com/")
            self.assertEqual(self.bookmark.read_text(), "project_abc")
            self.assertEqual(self.bookmark.stat().st_mode & 0o777, 0o600)
            self.assertEqual(self.restore()["code"], "PROJECT")
            self.assertEqual(cli.call_args.args[0][2], "https://flow.google.com/project/project_abc")
            for call in cli.call_args_list:
                env = call.kwargs["env"]
                self.assertEqual(env["OPENCLAUDE_BROWSER_OPEN_IF_IDLE"], "1")
                self.assertEqual(env["OPENCLAUDE_AGENT_ID"], "studio-flow")
                self.assertNotIn("OPENCLAUDE_LIVE_BROWSER_INTERNAL", env)
            self.assertEqual(self.runner.browser.call_args.args[1],
                             dict(step="resume", saved="project_abc", deadline=self.deadline))

    def test_auth_expired_keeps_bookmark_and_takeover_stops_before_any_browser_action(self):
        self.bookmark.write_text("project_abc")
        self.runner.browser.return_value = {"code": "LOGIN"}
        with patch.object(subprocess, "run", return_value=Mock(returncode=0)):
            self.assertEqual(self.restore()["code"], "LOGIN")
        def busy(*args, **kwargs):
            kwargs["stderr"].write(b"under human takeover")
            return Mock(returncode=1)
        with patch.object(subprocess, "run", busy):
            self.assertEqual(self.restore()["code"], "BUSY")
        self.runner.browser.assert_called_once()
        self.assertEqual(self.bookmark.read_text(), "project_abc")

    def test_corrupt_bookmark_cannot_choose_a_navigation_target(self):
        self.bookmark.write_text("../../bad#example")
        with patch.object(subprocess, "run") as cli:
            self.assertEqual(self.restore()["code"], "SETUP")
            cli.assert_not_called()

    def test_pool_slots_never_reuse_or_overwrite_owner_project(self):
        self.bookmark.write_text("project_owner")
        with patch.object(subprocess, "run", return_value=Mock(returncode=0)) as cli:
            self.assertEqual(self.runner.restore("code", self.deadline, self.root, 2)["code"], "PROJECT")
            self.assertEqual(cli.call_args.args[0][2], "https://flow.google.com/")
            self.assertEqual(cli.call_args.kwargs["env"]["OPENCLAUDE_AGENT_ID"], "flow-pool-2")
            self.assertEqual(self.runner.browser.call_args.args[1]["slot"], 2)
            self.assertIsNone(self.runner.browser.call_args.args[1]["saved"])
            self.assertEqual(self.bookmark.read_text(), "project_owner")
            for value in [0, 5, "3", True, "main"]:
                with self.assertRaises(ValueError):
                    self.runner.browser_env(value)
            cli.assert_called_once()

    def test_prepare_with_uploads_splits_cli_upload_and_stops_on_consent_or_setup(self):
        spec = importlib.util.spec_from_file_location("studio_runner_real", BASE / "studio_runner.py")
        runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runner)
        src_path = self.root / "source-abcd1234-0.jpg"
        src_path.write_bytes(b"img")
        job = dict(step="prepare", slot=1, project="project_abc", kind="video", mode="i2v",
                   model="omni-1.2-flash", aspect="16:9", marker="abcd1234deadbeef",
                   cap=15, seconds=5, deadline=self.deadline,
                   inputs=[dict(role="initial_frame", ext="jpg", size=3, file=str(src_path), name=src_path.name)])
        seen = []

        def fake_run(argv, **kwargs):
            seen.append(argv[:3])
            if argv[1] == "upload":
                self.assertEqual(argv, ["/usr/local/bin/oc-browser", "upload", str(src_path), "--raw"])
                return Mock(returncode=0)
            script = Path(argv[3]).read_text()
            if '"step": "prepare_begin"' in script:
                kwargs["stdout"].write(b'{"code":"PREFLIGHT","project":"project_abc"}')
            elif '"step": "prepare_open_picker"' in script:
                # Playwright CLI's _raceAgainstModalStates truncates --raw stdout when filechooser fires.
                pass
            elif '"step": "prepare_wait_upload"' in script:
                kwargs["stdout"].write(b'{"code":"UPLOADED"}')
            elif '"step": "prepare_finish"' in script:
                kwargs["stdout"].write(b'{"code":"READY","project":"project_abc","quote":15}')
            else:
                raise AssertionError("unexpected script: " + script)
            return Mock(returncode=0)

        with patch.object(subprocess, "run", fake_run):
            res = runner.prepare_with_uploads("code", job, self.root)
        self.assertEqual(res, {"code": "READY", "project": "project_abc", "quote": 15})
        self.assertEqual([c[1] for c in seen], ["run-code", "run-code", "upload", "run-code", "run-code"])

        # Picker error before filechooser never invokes oc-browser upload.
        calls = []

        def fake_setup(argv, **kwargs):
            calls.append(argv[1])
            script = Path(argv[3]).read_text()
            if '"step": "prepare_begin"' in script:
                kwargs["stdout"].write(b'{"code":"PREFLIGHT","project":"project_abc"}')
            else:
                kwargs["stdout"].write(b'{"code":"SETUP"}')
            return Mock(returncode=0)

        with patch.object(subprocess, "run", fake_setup):
            self.assertEqual(runner.prepare_with_uploads("code", job, self.root)["code"], "SETUP")
        self.assertEqual(calls, ["run-code", "run-code"])

        # Consent dialog after upload stops immediately before prepare_finish.
        consent_calls = []

        def fake_consent(argv, **kwargs):
            consent_calls.append(argv[1])
            if argv[1] == "upload":
                return Mock(returncode=0)
            script = Path(argv[3]).read_text()
            if '"step": "prepare_begin"' in script:
                kwargs["stdout"].write(b'{"code":"PREFLIGHT","project":"project_abc"}')
            elif '"step": "prepare_wait_upload"' in script:
                kwargs["stdout"].write(b'{"code":"CONSENT"}')
            return Mock(returncode=0)

        with patch.object(subprocess, "run", fake_consent):
            self.assertEqual(runner.prepare_with_uploads("code", job, self.root)["code"], "CONSENT")
        self.assertEqual(consent_calls, ["run-code", "run-code", "upload", "run-code"])

    def test_restore_recovers_stale_file_chooser_on_pool_slot_only(self):
        self.runner.browser = Mock(side_effect=[{"code": "MODAL"}, {"code": "PROJECT", "project": "project_new"}])
        cmds = []

        def fake_pool_cli(argv, **kwargs):
            cmds.append(argv[1:])
            if argv[1] == "tab-list":
                kwargs["stdout"].write(
                    b"### Result\n"
                    b"- 0: (current) [](https://flow.google.com/project/eebc403d-6ac6-49e6-9c76-086cb8cbc745)\n"
                    b"### Modal state\n"
                    b"- [File chooser]: can be handled by upload\n"
                )
            return Mock(returncode=0)

        with patch.object(subprocess, "run", fake_pool_cli):
            res = self.runner.restore("code", self.deadline, self.root, 1)
        self.assertEqual(res, {"code": "PROJECT", "project": "project_new"})
        self.assertEqual(cmds, [
            ["open", "https://flow.google.com/", "--raw"],
            ["tab-list"],
            ["tab-new", "https://flow.google.com/", "--raw"],
            ["tab-close", "0", "--raw"],
        ])

        # Never clear a JS dialog modal or touch personal (slot=None) browser tabs.
        self.runner.browser = Mock(return_value={"code": "MODAL"})
        dialog_cmds = []

        def fake_dialog_cli(argv, **kwargs):
            dialog_cmds.append(argv[1:])
            if argv[1] == "tab-list":
                kwargs["stdout"].write(
                    b"### Result\n"
                    b"- 0: (current) [](https://flow.google.com/project/eebc403d-6ac6-49e6-9c76-086cb8cbc745)\n"
                    b"### Modal state\n"
                    b'- [alert]: "Confirm?"\n'
                )
            return Mock(returncode=0)

        with patch.object(subprocess, "run", fake_dialog_cli):
            self.assertEqual(self.runner.restore("code", self.deadline, self.root, 1)["code"], "SETUP")
        self.assertEqual(dialog_cmds, [["open", "https://flow.google.com/", "--raw"], ["tab-list"]])

        personal_cmds = []
        with patch.object(subprocess, "run", side_effect=lambda argv, **kw: (personal_cmds.append(argv[1:]), Mock(returncode=0))[1]):
            self.assertEqual(self.runner.restore("code", self.deadline, self.root, None)["code"], "SETUP")
        self.assertEqual(personal_cmds, [["open", "https://flow.google.com/", "--raw"]])

    def test_restore_preserves_allowlisted_resume_timeout_and_redacts_untrusted_fields(self):
        # 1. Remaining budget < 3s triggers RESUME_TIMEOUT without invoking CLI.
        expired = int(self.runner.time.time() * 1000) + 1000
        with patch.object(subprocess, "run") as cli:
            self.assertEqual(
                self.runner.restore("code", expired, self.root, 2),
                {"code": "SETUP", "stage": "resume", "reason": "RESUME_TIMEOUT"},
            )
            cli.assert_not_called()

        # 2. oc-browser open TimeoutExpired returns RESUME_TIMEOUT.
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired(cmd="oc-browser", timeout=45)):
            self.assertEqual(
                self.runner.restore("code", self.deadline, self.root, 2),
                {"code": "SETUP", "stage": "resume", "reason": "RESUME_TIMEOUT"},
            )

        # 3. browser() TimeoutExpired returns RESUME_TIMEOUT.
        self.runner.browser = Mock(side_effect=subprocess.TimeoutExpired(cmd="oc-browser", timeout=30))
        with patch.object(subprocess, "run", return_value=Mock(returncode=0)):
            self.assertEqual(
                self.runner.restore("code", self.deadline, self.root, 2),
                {"code": "SETUP", "stage": "resume", "reason": "RESUME_TIMEOUT"},
            )

        # 4. Allowlisted stage + reason from studioBrowser are preserved; raw text / unknown reason are stripped.
        for raw, expected in [
            (
                {"code": "SETUP", "stage": "resume", "reason": "RESUME_TIMEOUT", "message": "secret"},
                {"code": "SETUP", "stage": "resume", "reason": "RESUME_TIMEOUT"},
            ),
            (
                {"code": "SETUP", "stage": "editor", "reason": "RESUME_TIMEOUT", "project": "priv"},
                {"code": "SETUP", "stage": "editor", "reason": "RESUME_TIMEOUT"},
            ),
            (
                {"code": "SETUP", "stage": "resume", "reason": "UNEXPECTED_DOM", "url": "https://private"},
                {"code": "SETUP", "stage": "resume"},
            ),
            (
                {"code": "SETUP", "stage": "injected", "reason": "RESUME_TIMEOUT\nleak"},
                {"code": "SETUP"},
            ),
        ]:
            self.runner.browser = Mock(return_value=raw)
            with patch.object(subprocess, "run", return_value=Mock(returncode=0)):
                self.assertEqual(self.runner.restore("code", self.deadline, self.root, 2), expected)

    def test_browser_modal_state_error_distinguishes_pre_submit_and_submit(self):
        spec = importlib.util.spec_from_file_location("studio_runner_modal", BASE / "studio_runner.py")
        runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runner)

        def fail_modal(argv, **kwargs):
            kwargs["stdout"].write(b'### Error\nError: Tool "browser_run_code_unsafe" does not handle the modal state.\n')
            return Mock(returncode=1)

        with patch.object(subprocess, "run", fail_modal):
            self.assertEqual(runner.browser("code", {"step": "resume", "slot": 1, "deadline": self.deadline}, self.root)["code"], "MODAL")
            self.assertEqual(runner.browser("code", {"step": "submit", "slot": 1, "deadline": self.deadline}, self.root)["code"], "UNCERTAIN")

    def test_download_driver_failure_retries_only_collection_and_never_trusts_a_partial_file(self):
        spec = importlib.util.spec_from_file_location("studio_runner", BASE / "studio_runner.py")
        runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runner)
        for step, message, expected in [
            ("collect", b"### Error\ndownload.saveAs: canceled\nprivate", "RETRY"),
            ("submit", b"### Error\ndownload.saveAs: canceled", "UNCERTAIN"),
            ("prepare", b"error", "SETUP"),
            ("collect", b"under human takeover", "BUSY"),
            ("collect", b"does not handle the modal state", "UNCERTAIN"),
            ("collect", b"Browser is not open", "LOGIN"),
        ]:
            def rejected(*args, **kwargs):
                kwargs["stdout"].write(b'{"code":"OK"}')
                kwargs["stderr"].write(message)
                (self.root / "media").write_bytes(b"partial")
                return Mock(returncode=1)

            with self.subTest(step=step, message=message), patch.object(subprocess, "run", rejected):
                result = runner.browser("code", dict(step=step, slot=2, deadline=self.deadline), self.root)
                self.assertEqual(result, {"code": expected, **({"stage": "driver"} if expected == "RETRY" else {})})

    def test_open_picker_matches_flow_add_ingredients_to_the_prompt_box_label(self):
        import re
        src = (BASE / "studio_browser.js").read_text(encoding="utf-8")
        m = re.search(r"button\((/\^\(在提示框中添加素材\|[^/]+/i)\)", src)
        self.assertIsNotNone(m, "openPicker ingredient button regex missing")
        pat = m.group(1)[1:-2]
        for label in (
            "Add ingredients to the prompt box",
            "Add ingredients to prompt box",
            "Add assets to the prompt",
            "Add media to prompt",
            "在提示框中添加素材",
        ):
            self.assertRegex(label, re.compile(pat, re.IGNORECASE))


