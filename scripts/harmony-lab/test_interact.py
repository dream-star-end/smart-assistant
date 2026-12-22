import base64
import json
import unittest
import time
from unittest.mock import patch
import interact as mod
from interact import accept, interact


class Device:
    bounds = (10, 50, 680, 1540)
    actions = None
    focus = True
    logs = None

    def foreground(self):
        return self.focus

    def tap(self, *p):
        self.actions = ("tap", *p)

    def longpress(self, *p):
        self.actions = ("longpress", *p)

    def swipe(self, *p):
        self.actions = ("swipe", *p)

    def back(self):
        self.actions = ("back",)

    def text(self, value):
        self.actions = ("text", value)

    def key(self, name):
        self.actions = ("key", name)

    def recent_logs(self, max_lines=25):
        return list(self.logs or [])[:max_lines]


class Events(unittest.TestCase):
    def test_commands(self):
        for op, points in [("tap", [140, 540]), ("longpress", [140, 540]),
                           ("swipe", [35, 800, 400, 170]), ("back", [])]:
            device = Device()
            self.assertTrue(accept(json.dumps(dict(op=op, points=points, seq=2)), 2, device, .2))
            self.assertEqual(device.actions, (op, *points))
        device = Device()
        self.assertTrue(accept(json.dumps(dict(op="text", seq=2, text="你好 Harmony")), 2, device, .2))
        self.assertEqual(device.actions, ("text", "你好 Harmony"))
        for k in ("home", "enter", "backspace", "relaunch"):
            device = Device()
            self.assertTrue(accept(json.dumps(dict(op="key", seq=2, key=k)), 2, device, .2))
            self.assertEqual(device.actions, ("key", k))
        self.assertEqual(accept('{"op":"keyframe"}', 2, device, .2), "keyframe")

    def test_no_stale_system_or_background_actions(self):
        device = Device()
        # Top nav (y=62) and bottom tab (y=1490, y=1539) inside bounds are now permitted.
        for x, y in [(14, 62), (120, 1490), (120, 1539)]:
            self.assertTrue(accept(json.dumps(dict(op="tap", seq=3, points=[x, y])), 3, device, 1))
        device.actions = None
        # Outside window bounds, stale seq, or >5.0s age are still rejected.
        for x, y, seq, age in [(14, 49, 3, 1), (120, 1540, 3, 1), (690, 450, 3, 1),
                               (50, 250, 2, 1), (70, 500, 3, 5.5)]:
            self.assertIsNone(accept(json.dumps(dict(op="tap", seq=seq, points=[x, y])), 3, device, age))
        device.bounds = (0, 0, 720, 1560)
        for x, y in [(100, 23), (100, 1548)]:
            self.assertIsNone(accept(json.dumps(dict(op="tap", seq=3, points=[x, y])), 3, device, 1))
        for x, y in [(100, 24), (100, 1547)]:
            self.assertTrue(accept(json.dumps(dict(op="tap", seq=3, points=[x, y])), 3, device, 1))
        device.actions = None
        device.focus = False
        with self.assertRaises(RuntimeError):
            accept('{"op":"back","seq":3,"points":[]}', 3, device, .1)
        self.assertIsNone(device.actions)

    def test_reject_extra_fields_and_bad_input(self):
        d = Device()
        for cmd in [dict(op="shell", points=[]), dict(op="tap", points=[True, 3]),
                    dict(op="swipe", points=[12, 200, 45, -1]), dict(op="back", points=[], extra="k"),
                    dict(op="longpress", points=[12]),
                    dict(op="text", text=""), dict(op="text", text="x" * 501),
                    dict(op="text", text="bad\x00char"), dict(op="text", text="bad\rchar"),
                    dict(op="key", key="power"), dict(op="key", key="enter", points=[])]:
            with self.assertRaises(ValueError):
                accept(json.dumps(dict(seq=1, **cmd)), 1, d, .2)
        self.assertFalse(accept('{"op":"stop"}', 1, d, 1))
        self.assertIsNone(d.actions)

    def test_diag_emitted_on_foreground_loss_and_sanitized(self):
        d = Device()
        d.focus = False
        d.logs = ["E JS crash at /home/secret/app.ets token=abc123456789"]
        printed = []
        with patch.object(mod, "receive", return_value=None), \
                patch("builtins.print", side_effect=lambda *a, **k: printed.append(" ".join(str(x) for x in a))):
            self.assertIsNone(interact(d, lambda: self.fail("background capture"), lambda: True, miss_limit=2, miss_wait=0))
        diag_lines = [p for p in printed if p.startswith("DIAG ")]
        self.assertEqual(len(diag_lines), 1)
        payload = json.loads(base64.b64decode(diag_lines[0].split(" ", 1)[1]).decode("utf-8"))
        self.assertIn("lastError", payload)
        self.assertNotIn("/home/secret", payload["lines"][0])
        self.assertNotIn("abc123456789", payload["lines"][0])

    def test_inflight_equivalent_frame_not_replayable_after_change(self):
        cmd = '{"op":"tap","seq":10,"points":[120,140]}'
        d = Device()
        self.assertIsNone(accept(cmd, 11, d, 0.1, {}))
        self.assertIsNone(accept(cmd, 11, d, 0.1, {10: time.monotonic() - 8}))
        self.assertIsNone(d.actions)
        self.assertTrue(accept(cmd, 11, d, 0.1, {10: time.monotonic() - 1}))
        self.assertEqual(d.actions, ("tap", 120, 140))

    def test_app_exit_ends_capture_but_device_loss_is_not_success(self):
        d = Device()
        d.focus = False
        with patch.object(mod, "receive", return_value=None):
            self.assertIsNone(interact(d, lambda: self.fail("background capture"), lambda: True, miss_limit=2, miss_wait=0))
        d.focus = True

        def transition():
            d.focus = False
            return b"not an app frame"

        with patch.object(mod, "receive", return_value=None):
            self.assertIsNone(interact(d, transition, lambda: True, miss_limit=2, miss_wait=0))
        with self.assertRaisesRegex(RuntimeError, "lost device"):
            interact(d, lambda: self.fail("unbound capture"), lambda: False, miss_limit=2, miss_wait=0)

    def test_transient_focus_dip_recovers_without_leaking_background_frame(self):
        png = bytearray(70)
        png[:8] = b"\x89PNG\r\n\x1a\n"
        png[16:24] = b"\0\0\x02\xd0\0\0\x06\x18"
        valid = bytes(png)

        class Flicker(Device):
            def __init__(self):
                self.states = iter([True, False, False, True, True])

            def foreground(self):
                return next(self.states, False)

        d = Flicker()
        captures = [b"discarded-during-transition", valid]
        printed = []

        def fake_capture():
            return captures.pop(0)

        with patch.object(mod, "receive", side_effect=[None, None, None, b'{"op":"stop"}']), \
                patch("builtins.print", side_effect=lambda *a, **k: printed.append(a)):
            self.assertIsNone(interact(d, fake_capture, lambda: True, miss_limit=4, miss_wait=0))
        self.assertEqual(len(printed), 1)
        self.assertEqual(printed[0][0], "PNG")
        self.assertEqual(printed[0][1], 1)
