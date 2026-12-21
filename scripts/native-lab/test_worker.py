"""Offline transport/driver fixtures only. Never require real credentials, ADB or a Mac."""
import hashlib
import io
import json
from pathlib import Path
import plistlib
import queue
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from PIL import Image

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import entry
import relay
import android_node
import ios_node
import worker


def picture(size, color="orange"):
    output = io.BytesIO()
    Image.new("RGB", size, color).save(output, "PNG")
    return output.getvalue()


class Protocol(unittest.TestCase):
    def test_relay_only_accepts_the_two_pinned_operations_and_probe(self):
        digest = "b" * 64
        for mode in ("video", "start"):
            args = relay.arguments("clarvy-ios-lab", [mode, digest])
            self.assertEqual(args[-3:], ["clarvy-ios", mode, digest])
            self.assertEqual(entry.parse("ios", " ".join(args[-2:]))[-3:], ["ios", mode, digest])
        self.assertEqual(entry.parse("android", "probe")[-1], "probe")
        for raw in ("", "probe x", "video", "video " + digest + " extra", "start " + digest + "\n"):
            with self.assertRaises(ValueError):
                entry.parse("android", raw)
            with self.assertRaises(ValueError):
                relay.arguments("clarvy-android-lab", raw.split(" "))

    def test_encoded_images(self):
        for platform, size in [("android", (720, 1560)), ("ios", (1170, 2532))]:
            png = picture(size)
            h, packet = worker.encode(png, platform, False)
            self.assertEqual(h, hashlib.sha256(packet).hexdigest())
            self.assertEqual(Image.open(io.BytesIO(packet)).size, worker.SIZES[platform][0])
            _, vp8 = worker.encode(png, platform, True)
            self.assertEqual(vp8[3:6], bytes.fromhex("9d012a"))
            chunk = b"WEBPVP8 " + len(vp8).to_bytes(4, "little") + vp8 + b"\x00" * (len(vp8) % 2)
            image = Image.open(io.BytesIO(b"RIFF" + len(chunk).to_bytes(4, "little") + chunk))
            self.assertEqual(image.size, worker.SIZES[platform][1])
            self.assertGreater(image.getpixel((30, 80))[0], 220)
        with self.assertRaises(ValueError):
            worker.encode(picture((844, 390)), "ios", True)

    def test_input_scope(self):
        self.assertTrue(worker.matches(dict(op="back", seq=5, points=[]), "ios"))
        for cmd in [dict(op="tap", seq=1, points=[390, 5]), dict(op="tap", seq=True, points=[3, 4]),
                    dict(op="swipe", seq=5, points=[0, 0, -1, 7]), dict(op="exec", seq=5, points=[])]:
            self.assertFalse(worker.matches(cmd, "ios"))
        done = threading.Event()
        worker.read_controls(io.BytesIO(b'{"op":"stop"}\n'), queue.Queue(), done, "android")
        self.assertTrue(done.is_set())

    def test_old_frame_cannot_cross_screen_change(self):
        stop = threading.Event()
        inputs = queue.Queue()
        colors = iter(("orange", "red", "orange"))
        class Device:
            def frame(self):
                return picture((720, 1560), next(colors)), 3

            def act(self, *args):
                raise AssertionError("stale input")
        def receive(line):
            if line.startswith("VP8 3 "):
                inputs.put(dict(seq=1, op="back", points=[]))
            if line == "STALE":
                stop.set()
        with patch.object(worker, "emit", receive):
            worker.stream(Device(), "android", True, inputs, stop)
        self.assertTrue(stop.is_set())

    def test_real_appkit_unix_socket_with_controlled_frames(self):
        pool = (ROOT.parents[1] / "packages/commercial/agent-sandbox/ccb-baseline/skills"
                / "coding-suite/scripts/appkit/device_pool")
        sys.path.insert(0, str(pool))
        from cast_bridge import PrivateServer, endpoint
        def dispatch(route, data):
            self.assertEqual(route, "/frame")
            self.assertEqual(data, {"after": 0})
            return 200, 5, b"validated fixture"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp).resolve()
            with PrivateServer(path, dispatch) as server:
                thread = threading.Thread(target=server.serve_forever, args=(.05,))
                thread.start()
                try:
                    device = android_node.Android(endpoint(path), threading.Event())
                    self.assertEqual(device.frame(), (b"validated fixture", 5))
                finally:
                    server.shutdown()
                    thread.join()
            self.assertFalse(Path(endpoint(path)).exists())

    def test_android_waits_for_verified_new_frame(self):
        d = android_node.Android.__new__(android_node.Android)
        d.stopped = threading.Event()
        d.cursor = 8
        result = iter([(200, 0, b""), (200, 9, b"image"), (200, 0, b'{"busy":true}'),
                       (200, 10, b"new"), (200, 0, b'{"busy":false,"code":"ok"}')])
        calls = []
        def call(route, body):
            calls.append((route, body))
            return next(result)
        d.call = call
        self.assertTrue(d.act("tap", [4, 5], 8, time.monotonic() + 2))
        self.assertEqual(calls[0], ("/action", {"op": "tap", "frame": 8, "x": 4, "y": 5}))
        self.assertEqual(d.cursor, 10)

    def test_ios_only_targets_new_simulator_and_deletes_on_failure(self):
        udid = "c7979893-bf80-4049-8744-47bdee5600bd"
        calls = []
        def sim(*args, **kw):
            calls.append(args)
            if args[0] == "create":
                return udid.encode()
            self.assertEqual(args[1], udid)
            if args[0] == "install":
                raise ValueError("uninstallable")
        with tempfile.TemporaryDirectory() as tmp, patch.object(ios_node, "sim", sim):
            path = Path(tmp) / "Source.app"
            path.mkdir()
            (path / "Info.plist").write_bytes(plistlib.dumps(dict(
                CFBundleIdentifier="org.test", CFBundleSupportedPlatforms=["iPhoneSimulator"])))
            cfg = dict(artifact=str(path), digest=ios_node.bundle_digest(path), app="org.test",
                       device="test", runtime="test")
            released = threading.Event()
            with self.assertRaisesRegex(ValueError, "uninstallable"):
                with ios_node.open_device(cfg, Path(tmp), threading.Event(), lambda _: None, released):
                    self.fail("missing rejection")
            self.assertTrue(released.is_set())
            self.assertEqual([c[0] for c in calls][-2:], ["shutdown", "delete"])
            (path / "bad").symlink_to(path / "Info.plist")
            with self.assertRaises(ValueError):
                ios_node.bundle_digest(path)

    def test_ios_foreground_and_input_fences(self):
        d = ios_node.IOS("fixture", "org.test", threading.Event())
        d.session = "/session/fixture"
        with patch.object(ios_node, "rpc", return_value={"bundleId": "wrong", "pid": 1}), \
                patch.object(ios_node, "sim") as capture:
            with self.assertRaises(ValueError):
                d.frame()
            capture.assert_not_called()
        with patch.object(d, "frame", return_value=(b"", (12, "same"))), \
                patch.object(d, "guard", return_value=12), patch.object(ios_node, "rpc") as send:
            self.assertFalse(d.act("back", [], (12, "other"), time.monotonic()+1))
            send.assert_not_called()
            self.assertTrue(d.act("back", [], (12, "same"), time.monotonic()+1))
            self.assertEqual(send.call_args.args[2]["actions"][0]["actions"][0]["x"], 1)


if __name__ == "__main__":
    unittest.main()
