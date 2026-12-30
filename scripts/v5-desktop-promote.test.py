"""Offline only: python3 -I -B scripts/v5-desktop-promote.test.py"""
import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('promotion', Path(__file__).with_name('v5-desktop-promote.py'))
app = importlib.util.module_from_spec(spec)
spec.loader.exec_module(app)


def fixture(v, old='0.7.0', signed=False):
    raw = [f'OC_DESKTOP_RELEASE_VERSION={v}', 'OC_DESKTOP_RELEASE_PUBLISHED_AT=2026-12-29T08:58:00Z',
           f'OC_DESKTOP_WIN_SIGNED={int(signed)}', f'OC_DESKTOP_MAC_SIGNED={int(signed)}']
    data = {}
    for key, name in [('WIN', f'Clarvy-Setup-{v}-x64.exe'), ('MAC_ARM64', f'Clarvy-{v}-arm64.dmg'),
                      ('MAC_X64', f'Clarvy-{v}-x64.dmg')]:
        blob = data[name] = name.encode()
        prefix = 'OC_DESKTOP_' + key
        raw += [prefix + ('_DOWNLOAD_URL=' if key == 'WIN' else '_URL=') + f'{app.ORIGIN}/desktop-downloads/{v}/{name}',
                prefix + '_SHA256=' + app.sha(blob), prefix + '_SIZE=' + str(len(blob))]
        if key == 'WIN':
            raw += [prefix + '_SHA512=' + base64.b64encode(hashlib.sha512(blob).digest()).decode()]
    html = data['index.html'] = b'<p>ok</p>'
    return (dict(action='publish', phase='stage', version=v, expect=old, old_signed=False,
                 env='\n'.join(raw) + '\n', index=[len(html), app.sha(html)]), data)


class PromotionTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.pointer = self.root / 'current.env'

    def receive(self, req, stream=b'', guard=lambda: None):
        return app.receive(self.root, req, io.BytesIO(stream), guard)

    def staged(self, req, files):
        response = self.receive(req, b''.join(files.values()))
        return dict(req, phase='activate', **response)

    def test_immutable_upload_verify_activate_roundtrip_rollback(self):
        first, files = fixture('0.7.0')
        ready = self.staged(first, files)
        self.assertFalse(self.pointer.exists())
        self.assertEqual(ready, self.staged(first, files))
        self.assertEqual(self.receive(ready)['active'], app.sha(first['env'].encode()))
        self.assertEqual(self.pointer.stat().st_mode & 0o777, 0o600)
        second, files = fixture('0.7.1')
        prepared = self.staged(second, files)
        self.assertEqual(self.pointer.read_text(), first['env'])
        self.receive(prepared)
        self.assertEqual(self.pointer.read_text(), second['env'])
        with self.assertRaises(ValueError):
            self.receive(ready)  # stale replay
        back = dict(first, action='rollback', expect='0.7.1')
        self.receive(self.staged(back, {}))
        self.assertEqual(self.pointer.read_text(), first['env'])
        self.assertEqual(set(p.name for p in (self.root / 'desktop-downloads').iterdir()), {'0.7.0', '0.7.1'})

    def test_broken_upload_or_fence_does_not_activate(self):
        req, data = fixture('0.7.1')
        valid = b''.join(data.values())
        for blob in [valid[:-1], b'X' + valid[1:]]:
            with self.assertRaises(ValueError):
                self.receive(req, blob)
            self.assertFalse((self.root / 'desktop-downloads' / req['version']).exists())
        ready = self.staged(req, data)
        checks = iter([True, False])
        with self.assertRaisesRegex(ValueError, 'lease lost'):
            self.receive(ready, guard=lambda: app.require(next(checks), 'lease lost'))
        self.assertFalse(self.pointer.exists())
        index = self.root / 'desktop-downloads' / '0.7.1' / 'index.html'
        index.write_text('existing different bytes')
        with self.assertRaises(ValueError):
            self.staged(req, data)
        self.assertEqual(index.read_text(), 'existing different bytes')

    def test_no_unsigned_rollback_or_forward_and_no_unrecorded_rollback(self):
        self.receive(self.staged(*fixture('0.7.0')))
        self.receive(self.staged(*fixture('0.7.1', signed=True)))
        with self.assertRaisesRegex(ValueError, 'signing downgrade'):
            self.staged(*fixture('0.7.2', '0.7.1'))
        back = dict(action='rollback', phase='stage', expect='0.7.1', version='0.7.0', old_signed=True)
        with self.assertRaisesRegex(ValueError, 'signing downgrade'):
            self.receive(back)
        with self.assertRaises(FileNotFoundError):
            self.receive(dict(back, version='0.6.0'))

    def test_reject_mixed_and_extra_fields(self):
        req, data = fixture('0.7.1')
        env = req['env']
        for bad in [env + 'OTHER=$(true)\n', env + 'OC_DESKTOP_WIN_SIGNED=1\n', env.replace('0.7.1-arm64', '0.7.0-arm64'),
                    env.replace('MAC_SIGNED=0', 'MAC_SIGNED=1'), env.replace('claudeai.chat', 'wrong.example'),
                    env.replace('WIN_SHA512=', 'WIN_SHA512=A'), env.replace('WIN_SIZE=', 'WIN_SIZE=0')]:
            with self.assertRaises(ValueError):
                self.staged(dict(req, env=bad), data)
        self.assertFalse(self.pointer.exists())

    def test_must_match_live_assets_in_same_version_migration(self):
        req, data = fixture('0.7.0')
        live = dict(version='0.7.0', edition='commercial', installOrigin=app.ORIGIN,
                    platforms={p: dict(fileName=n, size=len(data[n]), signed=False, sha256=app.sha(data[n]))
                               for p, n in zip(app.PLATFORMS, data)})
        self.assertFalse(app.live_check(live, '0.7.0', '0.7.0', req['env']))
        live['platforms']['darwin-x64']['sha256'] = 'b' * 64
        with self.assertRaisesRegex(ValueError, 'same version'):
            app.live_check(live, '0.7.0', '0.7.0', req['env'])

    def test_ci_tag_and_promotion_digests_are_mandatory(self):
        v = '0.7.1'
        req, data = fixture(v)
        public = self.root / 'desktop-downloads' / v
        public.mkdir(parents=True)
        for name, blob in data.items():
            (public / name).write_bytes(blob)
        raw = ''.join(line for line in req['env'].splitlines(True) if '_PUBLISHED_AT=' not in line)
        (self.root / 'desktop-release.env').write_text(raw)
        order = ['index.html', *list(data)[:3]]
        sums = f'{app.sha(raw.encode())}  desktop-release.env\n' + ''.join(
            f'{app.sha(data[name])}  desktop-downloads/{v}/{name}\n' for name in order)
        tag = 'desktop-v' + v
        run = dict(path='.github/workflows/v5-desktop.yml', id=42, event='push', head_branch=tag,
                   head_sha='f' * 40, conclusion='success')
        release = dict(tag_name=tag, draft=False, prerelease=False, published_at='2026-12-29T08:58:00Z', assets=[
            dict(name=name, state='uploaded', size=len(blob), digest='sha256:' + app.sha(blob))
            for name, blob in {**data, 'desktop-promotion-sha256.txt': sums.encode()}.items()])
        with patch.object(app, 'github', side_effect=lambda path: run if path.startswith('actions/') else release), \
                patch.object(app, 'capture', return_value=run['head_sha']), patch.object(subprocess, 'run'):
            env, files = app.candidate(self.root, v, 42)
            self.assertEqual(len(files), 4)
            self.assertIn('PUBLISHED_AT', env)
            run['head_branch'] += '-personal-abc'
            with self.assertRaisesRegex(ValueError, 'tag run'):
                app.candidate(self.root, v, 42)
            run['head_branch'] = tag
            (self.root / 'desktop-release.env').write_text(raw.replace('SIGNED=0', 'SIGNED=1'))
            with self.assertRaisesRegex(ValueError, 'commercial CI'):
                app.candidate(self.root, v, 42)

    def test_verify_failure_never_sends_activate(self):
        req, data = fixture('0.7.1')
        files = {name: [len(blob), app.sha(blob)] for name, blob in data.items()}
        args = ['script', 'publish', '0.7.1', '--expect', '0.7.0', '--dir', 'unused', '--run-id', '42']
        with patch.object(sys, 'argv', args), patch.dict(os.environ, {
            'OC_V5_MANUAL_LEASE_NONCE': 'a' * 32, 'OC_V5_MUTATION_ADMISSION_NONCE': 'a' * 32,
            'OC_V5_MANUAL_LEASE_PROOF': app.LOCK + '.manual-holder'}, clear=True), \
                patch.object(app, 'candidate', return_value=(req['env'], files)), \
                patch.object(app, 'capture', side_effect=['{}', '1']), patch.object(app, 'live_check', return_value=False), \
                patch.object(app, 'remote', side_effect=lambda call, paths: self.receive(call, b''.join(data.values()))) as rpc, \
                patch.object(subprocess, 'check_output', return_value=data['index.html']), \
                patch.object(subprocess, 'run', side_effect=subprocess.CalledProcessError(1, 'verify')):
            with self.assertRaises(subprocess.CalledProcessError):
                app.main()
            self.assertEqual(rpc.call_count, 1)
            self.assertFalse(self.pointer.exists())

    def test_published_surface_requires_official_urls_and_aligned_windows_feed(self):
        req, data = fixture('0.7.1')
        base = app.ORIGIN + '/desktop-downloads/0.7.1/'
        live = dict(version='0.7.1', edition='commercial', installOrigin=app.ORIGIN,
                    configured=True, releasePageUrl=base,
                    platforms={p: dict(url=base+n, fileName=n, size=len(data[n]), signed=False, sha256=app.sha(data[n]))
                               for p, n in zip(app.PLATFORMS, data)})
        win = live['platforms']['win32-x64']
        win_hash = app.metadata(req['env'], '0.7.1')[2]
        yml = "version: '0.7.1'\\nfiles:\\n  - url: '{}'\\nsha256: '{}'\\nsha512: '{}'".format(
            win['url'], win['sha256'], win_hash)
        with patch.object(app, 'capture', side_effect=[json.dumps(live), yml]):
            app.confirm_live('0.7.1', req['env'])
        with patch.object(app, 'capture', side_effect=[json.dumps(live), 'wrong']):
            with self.assertRaisesRegex(ValueError, 'Windows feed'):
                app.confirm_live('0.7.1', req['env'])
        live['platforms']['darwin-arm64']['url'] = 'https://example.org/file.dmg'
        with patch.object(app, 'capture', return_value=json.dumps(live)):
            with self.assertRaisesRegex(ValueError, 'off-site'):
                app.confirm_live('0.7.1', req['env'])

    def test_fence_needs_real_flock_and_matching_proofs(self):
        lock = self.root / 'test.lock'
        nonce = 'a' * 32
        Path(str(lock) + '.manual-holder').write_text(nonce)
        proof = Path(str(lock) + '.admission-nonce')
        proof.write_text(nonce)
        with patch.object(app, 'LOCK', str(lock)), patch.object(app, 'RELEASES', self.root), lock.open('wb') as fd:
            with self.assertRaisesRegex(ValueError, 'no exclusive'):
                app.fence(nonce)
            app.fcntl.flock(fd, app.fcntl.LOCK_EX)
            app.fence(nonce)
            proof.write_text('b' * 32)
            with self.assertRaisesRegex(ValueError, 'lease proof'):
                app.fence(nonce)

    def test_no_production_action_without_wrapper(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(sys, 'argv', [
                'script', 'rollback', '0.7.0', '--expect', '0.7.1']):
            with self.assertRaisesRegex(ValueError, 'lease wrapper'):
                app.main()


if __name__ == '__main__':
    unittest.main()
