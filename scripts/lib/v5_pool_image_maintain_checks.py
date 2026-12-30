"""Offline fixture: real file locks, image backup, CAS and rollback. No host or SSH calls."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('repair', Path(__file__).resolve().parents[1] / 'v5-pool-image-maintain.py')
repair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(repair)
old, new = [hashlib.sha256(x).hexdigest() for x in (b'old', b'new')]
token = 'a' * 32


class Maintenance(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        disk = Path(temp.name)
        self.disk = disk
        self.jobs = disk / 'jobs'
        self.jobs.mkdir()
        images = disk / 'images'
        images.mkdir()
        self.stage = images / ('.repair.' + token)
        self.stage.write_bytes(b'new')
        self.live = images / 'guest-rootfs.sqfs'
        self.live.write_bytes(b'old')
        self.side = images / 'guest-rootfs.sqfs.sha256'
        self.side.write_text(old + '  guest-rootfs.sqfs\n')
        self.permit = disk / 'permit'
        self.green = dict(sample_ms=time.clock_gettime_ns(time.CLOCK_BOOTTIME)//1000000,
                          boot=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                          job='', deploy_pending=False, healthy=True, isolated=True, enabled=True, latency_ok=True)
        self.permit.write_text(json.dumps(self.green))
        for suffix in ('run', 'deps'):
            (disk / ('ingress-' + suffix + '.lock')).touch()
        import v5_pool_guard as g
        stat = Path.stat
        def test_owner(path, **kw):
            info = stat(path, **kw)
            if path == images:
                return SimpleNamespace(st_uid=0, st_mode=0o755, st_dev=info.st_dev)
            return info
        owner = patch.object(Path, 'stat', test_owner)
        owner.start()
        self.addCleanup(owner.stop)
        for stub in (patch.object(g, 'DISK', disk), patch.object(g, 'PERMIT', self.permit),
                     patch.object(g, 'trusted', side_effect=lambda p: p.lstat()),
                     patch.object(g, 'disk_ok'), patch.object(Path, 'is_mount', return_value=True),
                     patch.object(repair.subprocess, 'check_output', return_value=b'inactive\n')):
            stub.start()
            self.addCleanup(stub.stop)

    def test_dry_run_cas_receipt_and_reverse(self):
        self.assertEqual(repair.remote('inspect', old, new, token, False, False), 'ready')
        self.assertEqual(self.live.read_bytes(), b'old')
        self.assertEqual(repair.remote('apply', old, new, token, False, False), 'installed')
        self.assertEqual(self.live.read_bytes(), b'new')
        self.assertEqual(self.side.read_text(), new + '  guest-rootfs.sqfs\n')
        self.assertEqual(repair.remote('inspect', old, new, token, False, False), 'installed')
        self.assertEqual(repair.remote('apply', new, old, token, False, True), 'installed')
        self.assertEqual(self.live.read_bytes(), b'old')

    def test_busy_denied_and_wrong_digest_never_replace(self):
        def reject(expected=old):
            with self.assertRaises((RuntimeError, BlockingIOError)):
                repair.remote('apply', expected, new, token, False, False)
            self.assertEqual(self.live.read_bytes(), b'old')
        reject('0' * 64)
        with repair.seed._try_lock(self.disk / 'ingress-run.lock'):
            reject()
        (self.jobs / 'busy').touch()
        reject()
        (self.jobs / 'busy').unlink()
        for changes in (dict(sample_ms=0), dict(job='in-flight'), dict(latency_ok=False), dict(deploy_pending=True)):
            self.permit.write_text(json.dumps(dict(self.green, **changes)))
            reject()
        self.permit.write_text(json.dumps(self.green))
        self.stage.write_bytes(b'corrupt')
        reject()

    def test_at_most_one_peer_and_default_no_apply(self):
        argv = ['maintain', '--node', '1', '--old', old, '--new', new, '--image', '/example']
        with patch.object(repair.sys, 'argv', argv), patch.object(os, 'geteuid', return_value=0), \
                patch.dict(os.environ, {}, clear=True), patch.object(repair, 'trusted'), \
                patch.object(repair.seed, 'load_broker_config_and_env', return_value=(None, {})), \
                patch.object(repair.seed, '_load_env_file', return_value={}), \
                patch.object(repair.seed, 'discover_pool_nodes', return_value=[]), \
                patch.object(repair, 'maintain', return_value='dry-run') as run:
            self.assertEqual(repair.main(), 0)
            self.assertFalse(run.call_args.args[0].apply)
        with self.assertRaisesRegex(RuntimeError, 'invalid node'):
            repair.maintain(SimpleNamespace(node=-1), None, [])


if __name__ == '__main__':
    unittest.main()
