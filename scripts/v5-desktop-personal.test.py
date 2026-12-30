"""Offline fixtures: no GitHub access and no writes outside a private temp dir."""
import hashlib
from pathlib import Path
import runpy
import tempfile
import unittest

pc = runpy.run_path(str(Path(__file__).with_name('v5-desktop-personal.py')))
v = '0.7.1'
site = 'https://personal.example.org'
tag = pc['binding'](site, v)


class PersonalTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.dir = Path(work.name)
        self.root = self.dir / 'feed'
        self.release = dict(tag_name=tag, draft=False, prerelease=True, published_at='2026-12-30T00:00:00Z', assets=[])
        for name in ['Clarvy-Setup-0.7.1-x64.exe', 'Clarvy-0.7.1-arm64.dmg', 'Clarvy-0.7.1-x64.dmg']:
            data = name.encode()
            (self.dir / name).write_bytes(data)
            self.release['assets'].append(dict(
                name=name, size=len(data), state='uploaded', digest='sha256:' + hashlib.sha256(data).hexdigest(),
                browser_download_url=f'https://github.com/{pc["REPO"]}/releases/download/{tag}/{name}'))

    def build(self):
        return pc['descriptor'](v, tag, self.release, self.dir)

    def test_identity(self):
        self.assertEqual(tag, 'desktop-v0.7.1-personal-3b4c25c3b559a494')
        for bad in ['https://claudeai.chat', 'http://personal.example.org', site + '/unexpected']:
            self.assertRaises(ValueError, pc['binding'], bad, v)
        raw = self.build()
        self.assertEqual(len(raw.splitlines()), 14)
        self.assertEqual(raw.count(tag.encode()), 3)
        self.assertIn(b'OC_DESKTOP_WIN_SHA512=', raw)
        self.assertNotIn(b'SIGNED=1', raw)
        self.assertNotIn(site.encode(), raw)
        self.release['prerelease'] = False
        self.assertRaises(ValueError, self.build)

    def test_reject_wrong_url_size_digest_and_file(self):
        item = self.release['assets'][1]
        for key, bad in [('browser_download_url', 'https://example.org/untrusted'), ('size', 7), ('digest', 'bad')]:
            old, item[key] = item[key], bad
            self.assertRaises(ValueError, self.build)
            item[key] = old
        (self.dir / item['name']).write_bytes(b'X' * item['size'])
        self.assertRaises(ValueError, self.build)

    def test_atomic_compare_and_set_and_rollback_record(self):
        commit = pc['commit']
        raw = self.build()
        commit(self.root, '0.7.0', raw)
        current = self.root / 'current.env'
        self.assertEqual(current.stat().st_mode & 0o777, 0o600)
        self.assertRaises(ValueError, commit, self.root, '0.7.0', b'wrong')
        self.assertEqual(current.read_bytes(), raw)
        updated = raw.replace(b'0.7.1', b'0.7.2')
        commit(self.root, v, updated)
        self.assertEqual(current.read_bytes(), updated)
        self.assertEqual((self.root / '0.7.1.env').read_bytes(), raw)

    def test_unsafe_storage(self):
        self.root.mkdir(mode=0o700)
        (self.root / 'current.env').symlink_to(self.dir / 'another')
        self.assertRaises(ValueError, pc['commit'], self.root, '0.7.0', self.build())
        self.assertFalse((self.dir / 'another').exists())


if __name__ == '__main__':
    unittest.main()
