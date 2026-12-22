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

    def foreground(self):
        return self.focus

    def tap(self, *p):
        self.actions = ("tap", *p)

    def swipe(self, *p):
        self.actions = ("swipe", *p)

    def back(self):
        self.actions = ("back",)


class Events(unittest.TestCase):
    def test_commands(self):
        for op, points in [("tap", [140, 540]), ("swipe", [35, 800, 400, 170]), ("back", [])]:
            device = Device()
            self.assertTrue(accept(json.dumps(dict(op=op, points=points, seq=2)), 2, device, .2))
            self.assertEqual(device.actions, (op, *points))

    def test_no_stale_system_or_background_actions(self):
        device = Device()
        for x, y, seq, age in [(14, 62, 3, 1), (120, 1490, 3, 1), (690, 450, 3, 1),
                               (50, 250, 2, 1), (70, 500, 3, 8)]:
            self.assertIsNone(accept(json.dumps(dict(op="tap", seq=seq, points=[x, y])), 3, device, age))
        device.focus = False
        with self.assertRaises(RuntimeError):
            accept('{"op":"back","seq":3,"points":[]}', 3, device, .1)
        self.assertIsNone(device.actions)

    def test_reject_extra_fields_and_bad_input(self):
        d = Device()
        for cmd in [dict(op="shell", points=[]), dict(op="tap", points=[True, 3]),
                    dict(op="swipe", points=[12, 200, 45, -1]), dict(op="back", points=[], extra="k")]:
            with self.assertRaises(ValueError):
                accept(json.dumps(dict(seq=1, **cmd)), 1, d, .2)
        self.assertFalse(accept('{"op":"stop"}', 1, d, 1))
        self.assertIsNone(d.actions)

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
