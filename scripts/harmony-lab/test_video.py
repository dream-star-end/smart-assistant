import base64
import json
import time
import unittest
from unittest.mock import patch, MagicMock
from concurrent.futures import ThreadPoolExecutor
import video_worker as video


class TestStream(unittest.TestCase):
    def test_no_old_actions_and_animated_frames_allowed(self):
        phone = MagicMock(bounds=(0, 0, 720, 1560))
        tap = json.dumps(dict(op="tap", seq=1, points=[250, 600]))
        # Expired (> 5.0s) is rejected.
        recent_old = {1: time.monotonic() - 5.5, 2: time.monotonic()}
        self.assertIsNone(video.gesture(tap, phone, recent_old, 2, "a", "a"))
        phone.tap.assert_not_called()
        # Animated screen (before != current) within 5.0s window is allowed.
        recent_anim = {1: time.monotonic() - 3.0, 2: time.monotonic()}
        self.assertTrue(video.gesture(tap, phone, recent_anim, 2, "a", "b"))
        phone.tap.assert_called_once_with(250, 600)

    def test_focus_loss_drops_queued_frames(self):
        encoder = MagicMock()
        encoder.read.return_value = ("hash", "K", b"key")
        with ThreadPoolExecutor(max_workers=1) as pool, patch.object(video, "receive", side_effect=time.sleep), \
                patch("builtins.print") as out:
            video.pump(None, encoder, lambda: False, pool)
        out.assert_not_called()

    def test_failed_capture_or_disconnect_never_emits_a_frame(self):
        with ThreadPoolExecutor(max_workers=1) as pool, patch.object(video, "receive", return_value=None) as read, \
                patch("builtins.print") as out:
            encoder = MagicMock()
            encoder.read.side_effect = RuntimeError("failed")
            with self.assertRaises(RuntimeError):
                video.pump(None, encoder, lambda: True, pool)
            read.return_value = b'{"op":"stop"}'
            video.pump(None, encoder, lambda: True, pool)
            out.assert_not_called()

    def test_transient_focus_dip_after_gesture_recovers_without_restarting_encoder(self):
        phone = MagicMock(bounds=(0, 0, 720, 1560))
        encoder = MagicMock()
        # Animated frames with changing digests should NOT prevent clicks.
        frames = iter([(f"{i:064x}", "K" if i == 0 else "D", b"pkt") for i in range(20)])
        encoder.read.side_effect = lambda: next(frames)
        vis = iter([True, True, True, True, False, False, True, True, True])
        tap = json.dumps(dict(op="tap", seq=1, points=[250, 600])).encode()
        reads = iter([None, None, tap, None, None, b'{"op":"stop"}'])
        with ThreadPoolExecutor(max_workers=1) as pool, \
                patch.object(video, "receive", side_effect=lambda _w: next(reads, b'{"op":"stop"}')), \
                patch("builtins.print") as out:
            video.pump(phone, encoder, lambda: next(vis, True), pool, miss_limit=4, miss_wait=0)
        printed = [" ".join(str(a) for a in call.args) for call in out.call_args_list]
        self.assertTrue(any(p.startswith("VP8 1 K") for p in printed))
        self.assertIn("ACK", printed)
        phone.tap.assert_called_once_with(250, 600)
        encoder.restart.assert_not_called()

    def test_keyframe_and_relaunch_restart_encoder_properly(self):
        phone = MagicMock(bounds=(0, 0, 720, 1560))
        encoder = MagicMock()
        encoder.read.return_value = ("a" * 64, "K", b"key")
        keyframe = b'{"op":"keyframe"}'
        relaunch = json.dumps(dict(op="key", seq=1, key="relaunch")).encode()
        reads = iter([None, None, keyframe, None, None, relaunch, b'{"op":"stop"}'])
        with ThreadPoolExecutor(max_workers=1) as pool, \
                patch.object(video, "receive", side_effect=lambda _w: next(reads, b'{"op":"stop"}')), \
                patch("builtins.print") as out:
            video.pump(phone, encoder, lambda: True, pool, miss_limit=4, miss_wait=0)
        printed = [" ".join(str(a) for a in call.args) for call in out.call_args_list]
        # keyframe produces NO ACK/STALE; relaunch produces 1 ACK.
        self.assertEqual(printed.count("ACK"), 1)
        self.assertEqual(printed.count("STALE"), 0)
        phone.key.assert_called_once_with("relaunch")
        # 1 restart for keyframe + 1 restart for relaunch
        self.assertEqual(encoder.restart.call_count, 2)

    def test_diag_emitted_on_video_focus_loss(self):
        phone = MagicMock(bounds=(0, 0, 720, 1560))
        phone.recent_logs.return_value = ["E TypeError: undefined at /work/project/Index.ets"]
        encoder = MagicMock()
        encoder.read.return_value = ("a" * 64, "K", b"key")
        with ThreadPoolExecutor(max_workers=1) as pool, \
                patch.object(video, "receive", side_effect=lambda _w: (time.sleep(0.01), None)[1]), \
                patch("builtins.print") as out:
            video.pump(phone, encoder, lambda: False, pool, miss_limit=2, miss_wait=0)
        printed = [" ".join(str(a) for a in call.args) for call in out.call_args_list]
        diag = [p for p in printed if p.startswith("DIAG ")]
        self.assertEqual(len(diag), 1)
        payload = json.loads(base64.b64decode(diag[0].split(" ", 1)[1]).decode("utf-8"))
        self.assertIn("TypeError", payload["lines"][0])
        self.assertIn("foreground lost", payload["lastError"])
