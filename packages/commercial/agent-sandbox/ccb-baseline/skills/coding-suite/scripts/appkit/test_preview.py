"""Offline CLI transport tests. Fake executable only; never connect to a real device."""
from contextlib import redirect_stdout
import io
import os
from pathlib import Path
import signal
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zlib

import preview
from routing import Blocked


def pixel():
    def chunk(tag, payload):
        return struct.pack('>I', len(payload)) + tag + payload + struct.pack('>I', zlib.crc32(tag+payload))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0)) +
            chunk(b'IDAT', zlib.compress(bytes(4))) + chunk(b'IEND', b''))


@unittest.skipUnless(os.name == 'posix', 'Local preview requires POSIX')
class PreviewCase(unittest.TestCase):
    def setUp(self):
        box = tempfile.TemporaryDirectory()
        self.addCleanup(box.cleanup)
        self.home = Path(box.name).resolve()
        self.dest = self.home/'preview'
        self.dest.mkdir(mode=0o700)
        self.opts = SimpleNamespace(target=['android'], device='emulator-5554', isolated=True,
                                    duration=1, root=self.home/'project')
        self.opts.root.mkdir()
        env = patch.dict(os.environ, PATH=str(self.home), PREVIEW_SENTINEL='must_not_pass')
        env.start()
        self.addCleanup(env.stop)

    def tool(self, script, name='adb'):
        path = self.home/name
        path.write_text(f'#!{sys.executable}\nimport sys, os\n' + script)
        path.chmod(0o700)

    def execute(self):
        with redirect_stdout(io.StringIO()) as out:
            code = preview.run_preview(self.opts, self.dest)
        self.assertNotIn(self.opts.device, out.getvalue())
        self.assertFalse(list(self.dest.iterdir()))
        return code

    def test_invalid_requests_never_capture(self):
        self.tool('raise SystemExit(99)')
        for bad in [dict(device=''), dict(device='-all'), dict(isolated=False), dict(duration=0),
                    dict(duration=901), dict(target=['ios']), dict(target=['android','harmony'])]:
            with self.subTest(bad=bad), patch.object(preview, '_capture') as start:
                opts = SimpleNamespace(**(vars(self.opts) | bad))
                with self.assertRaises(Blocked):
                    preview.run_preview(opts, self.dest)
                start.assert_not_called()

    def test_dirty_directory_untouched(self):
        self.tool('raise SystemExit(99)')
        old = self.dest/'latest.png'
        old.write_text('keep')
        with self.assertRaises(Blocked):
            self.execute()
        self.assertEqual(old.read_text(), 'keep')

    def test_android_and_harmony(self):
        for target in ('android', 'harmony'):
            self.opts.target = [target]
            if target == 'android':
                self.tool("assert sys.argv[1:] == ['-s','emulator-5554','exec-out','screencap','-p']\n"
                          "assert 'PREVIEW_SENTINEL' not in os.environ\n"
                          f'sys.stdout.buffer.write({pixel()!r})')
            else:
                self.tool("assert sys.argv[1:-1] == ['ui','screenshot','--device','emulator-5554','--path']\n"
                          "assert os.environ['DEVECO_CLI_DISABLE_TELEMETRY'] == '1'\n"
                          f"open(sys.argv[-1],'xb').write({pixel()!r})", 'devecocli')
            frames = []

            def observe(delay):
                path = self.dest/'latest.png'
                self.assertEqual(path.read_bytes(), pixel())
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                self.assertEqual(list(self.dest.iterdir()), [path])
                frames.append(delay)
                if len(frames) == 2:
                    os.kill(os.getpid(), signal.SIGTERM)

            saved = signal.getsignal(signal.SIGTERM)
            self.opts.duration = 5
            with patch.object(preview, 'sleep', observe):
                self.assertEqual(self.execute(), 130)
            self.assertEqual(frames, [0.5, 0.5])
            self.assertEqual(signal.getsignal(signal.SIGTERM), saved)

    def test_invalid_image_and_timeout(self):
        path = self.home/'frame'
        for frame in (pixel()[:-1], pixel()+b'extra', pixel()[:30]+b'corrupt'+pixel()[37:]):
            path.write_bytes(frame)
            with self.assertRaises(ValueError):
                preview._check_png(path)
        self.tool('import time; time.sleep(30)')
        with self.assertRaises(RuntimeError):
            self.execute()
        self.assertFalse(list(self.dest.iterdir()))

    def test_stale_removed_before_retry(self):
        self.opts.duration = 20
        self.tool(f'sys.stdout.buffer.write({pixel()!r})')
        seen = []

        def observe(_):
            seen.append((self.dest/'latest.png').exists())
            self.tool('sys.stdout.buffer.write(b"not png")')

        with patch.object(preview, 'sleep', observe), self.assertRaises(RuntimeError):
            self.execute()
        self.assertEqual(seen, [True, False, False])
        self.assertFalse(list(self.dest.iterdir()))

    def test_normal_expiry(self):
        self.tool(f'sys.stdout.buffer.write({pixel()!r})')
        self.assertEqual(self.execute(), 0)

    def test_oversized_output_not_published(self):
        self.tool("sys.stdout.buffer.write(b'x' * 1024)")
        with patch.object(preview, 'MAX_BYTES', 256), patch.object(preview, 'sleep'), self.assertRaises(RuntimeError):
            self.execute()
        self.assertFalse(list(self.dest.iterdir()))

    def test_ios_explicit_simulator(self):
        self.tool('', 'xcrun')
        self.opts.target = ['ios']
        self.opts.device = '01234567-89AB-CDEF-0123-456789ABCDEF'
        with patch.object(preview.sys, 'platform', 'darwin'):
            self.assertEqual(preview._command(self.opts)[1:], ['simctl', 'io', self.opts.device, 'screenshot'])
