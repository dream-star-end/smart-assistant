import base64, hashlib, importlib.util, json, os, signal, subprocess, sys, tempfile, threading, time, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.environ.get("MUSE_BRIDGE_PATH") or os.path.join(HERE, "..", "muse_bridge.py")
FAKE = os.path.join(HERE, "fake-media-generation")
spec = importlib.util.spec_from_file_location("mb", BRIDGE); mb = importlib.util.module_from_spec(spec); spec.loader.exec_module(mb)
sys.path.insert(0, HERE); import mock_master as mm
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
LEGACY = ("--image-file", "--image-id", "--reference-image-file", "--reference-image-id")
SUBAGENT = ("--media-subagent-output-type", "--conversation-json", "--resume-from-snapshot-id")
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 100
WEBP = b"RIFF\x00\x00\x00\x00WEBPVP8 " + b"1" * 100
def b64(b): return base64.b64encode(b).decode()
def argv_lines(path):
    with open(path) as f: return [json.loads(l) for l in f]

class Pure(unittest.TestCase):
    L = mb.effective_limits()
    def test_argv_unicode_and_whitelist(self):
        job = mb.validate_job({"id": "j1", "kind": "image", "prompt": '红狐 "quote"\n🦊', "orientation": "square",
                               "aspect_ratio": "4:5", "image_format": "png", "evil": "--upload-only"}, self.L)
        argv = mb.build_argv("/x/cli", job, "/o")
        self.assertEqual(json.loads(argv[argv.index("--conversation-json") + 1]), [{"text": '红狐 "quote"\n🦊'}])
        self.assertNotIn("--upload-only", argv); self.assertIn("--image-output-format", argv)
    def test_video_timeout_floor_and_clamp(self):
        self.assertEqual(mb.validate_job({"id": "v", "kind": "video", "prompt": "x"}, self.L)["timeout_secs"], 300)
        self.assertEqual(mb.validate_job({"id": "v", "kind": "video", "prompt": "x", "timeout_secs": 60}, self.L)["timeout_secs"], 300)
        self.assertEqual(mb.validate_job({"id": "v", "kind": "video", "prompt": "x", "timeout_secs": 9999}, self.L)["timeout_secs"], 600)
        v = mb.validate_job({"id": "v", "kind": "video", "prompt": "x", "orientation": "landscape"}, self.L)
        argv = mb.build_argv("/c", v, "/o")
        self.assertNotIn("--image-output-format", argv)
        with self.assertRaises(mb.JobError) as c:
            mb.validate_job({"id": "v", "kind": "video", "prompt": "x", "image_format": "png"}, self.L)
        self.assertEqual(c.exception.code, "MUSE_INVALID_INPUT")
    def test_check_binary_body_ok_and_short_and_bad_cr(self):
        class H(dict):
            def get(self, k, default=None):
                return dict.get(self, k, default)
        payload = b"x" * 10
        ok_h = H({"Content-Range": "bytes 0-9/100"})
        mb._check_binary_body(payload, ok_h, "bytes=0-9", 10)
        with self.assertRaises(IOError) as c:
            mb._check_binary_body(payload[:5], ok_h, "bytes=0-9", 10)
        self.assertIn("short read", str(c.exception))
        bad_h = H({"Content-Range": "bytes 1-10/100"})
        with self.assertRaises(IOError) as c2:
            mb._check_binary_body(payload, bad_h, "bytes=0-9", 10)
        self.assertIn("Content-Range mismatch", str(c2.exception))
        with self.assertRaises(IOError) as c3:
            mb._check_binary_body(payload, H({}), "bytes=0-9", 10)
        self.assertIn("Content-Range", str(c3.exception))
    def test_heartbeat_timeout_fits_the_master_lost_window(self):
        # 0.5.3: two hung heartbeats in a row (relay dropped the replies) must still leave a sign of
        # life inside the master's 60 s lost-contact window; 0.5.2 used 20 s (2 x (15 + 20) = 70 s).
        self.assertLess(2 * (mb.HEARTBEAT_DEFAULT + mb.HEARTBEAT_TIMEOUT_SEC), 60)
        seen = {}
        c = mb.Client("https://master.example", "tok")
        c._request = lambda method, path, body=None, **kw: seen.update(path=path, timeout=kw.get("timeout"))
        c.heartbeat({"id": "j1", "nonce": "n1"})
        self.assertEqual(seen, {"path": "/jobs/j1/heartbeat", "timeout": mb.HEARTBEAT_TIMEOUT_SEC})
    def test_source_refs_validation(self):

        sha = hashlib.sha256(PNG).hexdigest()
        ref = {"n": 0, "bytes": len(PNG), "sha256": sha, "mime": "image/png"}
        job = mb.validate_job({"id": "r", "kind": "video", "prompt": "x", "source_images": None, "source_refs": [ref]}, self.L)
        self.assertEqual(job["source_refs"], [ref]); self.assertNotIn("source_images", job)
        # 0.5.2: the personal master sends source_refs [] for a job without sources (same as absent).
        empty = mb.validate_job({"id": "r", "kind": "image", "prompt": "x", "source_refs": []}, self.L)
        self.assertNotIn("source_refs", empty); self.assertNotIn("source_images", empty)
        bad = [
            {"source_images": [{"base64": b64(PNG)}], "source_refs": [ref]},
            {"source_refs": [dict(ref, n=1)]},
            {"source_refs": [dict(ref, bytes=0)]},
            {"source_refs": [dict(ref, bytes=True)]},
            {"source_refs": [dict(ref, bytes=self.L["source_max_bytes"] + 1)]},
            {"source_refs": [dict(ref, sha256="ab")]},
            {"source_refs": [dict(ref, mime="image/gif")]},
            {"source_refs": [ref] * (self.L["max_source_images"] + 1)},
        ]
        for extra in bad:
            with self.assertRaises(mb.JobError, msg=str(extra)[:80]) as c:
                mb.validate_job(dict({"id": "r", "kind": "video", "prompt": "x"}, **extra), self.L)
            self.assertEqual(c.exception.code, "MUSE_INVALID_INPUT")
    def test_two_step_argv(self):
        job = mb.validate_job({"id": "e", "kind": "image", "prompt": "make it blue", "image_format": "png",
                               "source_images": [{"base64": b64(PNG)}, {"base64": b64(WEBP)}],
                               "resume_snapshot_id": "5421fa39-fc25:v6485l"}, self.L)
        self.assertEqual([e for _, e in job["source_images"]], ["png", "webp"])
        up = mb.build_upload_argv("/c", ["/u/1.png", "/u/2.webp"], "/u")
        self.assertEqual(up, ["/c", "--upload-only", "--image-file", "/u/1.png", "--image-file", "/u/2.webp", "--output-dir", "/u"])
        gen = mb.build_argv("/c", job, "/o", ["11", "22"])
        self.assertFalse(any(x in gen for x in LEGACY))
        self.assertEqual(json.loads(gen[gen.index("--conversation-json") + 1]), [{"image": "11"}, {"image": "22"}, {"text": "make it blue"}])
        self.assertEqual(gen[gen.index("--resume-from-snapshot-id") + 1], "5421fa39-fc25:v6485l")
    def test_source_and_snapshot_validation(self):
        bad = [{"source_images": {"base64": b64(PNG)}}, {"source_images": [{"base64": b64(PNG)}] * 5},
               {"source_images": [{"base64": b64(b"GIF89a")}]}, {"source_images": [{"base64": "!!"}]},
               {"resume_snapshot_id": "a b"}, {"resume_snapshot_id": "--output-dir"[:0]}, {"resume_snapshot_id": 5}]
        for extra in bad:
            j = {"id": "a", "kind": "image", "prompt": "x"}; j.update(extra)
            with self.assertRaises(mb.JobError, msg=str(extra)[:60]) as c: mb.validate_job(j, self.L)
            self.assertEqual(c.exception.code, "MUSE_INVALID_INPUT")
    def test_upload_mapping(self):
        self.assertEqual(mb.map_upload_outcome(0, json.dumps({"image_ids": ["1", 2], "upload_count": 2}), "", 2), ["1", "2"])
        for rc, out, n in ((0, json.dumps({"image_ids": ["1"]}), 2), (0, json.dumps({"image_ids": ["a b"]}), 1),
                           (1, "", 1), (0, "garbage", 1)):
            with self.assertRaises(mb.JobError) as c: mb.map_upload_outcome(rc, out, "err", n)
            self.assertEqual(c.exception.code, "MUSE_UPLOAD_FAILED")
        with self.assertRaises(mb.JobError) as c:
            mb.map_upload_outcome(1, json.dumps({"ok": False, "retryable": True, "error_code": "x"}), "", 1)
        self.assertTrue(c.exception.retryable)
    def test_upload_failure_stops_before_generation(self):
        log = tempfile.mktemp(); os.environ["FAKE_ARGV_LOG"] = log; os.environ["FAKE_UPLOAD_FAIL"] = "1"
        try:
            job = mb.validate_job({"id": "u", "kind": "video", "prompt": "x", "source_images": [{"base64": b64(PNG)}]}, self.L)
            with self.assertRaises(mb.JobError) as c:
                mb.CliRunner(FAKE).run(job, tempfile.mkdtemp(), threading.Event())
            self.assertEqual((c.exception.code, c.exception.retryable), ("MUSE_UPLOAD_FAILED", True))
            self.assertEqual(len(argv_lines(log)), 1)
        finally:
            del os.environ["FAKE_UPLOAD_FAIL"]; del os.environ["FAKE_ARGV_LOG"]
    def test_invalid(self):
        for j in ({"id": "a b", "kind": "image", "prompt": "x"}, {"id": "a", "kind": "audio", "prompt": "x"},
                  {"id": "a", "kind": "image", "prompt": " "}, {"id": "a", "kind": "image", "prompt": "x" * 4001},
                  {"id": "a", "kind": "image", "prompt": "x", "orientation": "diagonal"}):
            with self.assertRaises(mb.JobError) as c: mb.validate_job(j, self.L)
            self.assertEqual(c.exception.code, "MUSE_INVALID_INPUT")
    def test_mapping(self):
        def code(rc, out, err=""):
            try: mb.map_cli_outcome(rc, out, err); return "OK"
            except mb.JobError as e: return (e.code, e.retryable)
        self.assertEqual(code(1, json.dumps({"ok": False, "error_code": "video_not_available"})), ("MUSE_VIDEO_REGION_BLOCKED", False))
        self.assertEqual(code(1, json.dumps({"ok": False, "error_code": "x", "retryable": True})), ("MUSE_UPSTREAM_ERROR", True))
        self.assertEqual(code(1, json.dumps({"ok": False, "error_code": "x"})), ("MUSE_UPSTREAM_REJECTED", False))
        self.assertEqual(code(2, ""), ("MUSE_BAD_ARGS", False))
        self.assertEqual(code(0, "not json"), ("MUSE_BAD_OUTPUT", False))
        self.assertEqual(code(0, json.dumps({"ok": True, "media_paths": []})), ("MUSE_BAD_OUTPUT", False))
        self.assertEqual(code(0, "log line\n" + json.dumps({"ok": True, "media_paths": ["/a"]})), "OK")
    def test_effective_slots(self):
        self.assertEqual(mb.effective_slots(None, 10), 1, "a master that offers nothing gets one")
        self.assertEqual(mb.effective_slots(10, 3), 3)
        self.assertEqual(mb.effective_slots(2, 10), 2)
        self.assertEqual(mb.effective_slots(64, 64), mb.MAX_CONCURRENCY_HARD)
        for bad in (0, -1, True, "5", 2.5):
            self.assertEqual(mb.effective_slots(bad, 10), 1, repr(bad))
    def test_stop_during_job_cleanup_is_not_an_idle_stop(self):
        from unittest.mock import Mock, patch
        bridge = mb.Bridge({}, FAKE)
        client = Mock()
        remove = mb.shutil.rmtree

        def stop_at_cleanup(path, **kwargs):
            try:
                client.result.assert_called_once()
                # SIGTERM here must not let the main thread abandon the worker.
                bridge.request_stop()
            finally:
                remove(path, **kwargs)
            self.assertFalse(os.path.exists(path))

        with patch.object(mb.shutil, "rmtree", stop_at_cleanup):
            bridge.handle_job(client, {"id": "bad", "nonce": "n", "kind": "audio"}, self.L, 5)
        self.assertTrue(bridge.stop.is_set())
        with self.assertRaises(mb.StopRequested):
            bridge.request_stop()  # Now idle; the runner was released.
    def test_server_limits_clamped(self):
        l = mb.effective_limits({"video_max_bytes": 10 ** 12, "chunk_bytes": "x", "max_files": 2})
        self.assertEqual(l["video_max_bytes"], mb.HARD_LIMITS["video_max_bytes"]); self.assertEqual(l["chunk_bytes"], 4 * mb.MIB)
        self.assertEqual(l["max_files"], 2)
    def test_normalize_server(self):
        self.assertEqual(mb.normalize_server("https://a.trycloudflare.com/x/"), "https://a.trycloudflare.com")
        for bad in ("http://evil.com", "ftp://a", "https://"):
            with self.assertRaises(ValueError): mb.normalize_server(bad)
    def test_timeout_kills_process_group(self):
        mb.KILL_GRACE_SEC = 1
        d = tempfile.mkdtemp()
        t0 = time.time()
        with self.assertRaises(mb.JobError) as c:
            mb.CliRunner(FAKE).run({"id": "t", "kind": "image", "prompt": "sleep", "timeout_secs": 1}, d, threading.Event())
        self.assertEqual(c.exception.code, "MUSE_TIMEOUT"); self.assertLess(time.time() - t0, 6)
    def test_cli_missing(self):
        with self.assertRaises(mb.JobError) as c:
            mb.CliRunner("/nonexistent/cli").run({"id": "t", "kind": "image", "prompt": "x", "timeout_secs": 30}, tempfile.mkdtemp(), threading.Event())
        self.assertEqual(c.exception.code, "MUSE_CLI_MISSING")

