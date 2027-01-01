"""Offline boundary: verified inputs, picker sequencing and redacted diagnostics."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parents[1] / (name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


bridge = module("flow_bridge")
runner = module("studio_runner")


class Source(io.BytesIO):
    status = 200


class FramePreflightTest(unittest.TestCase):
    def test_quote_diagnostics_are_pooled_setup_only_and_never_replay_or_leak(self):
        ready = dict(code="READY", project="project_test", quote=45)
        sealed = dict(project="project_test", empty_seal="a" * 64)
        cases = [
            ([], {"stage": "aspect"}, None, "CHECK_ASPECT"),
            ([], {"stage": "frame_binding"}, None, "CHECK_FRAME_BINDING"),
            ([], {"stage": "aspect private"}, None, None),
            ([], {}, "QUOTE_UNREADABLE", "QUOTE_UNREADABLE"),
            ([], sealed, "QUOTE_OVER_CAP", "QUOTE_OVER_CAP"),
            ([ready], sealed, "QUOTE_CHANGED", "QUOTE_CHANGED"),
            ([], {"stage": "duration"}, "QUOTE_UNREADABLE", None),
            ([], {"code": "BUSY"}, "QUOTE_UNREADABLE", None),
            ([], {}, "QUOTE_CHANGED\nprivate", None),
            ([], {}, ["QUOTE_CHANGED"], None),
            ([ready, {"code": "SENT", "before": 0}], {}, "QUOTE_CHANGED", None),
        ]
        for previous, extra, reason, expected in cases:
            for pooled in (True, False):
                with self.subTest(previous=previous, extra=extra, reason=reason, pooled=pooled):
                    job = dict(job_id="testjob", job_nonce="-", kind="video", mode="t2v", aspect="16:9",
                               duration_sec=15, max_flow_credits=45, model="omni-1.2-flash", timeout_sec=90,
                               studio_browser=True, source_refs=[], prompt="private")
                    if pooled:
                        job["pool_slot"] = 1
                    client = Mock(studio=("driver", "program"))
                    client.call.return_value = {"cancel": False}
                    task = bridge.Assignment(client, job, threading.Event(), 5, bridge.LIMITS)
                    task.cancel.wait = Mock()
                    failure = dict(code="SETUP", stage="credits", reason=reason, message="private")
                    failure.update(extra)
                    task.studio_action = Mock(side_effect=[*previous, failure])
                    with self.assertLogs(bridge.LOG, "WARNING") as captured:
                        task.execute("legacy", "default")
                    self.assertEqual(task.studio_action.call_count, len(previous) + 1)
                    results = [c.args[2] for c in client.call.call_args_list if c.args[1].endswith("/result")]
                    status = "UNCERTAIN" if len(previous) == 2 else failure["code"]
                    reply = dict(ok=False, job_nonce="-", error_code="FLOW_STUDIO_BROWSER_" + status)
                    if pooled and expected:
                        reply["upstream_error_code"] = expected
                    if pooled and not previous and "empty_seal" in extra:
                        reply.update(flow_project_id=extra["project"], empty_seal=extra["empty_seal"])
                    self.assertEqual(results, [reply])
                    log = "\n".join(captured.output)
                    self.assertNotIn("private", log)
                    if pooled and expected:
                        self.assertIn("reason=" + expected, log)
                    else:
                        self.assertNotIn("reason=", log)

    def test_resume_timeout_is_pooled_pre_submit_setup_only_and_never_leaks(self):
        ready = dict(code="READY", project="project_test", quote=45)
        cases = [
            ([], {"phase": "resume", "stage": "resume"}, "RESUME_TIMEOUT", "RESUME_TIMEOUT"),
            ([], {"phase": "resume", "stage": "editor"}, "RESUME_TIMEOUT", "RESUME_TIMEOUT"),
            ([], {"phase": "begin", "stage": "editor"}, "RESUME_TIMEOUT", None),
            ([ready], {"stage": "resume"}, "RESUME_TIMEOUT", None),
            ([], {"phase": "resume", "stage": "resume", "code": "BUSY"}, "RESUME_TIMEOUT", None),
            ([], {"phase": "resume", "stage": "resume"}, "RESUME_TIMEOUT\nprivate", None),
        ]
        for previous, extra, reason, expected in cases:
            for pooled in (True, False):
                with self.subTest(previous=previous, extra=extra, reason=reason, pooled=pooled):
                    job = dict(job_id="testjob", job_nonce="-", kind="video", mode="t2v", aspect="16:9",
                               duration_sec=15, max_flow_credits=45, model="omni-1.2-flash", timeout_sec=90,
                               studio_browser=True, source_refs=[], prompt="private")
                    if pooled:
                        job["pool_slot"] = 2
                    client = Mock(studio=("driver", "program"))
                    client.call.return_value = {"cancel": False}
                    task = bridge.Assignment(client, job, threading.Event(), 5, bridge.LIMITS)
                    task.cancel.wait = Mock()
                    failure = dict(code="SETUP", reason=reason, message="private")
                    failure.update(extra)
                    task.studio_action = Mock(side_effect=[*previous, failure])
                    with self.assertLogs(bridge.LOG, "WARNING") as captured:
                        task.execute("legacy", "default")
                    results = [c.args[2] for c in client.call.call_args_list if c.args[1].endswith("/result")]
                    reply = dict(ok=False, job_nonce="-", error_code="FLOW_STUDIO_BROWSER_" + failure["code"])
                    if pooled and expected:
                        reply["upstream_error_code"] = expected
                    self.assertEqual(results, [reply])
                    log = "\n".join(captured.output)
                    self.assertNotIn("private", log)
                    if pooled and expected:
                        self.assertIn("reason=" + expected, log)
                    else:
                        self.assertNotIn("reason=", log)

    def test_split_prepare_preserves_only_a_quote_reason_on_credit_setup_failure(self):
        job = {"slot": 1, "deadline": 9999999999999, "inputs": [{"file": "first", "role": "initial_frame"}]}
        for phase in ("begin", "finish"):
            for reason in ("QUOTE_OVER_CAP", "QUOTE_UNREADABLE", "private"):
                previous = [] if phase == "begin" else [
                    {"code": "PREFLIGHT"}, {"code": "PICKER"}, {"code": "UPLOADED"}
                ]
                failed = {"code": "SETUP", "stage": "credits", "reason": reason, "message": "private"}
                with patch.object(runner, "browser", side_effect=[*previous, failed]), patch.object(
                        runner, "upload_file", return_value={"code": "UPLOADED"}):
                    reply = runner.prepare_with_uploads("program", job, Path("unused"))
                self.assertEqual(reply["phase"], phase)
                self.assertEqual(reply.get("reason"), None if reason == "private" else reason)
                self.assertNotIn("private", json.dumps(reply))

    def test_only_verified_identical_pair_in_pool_is_eligible_and_never_exposes_digest_or_browser_text(self):
        first = b"\x89PNG\r\n\x1a\nfirst"
        for slot, second, eligible in [(1, first, True), (1, first + b"other", False), (None, first, False)]:
            refs = [{"idx": idx, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(), "mime": "image/png"}
                    for idx, data in enumerate([first, second])]
            job = dict(job_id="testjob", job_nonce="private-nonce", prompt="private-prompt", kind="video",
                       mode="i2v", aspect="16:9", duration_sec=6, max_flow_credits=18,
                       model="omni-1.2-flash", studio_browser=True, timeout_sec=90, source_refs=refs)
            if slot:
                job["pool_slot"] = slot
            client = Mock(studio=("driver", "program"))
            client.open.side_effect = [Source(first), Source(second)]
            task = bridge.Assignment(client, job, threading.Event(), 5, bridge.LIMITS)
            task.studio_action = Mock(return_value={
                "code": "SETUP", "phase": "end_attach", "stage": "attach", "returned": True,
                "message": "https://example.org/private-prompt",
            })
            with tempfile.TemporaryDirectory() as tmp, self.assertLogs(bridge.LOG, "WARNING") as captured:
                if slot:
                    self.assertEqual(task.generate("legacy", "default", Path(tmp)), {
                        "ok": False, "error_code": "FLOW_STUDIO_BROWSER_SETUP",
                        "upstream_error_code": "CHECK_ATTACH",
                    })
                else:
                    with self.assertRaisesRegex(bridge.Failure, "^FLOW_STUDIO_BROWSER_SETUP$"):
                        task.generate("legacy", "default", Path(tmp))
            task.studio_action.assert_called_once()
            request = task.studio_action.call_args.args[0]
            self.assertEqual([item["role"] for item in request["inputs"]], ["initial_frame", "end_frame"])
            self.assertEqual(request["inputs"][1].get("sameAsFirst", False), eligible)
            self.assertNotIn(refs[0]["sha256"], json.dumps(request))
            self.assertNotIn("private", json.dumps(request))
            self.assertEqual([r.getMessage() for r in captured.records], [
                "testjob: studio_preflight phase=end_attach stage=attach editor=returned"
                + (" reason=CHECK_ATTACH" if slot else "")
            ])
            client.call.assert_not_called()

    def test_untrusted_diagnostic_is_not_logged_and_cannot_authorize_submit(self):
        job = dict(job_id="testjob", job_nonce="-", kind="video", mode="t2v", aspect="16:9", duration_sec=6,
                   max_flow_credits=18, model="omni-1.2-flash", timeout_sec=90)
        task = bridge.Assignment(Mock(studio=("driver", "program")), job, threading.Event(), 5, bridge.LIMITS)
        task.studio_action = Mock(return_value={"code": "BUSY", "phase": "resume\nInjected", "stage": ["private"]})
        with self.assertLogs(bridge.LOG, "WARNING") as captured:
            with self.assertRaisesRegex(bridge.Failure, "^FLOW_STUDIO_BROWSER_BUSY$"):
                task.studio_generate([], Path("unused"))
        task.studio_action.assert_called_once()
        self.assertEqual([r.getMessage() for r in captured.records],
                         ["testjob: studio_preflight phase=prepare stage=runner editor=unchanged"])

    def test_reused_frame_still_requires_confirmed_second_attachment(self):
        for same, confirm, code in [(True, True, "READY"), (True, False, "SETUP"), (False, True, "SETUP")]:
            job = {"slot": 1, "mode": "i2v", "deadline": 9999999999999, "inputs": [
                {"role": "initial_frame", "file": "first"},
                {"role": "end_frame", "file": "last", "sameAsFirst": same},
            ]}
            observed = []

            def browser(program, args, root, **kwargs):
                step = args["step"]
                observed.append(step)
                if step == "prepare_begin":
                    return {"code": "PREFLIGHT"}
                if step == "prepare_open_picker":
                    return {"code": "REUSED" if args["index"] else "PICKER"}
                if step == "prepare_wait_upload":
                    if args["index"]:
                        self.assertTrue(args["inputs"][1]["reused"])
                        if not confirm:
                            return {"code": "SETUP", "stage": "frame_binding"}
                    return {"code": "UPLOADED"}
                self.assertEqual(step, "prepare_finish")
                return {"code": "READY"}

            with patch.object(runner, "browser", browser), patch.object(
                    runner, "upload_file", return_value={"code": "UPLOADED"}) as upload:
                reply = runner.prepare_with_uploads("program", job, Path("unused"))
            self.assertEqual(reply["code"], code)
            self.assertEqual("prepare_finish" in observed, code == "READY")
            if code == "SETUP":
                self.assertEqual(reply["phase"], "end_attach" if same else "end_picker")
            upload.assert_called_once_with("first", job["deadline"], 1)
