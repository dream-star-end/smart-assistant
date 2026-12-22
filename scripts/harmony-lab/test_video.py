import json
import time
import unittest
from unittest.mock import patch, MagicMock
from concurrent.futures import ThreadPoolExecutor
import video_worker as video


class TestStream(unittest.TestCase):
    def test_no_old_actions(self):
        phone = MagicMock(bounds=(0, 0, 720, 1560))
        tap = json.dumps(dict(op="tap", seq=1, points=[250, 600]))
        for age, name in [(3, "a"), (.1, "b")]:
            recent = {1: time.monotonic() - age, 2: time.monotonic()}
            self.assertIsNone(video.gesture(tap, phone, recent, 2, "a", name))
        phone.tap.assert_not_called()
        self.assertTrue(video.gesture(tap, phone, {1: time.monotonic(), 2: time.monotonic()}, 2, "a", "a"))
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

    def test_transient_focus_dip_after_gesture_recovers_without_exiting(self):
        phone = MagicMock(bounds=(0, 0, 720, 1560))
        encoder = MagicMock()
        encoder.read.return_value = ("a" * 64, "K", b"key")
        # Initial frames pass -> gesture arrives -> 2 brief False during UI transition -> recovers True -> stop.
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
        encoder.restart.assert_called_once()