class Concurrent(unittest.TestCase):
    """0.4.0: several jobs at once when both the master (hello max_concurrency) and --max-concurrency allow."""
    @classmethod
    def setUpClass(cls):
        mm.S.max_concurrency = 3
        cls.srv = mm.start(); cls.url = "http://127.0.0.1:%d" % cls.srv.server_port
        cls.home = tempfile.mkdtemp(); os.chmod(cls.home, 0o700)
        with open(os.path.join(cls.home, "token"), "w") as f: f.write(mm.TOKEN)
        mm.S.session = None
        cls.proc = subprocess.Popen([sys.executable, "-I", BRIDGE, "--state-dir", cls.home, "--cli", FAKE, "run",
                                     "--server", cls.url, "--max-concurrency", "3"],
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        for _ in range(50):
            if mm.S.session: break
            time.sleep(0.2)
    @classmethod
    def tearDownClass(cls):
        cls.proc.send_signal(signal.SIGTERM); cls.proc.wait(30)
        # The mock's job queue is shared by every test class: let this bridge's in-flight polls
        # (hold 2 s) expire so none of them takes the next class's first job.
        time.sleep(3)
        mm.S.max_concurrency = None; mm.S.session = None
    def job(self, jid, prompt):
        mm.S.jobs.put({"id": jid, "nonce": "n-" + jid, "kind": "image", "prompt": prompt}); return jid
    def test_1_three_slots_run_in_parallel(self):
        t0 = time.monotonic()
        jids = [self.job("par%d" % i, "slow") for i in range(3)]
        for jid in jids:
            r = mm.wait_result(jid, 40); self.assertIsNotNone(r, jid); self.assertTrue(r["ok"], r)
        # Each fake generation sleeps 6 s: one at a time would need 18 s.
        self.assertLess(time.monotonic() - t0, 14)
    def test_2_one_slot_poll_error_keeps_the_session(self):
        hellos = mm.S.hellos; mm.S.poll_errors = 2
        r = mm.wait_result(self.job("perr1", "ok"), 40); self.assertIsNotNone(r); self.assertTrue(r["ok"], r)
        self.assertEqual(mm.S.hellos, hellos, "a 502 on one poll must not trigger a new hello")
    def test_3_unknown_session_says_hello_again(self):
        hellos = mm.S.hellos; mm.S.session_unknown = True
        for _ in range(50):
            if mm.S.hellos > hellos: break
            time.sleep(0.2)
        self.assertGreater(mm.S.hellos, hellos)
        # The real master answers the old session's pending polls with nothing at hello; this mock
        # does not, so let them expire (hold 2 s) before queueing the next job.
        time.sleep(3)
        r = mm.wait_result(self.job("after-hello", "ok"), 40); self.assertIsNotNone(r); self.assertTrue(r["ok"], r)

class E2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = mm.start(); cls.url = "http://127.0.0.1:%d" % cls.srv.server_port
        cls.home = tempfile.mkdtemp(); os.chmod(cls.home, 0o700)
        with open(os.path.join(cls.home, "token"), "w") as f: f.write(mm.TOKEN)
        cls.argvlog = os.path.join(cls.home, "argv.log")
        # Own temp dir: other classes' bridges share /tmp, and test_10 must see only this one's jobs.
        cls.tmp = os.path.join(cls.home, "tmp"); os.mkdir(cls.tmp, 0o700)
        env = dict(os.environ, FAKE_ARGV_LOG=cls.argvlog, TMPDIR=cls.tmp)
        open(cls.argvlog, "w").close()
        cls.proc = subprocess.Popen([sys.executable, "-I", BRIDGE, "--state-dir", cls.home, "--cli", FAKE, "run", "--server", cls.url],
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
        # A selected retry case does not run test_13 (the normal stop path).
        cls.addClassCleanup(cls.srv.server_close)
        cls.addClassCleanup(cls.srv.shutdown)
        cls.addClassCleanup(cls.stop_bridge)
        for _ in range(50):
            if mm.S.session: break
            time.sleep(0.2)
    @classmethod
    def stop_bridge(cls):
        if cls.proc.poll() is None:
            cls.proc.terminate()
        try:
            cls.proc.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
            cls.proc.communicate()
            raise
        if cls.proc.returncode != 0:
            raise RuntimeError("bridge exited with %s" % cls.proc.returncode)
        # The isolated cases must still prove the same cleanup and log hygiene
        # as the cases sharing the long-lived bridge.
        if any(name.startswith("muse-job-") for name in os.listdir(cls.tmp)):
            raise AssertionError("bridge left a job directory")
        cls().assert_log_hygiene()
    def job(self, jid, kind="image", prompt="ok", **kw):
        j = {"id": jid, "nonce": "n-" + jid, "kind": kind, "prompt": prompt}; j.update(kw); mm.S.jobs.put(j); return jid
    def res(self, jid, timeout=30):
        r = mm.wait_result(jid, timeout); self.assertIsNotNone(r, "no result for " + jid); return r
    def test_01_hello(self):
        self.assertEqual(mm.S.last_hello["bridge_version"], mb.BRIDGE_VERSION)
        self.assertTrue(mm.S.last_hello["cli_ok"]); self.assertIn("fake", mm.S.last_hello["cli_version"])
    def test_02_image_ok(self):
        r = self.res(self.job("img1", prompt="红狐 雪原"))
        self.assertTrue(r["ok"]); f = r["files"][0]
        data = b"".join(mm.S.chunks[("img1", 0)][i] for i in range(f["chunks"]))
        self.assertEqual(hashlib.sha256(data).hexdigest(), f["sha256"]); self.assertEqual(len(data), f["bytes"])
        self.assertEqual(f["mime"], "image/webp"); self.assertEqual(r["meta"]["artifact_ids"], ["media-artifact:abc"])
        self.assertNotIn("fbcdn", json.dumps(r)); self.assertEqual(r["job_nonce"], "n-img1")
    def test_03_multi_chunk(self):
        r = self.res(self.job("img2", prompt="multi"))
        self.assertEqual(r["files"][0]["chunks"], 3)
    def test_04_video_ok_timeout(self):
        r = self.res(self.job("vid1", kind="video", prompt="ok-video", orientation="landscape"))
        self.assertTrue(r["ok"]); f = r["files"][0]
        self.assertEqual((f["mime"], f["bytes"], f["chunks"]), ("video/mp4", 10_700_000, 3))
        data = b"".join(mm.S.chunks[("vid1", 0)][i] for i in range(f["chunks"]))
        self.assertEqual(hashlib.sha256(data).hexdigest(), f["sha256"])
        last = argv_lines(self.argvlog)[-1]
        self.assertEqual(last[last.index("--timeout-secs") + 1], "300"); self.assertNotIn("--image-output-format", last)
        self.assertTrue(r["meta"]["snapshot_id"])
    def test_05_errors(self):
        cases = {"region": ("video", "MUSE_VIDEO_REGION_BLOCKED", False), "retry": ("image", "MUSE_UPSTREAM_ERROR", True),
                 "policy": ("image", "MUSE_UPSTREAM_REJECTED", False), "badargs": ("image", "MUSE_BAD_ARGS", False),
                 "garbage": ("image", "MUSE_BAD_OUTPUT", False), "escape": ("image", "MUSE_BAD_OUTPUT", False),
                 "big": ("image", "MUSE_FILE_TOO_LARGE", False), "big-video": ("video", "MUSE_FILE_TOO_LARGE", False)}
        for p, (k, code, retry) in cases.items():
            r = self.res(self.job("e-" + p, kind=k, prompt=p))
            self.assertEqual((r["ok"], r["error_code"], r["retryable"]), (False, code, retry), p)
            self.assertNotIn("fbcdn", json.dumps(r))
        self.assertEqual(self.res("e-region")["upstream_error_code"], "video_not_available")
        self.assertNotIn(("e-escape", 0), mm.S.chunks); self.assertNotIn(("e-big", 0), mm.S.chunks)
    def test_06_invalid_job(self):
        r = self.res(self.job("bad1", kind="audio")); self.assertEqual(r["error_code"], "MUSE_INVALID_INPUT")
    def test_07_image_edit_two_step(self):
        n0 = len(argv_lines(self.argvlog))
        r = self.res(self.job("edit1", prompt="make the fox blue", image_format="png",
                              source_images=[{"base64": b64(PNG)}, {"base64": b64(WEBP)}]))
        self.assertTrue(r["ok"], r)
        calls = argv_lines(self.argvlog)[n0:]
        self.assertEqual(len(calls), 2)
        self.assertIn("--upload-only", calls[0]); self.assertEqual(calls[0].count("--image-file"), 2)
        self.assertFalse(any(x in calls[0] for x in SUBAGENT))
        conv = json.loads(calls[1][calls[1].index("--conversation-json") + 1])
        self.assertEqual(conv, [{"image": "1518875720082600"}, {"image": "1518875720082601"}, {"text": "make the fox blue"}])
        self.assertEqual(calls[1][calls[1].index("--image-output-format") + 1], "png")
    def test_07b_image_to_video(self):
        r = self.res(self.job("i2v", kind="video", prompt="the fox starts running", source_images=[{"base64": b64(WEBP)}]))
        self.assertTrue(r["ok"], r); self.assertEqual((r["files"][0]["mime"], r["files"][0]["bytes"]), ("video/mp4", 6_700_000))
        conv = json.loads((lambda c: c[c.index("--conversation-json") + 1])(argv_lines(self.argvlog)[-1]))
        self.assertEqual(list(conv[0]), ["image"]); self.assertEqual(conv[-1], {"text": "the fox starts running"})
    def test_07c_resume_chain(self):
        first = self.res(self.job("rs1", kind="video", prompt="fox runs"))["meta"]["snapshot_id"]
        r = self.res(self.job("rs2", kind="video", prompt="fox leaps a log", resume_snapshot_id=first))
        self.assertTrue(r["ok"], r)
        last = argv_lines(self.argvlog)[-1]
        self.assertEqual(last[last.index("--resume-from-snapshot-id") + 1], first)
        new = r["meta"]["snapshot_id"]
        self.assertNotEqual(new, first); self.assertEqual(new.split(":")[0], first.split(":")[0])
    def test_07c2_resume_with_new_source_image(self):
        # confirmed on a real Muse VM 03:38: works, output follows the new source image's size
        n0 = len(argv_lines(self.argvlog))
        r = self.res(self.job("rs3", kind="video", prompt="same fox, new scene", resume_snapshot_id="5421fa39-fc25:v6485l",
                              source_images=[{"base64": b64(WEBP)}]))
        self.assertTrue(r["ok"], r)
        calls = argv_lines(self.argvlog)[n0:]
        self.assertEqual(len(calls), 2); self.assertIn("--upload-only", calls[0])
        gen = calls[1]
        self.assertEqual(gen[gen.index("--resume-from-snapshot-id") + 1], "5421fa39-fc25:v6485l")
        conv = json.loads(gen[gen.index("--conversation-json") + 1])
        self.assertEqual(conv, [{"image": "1518875720082600"}, {"text": "same fox, new scene"}])
    def ref_job(self, jid, data, **kw):
        mm.S.sources[jid] = [data]
        ref = {"n": 0, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(), "mime": "image/webp"}
        return self.job(jid, kind="video", prompt="the fox starts running", source_images=None, source_refs=[ref], **kw)
    def test_07e_image_to_video_by_reference(self):
        n0 = len(argv_lines(self.argvlog))
        r = self.res(self.ref_job("ref1", WEBP))
        self.assertTrue(r["ok"], r)
        ev = [e for e in mm.S.events if e[1] == "ref1"]
        self.assertEqual(ev[0], ("ack", "ref1"), "no source download before the ack")
        # 64-byte Range requests (mock hello limits), in order, covering the whole file.
        self.assertEqual([e[2] for e in ev[1:]], ["bytes=0-63", "bytes=64-%d" % (len(WEBP) - 1)])
        calls = argv_lines(self.argvlog)[n0:]
        self.assertEqual(len(calls), 2); self.assertIn("--upload-only", calls[0])
    def test_07f_source_download_retried(self):
        mm.S.src_flaky["ref2"] = 2
        r = self.res(self.ref_job("ref2", WEBP), 40)
        self.assertTrue(r["ok"], r)
    def test_07f2_short_read_retried_then_ok(self):
        # CDN/CF short body with matching Content-Range: bridge must retry, not fail once.
        mm.S.src_short["ref2s"] = 2
        r = self.res(self.ref_job("ref2s", WEBP), 60)
        self.assertTrue(r["ok"], r)
    def test_07f3_every_range_cut_short_resumes_after_partial(self):
        # Prod 2026-10-26 uid 1931: every range arrived as ~88.7% of its bytes, 8 tries in a row.
        # 0.5.1 threw the prefix away and asked for the same range again; 0.5.2 keeps it.
        mm.S.src_cut["ref2c"] = 0.887
        payload = WEBP + b"c" * 400
        n0 = len(argv_lines(self.argvlog))
        r = self.res(self.ref_job("ref2c", payload), 60)
        self.assertTrue(r["ok"], r)
        self.assertGreater(len(argv_lines(self.argvlog)), n0, "the CLI ran with the source")
        starts = [int(e[2].split("=")[1].split("-")[0]) for e in mm.S.events if e[0] == "src" and e[1] == "ref2c"]
        self.assertEqual(starts, sorted(set(starts)), "each request resumes after the bytes already held")
        self.assertEqual(starts[0], 0)

    def test_07g_source_download_failure_is_a_result(self):
        n0 = len(argv_lines(self.argvlog))
        mm.S.src_flaky["ref3"] = 99
        # 8 chunk attempts with capped backoff can take ~40s+ of sleep alone.
        r = self.res(self.ref_job("ref3", WEBP), 120)
        self.assertEqual((r["ok"], r["error_code"], r["retryable"]), (False, "MUSE_SOURCE_FETCH_FAILED", True))
        self.assertEqual(mm.S.src_flaky["ref3"], 99 - 8)
        self.assertEqual(len(argv_lines(self.argvlog)), n0, "CLI must not run without its source")
    def test_07h_source_checksum_mismatch(self):
        mm.S.src_corrupt.add("ref4")
        r = self.res(self.ref_job("ref4", WEBP), 40)
        self.assertEqual((r["ok"], r["error_code"], r["retryable"]), (False, "MUSE_SOURCE_FETCH_FAILED", True))
    def test_07i_content_range_mismatch_is_fetch_failed(self):
        n0 = len(argv_lines(self.argvlog))
        mm.S.src_bad_cr.add("ref5")
        r = self.res(self.ref_job("ref5", WEBP), 120)
        self.assertEqual((r["ok"], r["error_code"], r["retryable"]), (False, "MUSE_SOURCE_FETCH_FAILED", True))
        self.assertEqual(len([e for e in mm.S.events if e[:2] == ("src", "ref5")]), 8)
        self.assertEqual(len(argv_lines(self.argvlog)), n0, "CLI must not run without its source")
    def test_07d_never_mixes_legacy_and_subagent(self):
        # Run our own upload + resumed image edit; an empty log must not pass in isolation.
        n0 = len(argv_lines(self.argvlog))
        snapshot = "5421fa39-fc25:v6485l"
        r = self.res(self.job("edit-resume", prompt="continue edit", resume_snapshot_id=snapshot,
                              source_images=[{"base64": b64(PNG)}]))
        self.assertTrue(r["ok"], r)
        calls = argv_lines(self.argvlog)
        self.assertEqual(len(calls) - n0, 2)
        upload, edit = calls[n0:]
        self.assertIn("--image-file", upload)
        self.assertIn("--upload-only", upload)
        self.assertEqual(edit[edit.index("--resume-from-snapshot-id") + 1], snapshot)
        self.assertIn("--conversation-json", edit)
        for call in calls:
            self.assertFalse(any(x in call for x in LEGACY) and any(x in call for x in SUBAGENT), call)
    def test_08_cancel_via_heartbeat(self):
        mm.S.cancel.add("c1"); t0 = time.time()
        r = self.res(self.job("c1", prompt="sleep"), 30)
        self.assertEqual(r["error_code"], "MUSE_CANCELLED"); self.assertLess(time.time() - t0, 15)
    def test_09_job_gone_bridge_continues(self):
        # This bridge has one slot: the next result fences completion of the previous job.
        mm.S.gone.add("g1")
        self.job("g1")
        self.assertTrue(self.res(self.job("after-gone"))["ok"])
        self.assertIn(("g1", 0), mm.S.chunks)
        self.assertEqual([e for e in mm.S.events if e[1] == "g1"], [("ack", "g1"), ("result-gone", "g1")])
        self.assertNotIn("g1", mm.S.results)
    def test_09b_ack_gone_job_not_executed(self):
        n0 = len(argv_lines(self.argvlog))
        mm.S.ack_gone.add("ag1")
        self.job("ag1")
        self.assertTrue(self.res(self.job("after-ag", prompt="next job"))["ok"])
        self.assertEqual([e for e in mm.S.events if e[1] == "ag1"], [("ack-gone", "ag1")])
        self.assertNotIn("ag1", mm.S.results)
        calls = argv_lines(self.argvlog)[n0:]
        self.assertEqual(len(calls), 1, "CLI must not run without an ack")
        self.assertEqual(json.loads(calls[0][calls[0].index("--conversation-json") + 1]), [{"text": "next job"}])
    def test_09c_flaky_ack_retried(self):
        mm.S.ack_flaky["af1"] = 1
        r = self.res(self.job("af1", prompt="ok"))
        self.assertTrue(r["ok"], r)
        self.assertEqual([e for e in mm.S.events if e[1] == "af1"], [("ack-503", "af1"), ("ack", "af1")])
    def test_09d_stale_heartbeat_cannot_kill_next_job(self):
        # Codex r1 P1: job A's heartbeat is still in flight when A ends and B starts; its late
        # 410 must not kill B's CLI.
        mm.S.hb_delay["slowA"] = 4
        self.job("slowA", prompt="slow A"); self.job("slowB", prompt="slow B")
        self.assertTrue(self.res("slowA", 30)["ok"])
        r = self.res("slowB", 40)
        self.assertTrue(r["ok"], r)
    def test_10_tempdirs_cleaned(self):
        import glob
        self.assertTrue(self.res(self.job("cleanup"))["ok"])
        # the result is posted before the job dir is removed, so give cleanup a moment
        for _ in range(100):
            left = glob.glob(os.path.join(self.tmp, "muse-job-*"))
            if not left: break
            time.sleep(0.1)
        self.assertEqual(left, [])
    def test_11_second_instance_refused(self):
        r = subprocess.run([sys.executable, "-I", BRIDGE, "--state-dir", self.home, "--cli", FAKE, "run"], stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
        self.assertIn("已在运行".encode(), r.stdout)
    def test_12_status(self):
        r = subprocess.run([sys.executable, "-I", BRIDGE, "--state-dir", self.home, "status"], stdout=subprocess.PIPE, timeout=10)
        self.assertEqual(r.returncode, 0); self.assertIn("运行中".encode(), r.stdout)
    def test_13_stop_during_job_reports_lost(self):
        # The fake CLI appends to argvlog after launch, not at enqueue or ack.
        # Stop only once the sleeping process is in flight, even on a loaded runner.
        offset = os.path.getsize(self.argvlog)
        deadline = time.monotonic() + 20
        self.job("s1", prompt="sleep")
        while os.path.getsize(self.argvlog) == offset:
            self.assertIsNone(self.proc.poll(), "bridge exited before CLI launch")
            if time.monotonic() >= deadline:
                self.fail("sleeping job never reached the CLI")
            time.sleep(0.02)
        self.assertIn("s1", mm.S.acked)
        self.proc.send_signal(signal.SIGTERM)
        r = self.res("s1", max(0, deadline - time.monotonic()))
        self.assertEqual(r["error_code"], "MUSE_BRIDGE_LOST")
        self.assertEqual(r.get("error_message"), "bridge 正在停止"); self.assertTrue(r.get("retryable"))
        self.assertEqual(self.proc.wait(20), 0)
    def test_14_log_hygiene(self):
        self.assert_log_hygiene()
    def assert_log_hygiene(self):
        log = open(os.path.join(self.home, "bridge.log")).read()
        for s in (mm.TOKEN, "红狐", "fbcdn", "sleep", "multi"):
            self.assertNotIn(s, log, s)
        st = os.stat(os.path.join(self.home, "bridge.log")); self.assertEqual(st.st_mode & 0o077, 0)

class FreshStateDir(unittest.TestCase):
    """status/stop on a machine where the bridge never ran (no state dir yet)."""
    def test_status_and_stop_without_state_dir(self):
        base = tempfile.mkdtemp()
        for cmd, rc, text in (("status", 1, "未运行"), ("stop", 0, "没有在运行")):
            home = os.path.join(base, "fresh-" + cmd, ".muse-bridge")
            r = subprocess.run([sys.executable, "-I", BRIDGE, "--state-dir", home, cmd],
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=10)
            self.assertEqual(r.returncode, rc, r.stdout); self.assertIn(text.encode(), r.stdout)
            self.assertNotIn(b"Traceback", r.stdout)
            self.assertEqual(os.stat(home).st_mode & 0o777, 0o700)

class Auth(unittest.TestCase):
    def test_bad_token_exits(self):
        srv = mm.start(); home = tempfile.mkdtemp()
        with open(os.path.join(home, "token"), "w") as f: f.write("mbr_wrong")
        r = subprocess.run([sys.executable, "-I", BRIDGE, "--state-dir", home, "--cli", FAKE, "run", "--server",
                            "http://127.0.0.1:%d" % srv.server_port], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
        self.assertEqual(r.returncode, 2); self.assertIn("token".encode(), r.stdout); self.assertNotIn(b"mbr_wrong", r.stdout)
    def test_superseded_exits_and_daemon_start_stop(self):
        srv = mm.start(); home = tempfile.mkdtemp()
        with open(os.path.join(home, "token"), "w") as f: f.write(mm.TOKEN)
        r = subprocess.run([sys.executable, "-I", BRIDGE, "--state-dir", home, "--cli", FAKE, "start", "--server",
                            "http://127.0.0.1:%d" % srv.server_port], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, timeout=30)
        self.assertEqual(r.returncode, 0, r.stdout); self.assertIn("后台启动".encode(), r.stdout)
        self.assertEqual(r.stdout.count("自检".encode()), 1)
        time.sleep(1); mm.S.session = "someone-else"; time.sleep(5)
        s = subprocess.run([sys.executable, "-I", BRIDGE, "--state-dir", home, "status"], stdout=subprocess.PIPE, timeout=10)
        self.assertIn("未运行".encode(), s.stdout); self.assertIn("接管".encode(), s.stdout)

class Foreign403(BaseHTTPRequestHandler):
    """Stands in for a VM egress proxy / CDN: 403 with an HTML page, never the master's JSON."""
    def log_message(self, *a): pass
    def version_string(self): return "egress-proxy"
    def _deny(self):
        n = int(self.headers.get("Content-Length") or 0); self.rfile.read(n)
        body = b"<html><head><style>p{}</style></head><body><h1>403 Forbidden</h1><p>Request denied by egress policy mbr_leak</p></body></html>"
        self.send_response(403); self.send_header("Content-Length", str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        if self.path == "/healthz":
            self.send_response(200); self.send_header("Content-Length", "2"); self.end_headers(); self.wfile.write(b"ok")
        else: self._deny()
    do_POST = do_PUT = _deny

class Blocking(unittest.TestCase):
    """A 403 written by something in front of the master must not be reported as a bad token."""
    def setUp(self):
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), Foreign403)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = "http://127.0.0.1:%d" % self.srv.server_port
    def tearDown(self): self.srv.shutdown()
    def run_bridge(self, *cmd):
        home = tempfile.mkdtemp()
        with open(os.path.join(home, "token"), "w") as f: f.write(mm.TOKEN)
        return subprocess.run([sys.executable, "-I", BRIDGE, "--state-dir", home, "--cli", FAKE] + list(cmd),
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
    def test_foreign_403_is_not_a_token_error(self):
        r = self.run_bridge("run", "--force", "--server", self.url)
        self.assertEqual(r.returncode, 3, r.stdout)
        out = r.stdout.decode()
        self.assertIn("不是个人版服务端返回的", out); self.assertIn("egress-proxy", out); self.assertIn("Request denied", out)
        self.assertNotIn("重新签发", out); self.assertNotIn(mm.TOKEN, out); self.assertNotIn("mbr_leak", out)
        self.assertNotIn("<h1>", out)
    def test_start_refuses_when_post_is_blocked(self):
        r = self.run_bridge("start", "--server", self.url)
        self.assertEqual(r.returncode, 1, r.stdout); self.assertIn("自检未通过".encode(), r.stdout)
    def test_check_flags_blocked_post(self):
        r = self.run_bridge("check", "--server", self.url)
        out = r.stdout.decode()
        self.assertNotEqual(r.returncode, 0, out)
        self.assertIn("✓ 能连到 server", out); self.assertIn("✗ bridge 接口可用", out); self.assertIn("HTTP 403 不是个人版服务端", out)
    def test_check_passes_against_master_without_real_token(self):
        srv = mm.start(); before = (mm.S.hellos, mm.S.session, mm.S.auth_fails)
        r = self.run_bridge("check", "--server", "http://127.0.0.1:%d" % srv.server_port)
        out = r.stdout.decode()
        self.assertIn("✓ bridge 接口可用", out, out)
        # never logged in, never took over a session, never counted as a failed login
        self.assertEqual((mm.S.hellos, mm.S.session, mm.S.auth_fails), before)

class MasterErrors(unittest.TestCase):
    def test_master_401_vs_others(self):
        self.assertEqual(mb.master_error_code(b'{"error":{"code":"UNAUTHORIZED"}}'), "UNAUTHORIZED")
        for body in (b"", b"<html>403</html>", b'{"error":"bad"}', b"[1]", b"\xff"):
            self.assertIsNone(mb.master_error_code(body))
    def test_foreign_diagnosis_scrubs_secrets(self):
        # One input per rule, each followed by a marker that must survive, so no rule hides another.
        cases = [
            (b"<pre>Proxy-Authorization: Basic dXNlcjpzZWNyZXQ=</pre> KEEP", ("dXNlcjpzZWNyZXQ", "user:secret")),
            (b"Authorization: Bearer abc.def\nKEEP", ("abc.def",)),
            (b"Cookie: sid=s3cr3t; x=1\nKEEP", ("s3cr3t",)),
            (b'{"Cookie":"sid=s3cr3t","KEEP":1}', ("s3cr3t",)),
            (b'Cookie: sid="s3cr3t"\nKEEP', ("s3cr3t",)),
            (json.dumps({"Cookie": 'sid="s3cr3t"', "KEEP": 1}).encode(), ("s3cr3t",)),
            (json.dumps({"password": 'a"b\\"s3cr3t', "KEEP": 1}).encode(), ("s3cr3t",)),
            (b"password=p\"s3cr3t\" KEEP", ("s3cr3t",)),
            (b'{"password":"p4ssword","KEEP":1}', ("p4ssword",)),
            (b"{'api_key': 'k3y'} KEEP", ("k3y",)),
            (b"token=tok123&KEEP", ("tok123",)),
            (b'{"access_token":"at999"} KEEP', ("at999",)),
            (b"see http://u:p@proxy:8080/x KEEP", ("u:p@", "proxy:8080")),
            (b"proxy u:p@10.0.0.1 KEEP", ("u:p@",)),
            (b'{"u":"https:\\/\\/scontent.xx.fbcdn.net\\/v\\/t1.png?oh=abc"} KEEP', ("fbcdn", "scontent")),
            (b"https://meta.example/p?sig=1 KEEP", ("meta.example", "sig=1")),
            (b"mbr_bodytoken KEEP", ("mbr_bodytoken",)),
            (b"opaque ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 KEEP", ("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123",)),
        ]
        for body, leaks in cases:
            out = mb.describe_foreign(403, {}, body, "https://h.example/api/muse-bridge/v1/hello")
            for leak in leaks:
                self.assertNotIn(leak, out, body)
            self.assertIn("KEEP", out, body)
        out = mb.describe_foreign(403, {"Server": "squid mbr_servertoken", "cf-ray": "Basic Zm9vOmJhcg=="}, b"",
                                  "https://h.example/x")
        self.assertNotIn("mbr_servertoken", out); self.assertNotIn("Zm9vOmJhcg", out)
        self.assertIn("HTTP 403", out); self.assertIn("squid", out)
    def test_proxy_for_drops_credentials(self):
        old = dict(os.environ)
        try:
            for k in list(os.environ):
                if k.lower().endswith("_proxy"): del os.environ[k]
            self.assertEqual(mb.proxy_for("https://x.example"), "无")
            os.environ["https_proxy"] = "http://user:secret@proxy.internal:3128"
            self.assertEqual(mb.proxy_for("https://x.example"), "proxy.internal:3128")
        finally:
            os.environ.clear(); os.environ.update(old)

def case_names(suite):
    for case in suite:
        if isinstance(case, unittest.TestSuite):
            yield from case_names(case)
        else:
            yield case.id().split(".", 1)[1]

def parallel_ci():
    # Two real 39s retry schedules. Separate interpreters keep the mock master,
    # sessions, argv log and job directories private. No production timer changes.
    slow = ("E2E.test_07g_source_download_failure_is_a_result",
            "E2E.test_07i_content_range_mismatch_is_fetch_failed")
    names = list(case_names(unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])))
    # Retire each retry interpreter before reusing its slot: an outstanding
    # mock /poll can otherwise consume another class's first job. Keep the
    # long-lived bridge sequence and the three-slot sequence intact.
    batches = [[slow[0]], [slow[1]],
               [n for n in names if n.startswith("E2E.") and n not in slow],
               [n for n in names if n.startswith("Concurrent.")],
               [n for n in names if not n.startswith(("E2E.", "Concurrent."))]]
    if len(names) != len(set(names)) or sorted(sum(batches, [])) != sorted(names) or not all(batches):
        raise RuntimeError("invalid Muse test partition")

    children = {}
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    deadline = time.monotonic() + 260
    def collect_oldest():
        child = next(iter(children))
        count = children[child]
        output, _ = child.communicate(timeout=max(1, deadline - time.monotonic()))
        sys.stderr.buffer.write(output)
        if child.returncode or not output.endswith(("MUSE_BATCH_OK %d\n" % count).encode()):
            raise RuntimeError("Muse suite failed or exited without a receipt")
        del children[child]

    try:
        for batch in batches:
            if len(children) == 3:
                collect_oldest()
            child = subprocess.Popen(
                [sys.executable, "-I", "-B", "-W", "ignore", __file__, "--ci-worker", *batch],
                start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            children[child] = len(batch)
        while children:
            collect_oldest()
        print("MUSE_CI_OK", len(names))
    finally:
        for child in children:
            try: os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError: pass
            child.wait()

if __name__ == "__main__":
    if sys.argv[1:] == ["--ci-parallel"]:
        parallel_ci()
    elif sys.argv[1:2] == ["--ci-worker"]:
        names = sys.argv[2:]
        suite = unittest.defaultTestLoader.loadTestsFromNames(names, sys.modules[__name__])
        if not names or list(case_names(suite)) != names:
            raise RuntimeError("unexpected Muse worker test list")
        result = unittest.TextTestRunner(verbosity=2).run(suite)
        if not result.wasSuccessful() or result.skipped or result.testsRun != len(names):
            sys.exit(1)
        print("MUSE_BATCH_OK", len(names))
    else:
        unittest.main(verbosity=2)
