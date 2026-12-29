"""Offline unit tests for studio_runner.py artifact cleanup & RETRY hygiene."""
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("studio_runner", BASE / "studio_runner.py")
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)


def _touch(path: Path, data: bytes = b"x", age_sec: float = 0):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    if age_sec:
        ts = time.time() - age_sec
        os.utime(path, (ts, ts))
    return path


class StudioRunnerCleanupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.pw_dir = self.home / ".playwright-cli"
        self.pw_dir.mkdir(parents=True, exist_ok=True)
        self.bookmark = _touch(self.home / ".studio-flow-project", b"proj_12345678")

    def _run_main(self, req_obj, browser_side_effect):
        payload = (json.dumps(req_obj) + "\n").encode("utf-8")
        stdin_buf = io.BytesIO(payload)
        stdout_buf = io.BytesIO()

        class FakeStream:
            def __init__(self, buf):
                self.buffer = buf

            def write(self, s):
                self.buffer.write(s.encode("utf-8"))
                return len(s)

            def flush(self):
                pass

        with (
            patch.object(runner, "HOME", self.home),
            patch.object(runner, "browser", side_effect=browser_side_effect),
            patch.object(runner.sys, "stdin", FakeStream(stdin_buf)),
            patch.object(runner.sys, "stdout", FakeStream(stdout_buf)),
        ):
            runner.main()
        return stdout_buf.getvalue()

    def test_collect_ok_multi_slot_uses_exact_sha256_and_never_touches_concurrent_slot_artifacts(self):
        # Pre-existing artifacts before collect
        stale_media = _touch(self.pw_dir / "Macro-zoom-into-sunflower-643288da.mp4", b"old-mp4", age_sec=900)
        stale_snap = _touch(self.pw_dir / "page-2026-12-28T01-00-00.yml", b"snap", age_sec=900)
        other_slot_fresh = _touch(self.pw_dir / "Other-slot-active-video-aaaa1111.mp4", b"other-slot-bytes", age_sec=5)
        keep_non_artifact = _touch(self.pw_dir / "custom-config.ini", b"keep", age_sec=1200)
        symlink_target = _touch(self.home / "outside.mp4", b"outside", age_sec=1200)
        pw_symlink = self.pw_dir / "linked-old.mp4"
        pw_symlink.symlink_to(symlink_target)
        stale_tmp_dir = self.home / f"{runner.RUNNER_TMP_PREFIX}dead01"
        stale_tmp_dir.mkdir()
        _touch(stale_tmp_dir / "media", b"orphaned", age_sec=900)
        os.utime(stale_tmp_dir, (time.time() - 900, time.time() - 900))
        fresh_tmp_dir = self.home / f"{runner.RUNNER_TMP_PREFIX}live02"
        fresh_tmp_dir.mkdir()

        delivered_bytes = b"\x00\x00\x00\x18ftypmp42" + b"A" * 1024
        # Another concurrent slot creates an equal-sized different-content download, fresh snapshot,
        # and fresh .crdownload during our collect window — multi-slot mode must NOT delete any of them!
        same_size_other_slot = b"\x00\x00\x00\x18ftypmp42" + b"B" * 1024

        def fake_browser(_program, job, _root):
            _touch(self.pw_dir / "Water-bear-gripping-moss-b109db89.mp4", delivered_bytes)
            _touch(self.pw_dir / "Concurrent-slot1-same-size-eeee5555.mp4", same_size_other_slot)
            _touch(self.pw_dir / "Concurrent-slot3-inflight.mp4.crdownload", b"in-progress")
            _touch(self.pw_dir / "page-2026-12-28T23-55-00.yml", b"fresh-snapshot")
            _touch(self.pw_dir / "console-2026-12-28T23-55-00.log", b"fresh-console")
            Path(job["dest"]).write_bytes(delivered_bytes)
            return {"code": "OK", "mediaId": "media_12345678"}

        out = self._run_main(
            {
                "program": "",
                "maxBytes": 10 * 1024 * 1024,
                "job": {
                    "step": "collect",
                    "slot": 2,
                    "inputs": [],
                    "deadline": int((time.time() + 60) * 1000),
                },
            },
            fake_browser,
        )
        header, body = out.split(b"\n", 1)
        self.assertEqual(json.loads(header.decode("utf-8"))["code"], "OK")
        self.assertEqual(body, delivered_bytes)

        # Delivered original (exact SHA-256 match), stale media/snapshots, and stale temp dir are removed
        self.assertFalse((self.pw_dir / "Water-bear-gripping-moss-b109db89.mp4").exists())
        self.assertFalse(stale_media.exists())
        self.assertFalse(stale_snap.exists())
        self.assertFalse(stale_tmp_dir.exists())

        # Multi-slot concurrent files MUST all survive untouched
        self.assertTrue((self.pw_dir / "Concurrent-slot1-same-size-eeee5555.mp4").exists())
        self.assertTrue((self.pw_dir / "Concurrent-slot3-inflight.mp4.crdownload").exists())
        self.assertTrue((self.pw_dir / "page-2026-12-28T23-55-00.yml").exists())
        self.assertTrue((self.pw_dir / "console-2026-12-28T23-55-00.log").exists())
        self.assertTrue(other_slot_fresh.exists())
        self.assertTrue(keep_non_artifact.exists())
        self.assertTrue(pw_symlink.is_symlink())
        self.assertTrue(symlink_target.exists())
        self.assertTrue(fresh_tmp_dir.exists())
        self.assertTrue(self.bookmark.exists())
        self.assertEqual(self.bookmark.read_text(), "proj_12345678")

    def test_collect_retry_multi_slot_preserves_other_slot_partials_and_single_lane_cleans_own(self):
        other_slot_fresh = _touch(self.pw_dir / "Concurrent-slot-media-bbbb2222.mp4", b"slot1-ok", age_sec=2)
        stale_partial = _touch(self.pw_dir / "Old-download.crdownload", b"old-partial", age_sec=900)

        def fail_collect(_program, job, _root):
            Path(job["dest"]).write_bytes(b"truncated")
            _touch(self.pw_dir / "Concurrent-slot-cccc3333.mp4.crdownload", b"partial-bytes")
            _touch(self.pw_dir / "page-retry-err.yml", b"err-snap")
            return {"code": "RETRY", "stage": "driver"}

        # Multi-slot RETRY: removes stale partials & own dest, NEVER removes fresh shared partials/snapshots
        out1 = self._run_main(
            {
                "program": "",
                "maxBytes": 10 * 1024 * 1024,
                "job": {
                    "step": "collect",
                    "slot": 2,
                    "inputs": [],
                    "deadline": int((time.time() + 60) * 1000),
                },
            },
            fail_collect,
        )
        self.assertEqual(json.loads(out1.decode("utf-8").strip()), {"code": "RETRY", "stage": "driver"})
        self.assertFalse(stale_partial.exists())
        self.assertTrue((self.pw_dir / "Concurrent-slot-cccc3333.mp4.crdownload").exists())
        self.assertTrue((self.pw_dir / "page-retry-err.yml").exists())
        self.assertTrue(other_slot_fresh.exists())
        self.assertTrue(self.bookmark.exists())

        # Single-lane (slot=None) RETRY: cleans newly created partial & snapshot immediately
        def fail_single_lane(_program, job, _root):
            Path(job["dest"]).write_bytes(b"truncated")
            _touch(self.pw_dir / "Single-lane-fail.mp4.crdownload", b"partial")
            _touch(self.pw_dir / "page-single-lane.yml", b"snap")
            return {"code": "RETRY", "stage": "driver"}

        out_single = self._run_main(
            {
                "program": "",
                "maxBytes": 10 * 1024 * 1024,
                "job": {
                    "step": "collect",
                    "inputs": [],
                    "deadline": int((time.time() + 60) * 1000),
                },
            },
            fail_single_lane,
        )
        self.assertEqual(json.loads(out_single.decode("utf-8").strip()), {"code": "RETRY", "stage": "driver"})
        self.assertFalse((self.pw_dir / "Single-lane-fail.mp4.crdownload").exists())
        self.assertFalse((self.pw_dir / "page-single-lane.yml").exists())
        self.assertTrue(self.bookmark.exists())

        # Subsequent multi-slot retry succeeds cleanly and deletes only its SHA-256-matched file
        final_bytes = b"\x89PNG\r\n\x1a\n" + b"Z" * 512

        def ok_collect(_program, job, _root):
            _touch(self.pw_dir / "Recovered-prompt-dddd4444.png", final_bytes)
            Path(job["dest"]).write_bytes(final_bytes)
            return {"code": "OK", "mediaId": "media_recovered1"}

        out2 = self._run_main(
            {
                "program": "",
                "maxBytes": 10 * 1024 * 1024,
                "job": {
                    "step": "collect",
                    "slot": 2,
                    "inputs": [],
                    "deadline": int((time.time() + 60) * 1000),
                },
            },
            ok_collect,
        )
        header, body = out2.split(b"\n", 1)
        self.assertEqual(json.loads(header.decode("utf-8"))["code"], "OK")
        self.assertEqual(body, final_bytes)
        self.assertFalse((self.pw_dir / "Recovered-prompt-dddd4444.png").exists())
        self.assertTrue(other_slot_fresh.exists())


if __name__ == "__main__":
    unittest.main()
