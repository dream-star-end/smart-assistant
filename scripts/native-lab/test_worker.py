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
        self.assertTrue(worker.matches(dict(op="longpress", seq=5, points=[10, 20]), "android"))
        self.assertTrue(worker.matches(dict(op="text", seq=5, text="你好 Android\nline2"), "android"))
        self.assertTrue(worker.matches(dict(op="key", seq=5, key="enter"), "android"))
        self.assertTrue(worker.matches(dict(op="key", seq=5, key="backspace"), "android"))
        self.assertTrue(worker.matches(dict(op="key", seq=5, key="home"), "android"))
        self.assertTrue(worker.matches(dict(op="key", seq=5, key="relaunch"), "android"))
        self.assertTrue(worker.matches(dict(op="keyframe"), "android"))
        for cmd in [dict(op="tap", seq=1, points=[390, 5]), dict(op="tap", seq=True, points=[3, 4]),
                    dict(op="swipe", seq=5, points=[0, 0, -1, 7]), dict(op="exec", seq=5, points=[]),
                    dict(op="longpress", seq=5, points=[10]),
                    dict(op="text", seq=5, text=""), dict(op="text", seq=5, text="a" * 501),
                    dict(op="text", seq=5, text="bad\x00x"), dict(op="text", seq=5, text="bad\rx"),
                    dict(op="key", seq=5, key="power"), dict(op="keyframe", seq=1)]:
            self.assertFalse(worker.matches(cmd, "ios"))
        # Large UTF-8 text packet (> 512 bytes) is accepted up to 4096 bytes.
        big_text = json.dumps(dict(op="text", seq=1, text="中" * 400), ensure_ascii=False).encode("utf-8") + b"\n"
        self.assertGreater(len(big_text), 512)
        q = queue.Queue()
        done = threading.Event()
        worker.read_controls(io.BytesIO(big_text + b'{"op":"stop"}\n'), q, done, "android")
        self.assertTrue(done.is_set())
        self.assertEqual(q.get_nowait()["op"], "text")

    def test_animated_frames_allowed_and_expired_or_unknown_seq_rejected(self):
        stop = threading.Event()
        inputs = queue.Queue()
        colors = iter(("orange", "red", "blue", "green"))
        seen_actions = []

        class Device:
            def frame(self):
                return picture((720, 1560), next(colors, "green")), 3

            def act(self, op, arg, token, deadline):
                seen_actions.append((op, arg))
                return True

        emitted = []

        def receive(line):
            emitted.append(line)
            if line.startswith("VP8 2 "):
                inputs.put(dict(op="keyframe"))
            elif line.startswith("VP8 3 "):
                # Animated screen (frame 1 orange -> frame 2 red -> frame 3 blue) still accepts seq=1!
                inputs.put(dict(seq=1, op="back", points=[]))
            elif line == "ACK":
                # Unknown seq still produces STALE without clearing history.
                inputs.put(dict(seq=999, op="back", points=[]))
            elif line == "STALE":
                stop.set()

        with patch.object(worker, "emit", receive):
            worker.stream(Device(), "android", True, inputs, stop)
        self.assertTrue(stop.is_set())
        self.assertEqual(seen_actions, [("back", [])])
        self.assertEqual(emitted.count("ACK"), 1)
        self.assertEqual(emitted.count("STALE"), 1)

    def test_stream_emits_diag_on_device_error(self):
        import base64
        stop = threading.Event()

        class FailingDevice:
            def frame(self):
                raise RuntimeError("stream_focus_lost")

            def recent_logs(self, max_lines=30):
                return ["E/AndroidRuntime: FATAL EXCEPTION at /home/u/app.java token=secret999"]

        emitted = []
        with patch.object(worker, "emit", emitted.append):
            with self.assertRaises(RuntimeError):
                worker.stream(FailingDevice(), "android", True, queue.Queue(), stop)
        diag = [line for line in emitted if line.startswith("DIAG ")]
        self.assertEqual(len(diag), 1)
        payload = json.loads(base64.b64decode(diag[0].split(" ", 1)[1]).decode("utf-8"))
        self.assertIn("FATAL EXCEPTION", payload["lines"][0])
        self.assertNotIn("/home/u/", payload["lines"][0])
        self.assertNotIn("secret999", payload["lines"][0])
        self.assertEqual(payload["lastError"], "stream_focus_lost")

    def test_android_new_ops_cast_frames_and_node_fallback(self):
        kit = ROOT.parents[1] / "packages/commercial/agent-sandbox/ccb-baseline/skills/coding-suite/scripts/appkit"
        sys.path.insert(0, str(kit / "device_lab"))
        sys.path.insert(0, str(kit / "device_pool"))
        from android import Android as DeviceAndroid
        import cast_frames
        from unittest.mock import Mock

        # cast_frames allows permissioncontroller and retries focus 3 times.
        cmd = cast_frames.command("org.example.demo")
        self.assertIn("com[.]android[.]permissioncontroller", cmd)
        self.assertIn("com[.]google[.]android[.]permissioncontroller", cmd)
        self.assertIn("wait_focus", cmd)

        # device_lab/android.py longpress, text, key, relaunch, recent_logs
        run = Mock(return_value=b"")
        dev = DeviceAndroid(run, "emulator-5554", "org.example.demo", "")
        dev.longpress(100, 200)
        self.assertEqual(run.call_args.args[0], ["-s", "emulator-5554", "shell", "input", "swipe", "100", "200", "100", "200", "650"])
        dev.text("hello; rm -rf /")
        sent_text_cmd = run.call_args.args[0]
        self.assertEqual(sent_text_cmd[:5], ["-s", "emulator-5554", "shell", "input", "text"])
        self.assertTrue(sent_text_cmd[5].startswith("'") and sent_text_cmd[5].endswith("'"))
        run.reset_mock()
        run.return_value = b"Broadcast completed: result=-1\n"
        dev.text("你好")
        self.assertEqual(run.call_args.args[0][:6], ["-s", "emulator-5554", "shell", "am", "broadcast", "-a"])
        run.reset_mock()
        run.side_effect = [b"", b"", b"", b"0", b"org.example.demo/.Main", b"Status: ok\n",
                           b"0", b"", b"0", b"org.example.demo/.Main", b"Status: ok\n"]
        dev.key("enter")
        dev.key("backspace")
        dev.key("home")
        dev.key("relaunch")
        cmds = [c.args[0][2:] for c in run.call_args_list]
        self.assertIn(["shell", "input", "keyevent", "KEYCODE_ENTER"], cmds)
        self.assertIn(["shell", "input", "keyevent", "KEYCODE_DEL"], cmds)
        self.assertIn(["shell", "input", "keyevent", "KEYCODE_HOME"], cmds)
        self.assertIn(["shell", "am", "force-stop", "--user", "0", "org.example.demo"], cmds)

        run.reset_mock()
        run.side_effect = [
            b"0",
            b"package:org.example.demo uid:10123\n",
            b"E/AndroidRuntime( 100): FATAL EXCEPTION: main\nI/Info( 100): noise\n",
        ]
        logs = dev.recent_logs(10)
        self.assertEqual(len(logs), 1)
        self.assertIn("FATAL EXCEPTION", logs[0])

        # android_node.Android direct fallback for longpress/text/key and animated 409
        node_dev = android_node.Android.__new__(android_node.Android)
        node_dev.stopped = threading.Event()
        node_dev.adapter = Mock(foreground=Mock(return_value=True))
        node_dev._diag_box = {"lines": ["E/Crash: saved"]}
        node_dev.call = Mock(return_value=(409, 0, b""))
        self.assertTrue(node_dev.act("tap", [10, 20], 1, time.monotonic() + 2))
        node_dev.adapter.tap.assert_called_once_with(10, 20)
        self.assertTrue(node_dev.act("longpress", [30, 40], 1, time.monotonic() + 2))
        node_dev.adapter.longpress.assert_called_once_with(30, 40)
        self.assertTrue(node_dev.act("text", "hi", 1, time.monotonic() + 2))
        node_dev.adapter.text.assert_called_once_with("hi")
        self.assertTrue(node_dev.act("key", "enter", 1, time.monotonic() + 2))
        node_dev.adapter.key.assert_called_once_with("enter")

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

    def test_android_routes_longpress_text_and_key_via_action_and_retries_204(self):
        d = android_node.Android.__new__(android_node.Android)
        d.stopped = threading.Event()
        d.cursor = 10
        result = iter([
            (200, 0, b""), (200, 11, b"img"), (200, 0, b'{"busy":false,"code":"ok"}'),
            (200, 0, b""), (200, 12, b"img"), (200, 0, b'{"busy":false,"code":"ok"}'),
            (200, 0, b""), (204, 0, b""), (200, 13, b"img"), (200, 0, b'{"busy":false,"code":"ok"}'),
        ])
        calls = []
        def call(route, body):
            calls.append((route, body))
            return next(result)
        d.call = call
        self.assertTrue(d.act("longpress", [12, 34], 10, time.monotonic() + 2))
        self.assertTrue(d.act("text", "你好", 11, time.monotonic() + 2))
        self.assertTrue(d.act("key", "relaunch", 12, time.monotonic() + 2))
        action_calls = [body for route, body in calls if route == "/action"]
        self.assertEqual(action_calls, [
            {"op": "longpress", "frame": 10, "x": 12, "y": 34},
            {"op": "text", "frame": 11, "text": "你好"},
            {"op": "key", "frame": 12, "key": "relaunch"},
        ])
        self.assertEqual(d.cursor, 13)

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
