"""Offline contract: only the exact artifact can travel before the control stream."""
import hashlib
import os
from pathlib import Path
import sys
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import project_input as device
import project_relay as host
import build_host as broker


class Project(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.apk = b'PK\x03\x04test\n{"op":"stop"}\n\x00'
        self.app = b'org.example.project'
        self.packet = len(self.apk).to_bytes(4,'big') + bytes([len(self.app)]) + self.app + self.apk
        self.digest = hashlib.sha256(self.apk).hexdigest()
        self.target = self.root/'test.apk'
        self.cache = self.root/'artifacts'
        p = patch.object(host, 'CACHE', self.cache)
        p.start()
        self.addCleanup(p.stop)

    def test_binary_input_does_not_swallow_commands(self):
        r, w = os.pipe()
        with os.fdopen(r, 'rb', buffering=0) as data:
            os.write(w, self.packet+b'{"op":"stop"}\n')
            os.close(w)
            self.assertEqual(device.receive(r, self.target, self.digest), self.app.decode())
            self.assertEqual(data.read(), b'{"op":"stop"}\n')
        self.assertEqual(self.target.read_bytes(), self.apk)
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o400)

    def test_corrupt_truncated_or_oversized_input_aborts_before_install(self):
        for raw in [b'', self.packet[:-1], self.packet[:-1]+b'Q', b'\xff'*5,
                    self.packet.replace(b'org.',b'bad;'), self.packet.replace(b'example.',b'android;')]:
            r, w = os.pipe()
            with os.fdopen(r, 'rb'):
                os.write(w, raw)
                os.close(w)
                with self.assertRaises(ValueError):
                    device.receive(r, self.target, self.digest)
                self.assertFalse(self.target.exists())

    def publish(self):
        old = os.umask(0o077)
        try:
            broker.publish(self.cache, 'test', self.app+b'\n'+self.apk)
        finally:
            os.umask(old)

    def test_cache_fences(self):
        self.publish()
        self.assertEqual(host.artifact(self.digest), (self.app,self.apk))
        folder = self.cache/self.digest
        os.utime(folder,(time.time()-22000,)*2)
        with self.assertRaises(ValueError):
            host.artifact(self.digest)
        os.utime(folder,None)
        (folder/'apk').write_bytes(b'different')
        with self.assertRaises(ValueError):
            host.artifact(self.digest)
        (folder/'apk').unlink()
        (folder/'apk').symlink_to(folder/'app')
        with self.assertRaises(ValueError):
            host.artifact(self.digest)

    def test_probe_never_installs_anything_or_selects_a_fallback(self):
        self.publish()
        with patch.object(host.os, 'geteuid',return_value=0), patch.object(host,'trusted') as trust, \
                patch.object(host.os,'execv') as launch, patch.object(host.subprocess,'check_output') as probe:
            trust.return_value.st_mode = 0o700
            trust.return_value.st_size = 10
            trust.return_value.st_mtime = time.time()-1
            probe.return_value = b'{"protocol":1,"platform":"android","video":true}'
            with patch('builtins.print') as show:
                host.main('probe',self.digest)
                self.assertIn(self.digest,show.call_args.args[0])
                self.assertIn(self.app.decode(),show.call_args.args[0])
            for mode, key in [('probe','../'),('project-video','0'*64),('unknown',self.digest)]:
                with self.assertRaises((ValueError, FileNotFoundError)):
                    host.main(mode,key)
            probe.assert_called_once()
            probe.side_effect = subprocess.CalledProcessError(75, [host.NODE, 'probe'])
            with self.assertRaises(SystemExit) as pressure:
                host.main('probe', self.digest)
            self.assertEqual(pressure.exception.code, 75)
            probe.side_effect = subprocess.CalledProcessError(1, [host.NODE, 'probe'])
            with self.assertRaises(subprocess.CalledProcessError):
                host.main('probe', self.digest)
            launch.assert_not_called()


if __name__ == '__main__':
    unittest.main()
