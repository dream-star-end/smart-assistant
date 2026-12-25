"""Offline scheduler/heartbeat tests. No real browser, credentials or generation."""
import importlib.util
from pathlib import Path
import threading
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location("flow_bridge", Path(__file__).resolve().parents[1] / "flow_bridge.py")
bridge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bridge)


class PoolWorkerTest(unittest.TestCase):
    def run_batch(self, slots, expected, *, capacity=4, parallel=True, studio=True):
        # Exercise the real worker, assignment preflight fence, result, and
        # shutdown. Only the non-local transport and paid generation are stubbed.
        jobs = [
            dict(job_id="fj_" + ("%036d" % n), job_nonce=str(n), timeout_sec=60,
                 **({"pool_slot": slot, "studio_browser": True} if slot else {}))
            for n, slot in enumerate(slots)
        ]
        stop = threading.Event()
        lock = threading.Lock()
        ready = threading.Event()
        active = set()
        calls, results, offered, peaks, overlaps = [], [], [], [], []

        class Hub:
            session = None

            def call(self, method, path, body, *args, **kwargs):
                if path == "/hello":
                    offered.append(body["max_concurrency"])
                    return dict(session_id="offline", heartbeat_sec=2, poll_hold_sec=1, max_concurrency=capacity,
                                **({"pool_parallel": True} if parallel else {}))
                if path == "/poll":
                    if jobs:
                        return {"job": jobs.pop(0)}
                    if not stop.wait(4):
                        raise AssertionError("worker failed to drain assignments")
                    return None
                if path.endswith("/heartbeat"):
                    return {"cancel": False}
                if path.endswith("/result"):
                    with lock:
                        results.append(body["job_nonce"])
                        if len(results) == len(slots):
                            stop.set()
                    return None
                raise AssertionError("unexpected bridge operation")

        def generation(assignment, cli, profile, root):
            lane = assignment.job.get("pool_slot")
            with lock:
                if lane in active:
                    overlaps.append(lane)
                active.add(lane)
                calls.append(assignment.job["job_nonce"])
                peaks.append(len(active))
                if len(active) >= expected:
                    ready.set()
            # This is a barrier, not a throughput/timing assertion.
            if not ready.wait(2):
                raise AssertionError("independent windows never ran together")
            with lock:
                active.discard(lane)
            return {"ok": True, "files": []}

        hub = Hub()
        hub.studio = studio
        with patch.object(bridge.Assignment, "generate", generation):
            bridge.work(hub, "unused", ["first", "second"], stop)
        self.assertEqual(offered, [4 if studio else 1])
        self.assertEqual(overlaps, [])
        self.assertEqual(max(peaks), expected)
        self.assertCountEqual(calls, map(str, range(len(slots))))
        self.assertCountEqual(results, calls)

    def test_parallel_numbered_slots_and_negotiated_limit(self):
        self.run_batch([1, 2, 3, 4], 4)
        self.run_batch([1, 2, 3, 4], 2, capacity=2)

    def test_cancel_and_redispatch_do_not_overlap_the_same_window_or_cli(self):
        # Simulate a second poll for a just-cancelled window while the old
        # process is still exiting. A different slot must still make progress.
        self.run_batch([1, 1, 3], 2)
        self.run_batch([None, None, 3], 2)

    def test_mixed_releases_and_standalone_keep_single_lane(self):
        self.run_batch([1, 2], 1, parallel=False)
        self.run_batch([1, 2], 1, capacity=1)
        self.run_batch([None, None], 1, studio=False)
