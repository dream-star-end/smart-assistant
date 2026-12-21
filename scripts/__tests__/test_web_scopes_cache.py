"""Isolated real-path and tamper checks. No live release and no package installation."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'lib'))
import v5_web_scopes_cache as cache


class WebScopes(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.repo = self.base/'donor'
        self.store = self.base/'cache'
        packages = {}
        for name in cache.PEERS:
            key = 'node_modules/' + name
            p = self.repo/key
            p.mkdir(parents=True)
            packages[key] = {'version':'1.0.0'}
            (p/'package.json').write_text(json.dumps(packages[key]))
            (p/'index.js').write_text('module.exports = {}')
        nested = 'packages/web-react/node_modules/@openuidev/react-lang/node_modules/'
        packages[nested+'@openuidev/devtools'] = {'dependencies': {'lucide-react': '1'}}
        packages[nested+'lucide-react'] = {'version': '1'}
        self.raw = json.dumps({'packages':packages}).encode()
        (self.repo/'package-lock.json').write_bytes(self.raw)
        self.staged = [self.base/'stage-root', self.base/'stage-web']
        for path, name in zip(self.staged, ['lang-core', 'react-lang']):
            (path/name).mkdir(parents=True)
            (path/name/'index.js').write_text("module.exports=require('react')")

    def tree(self, name):
        tree = self.base/name
        (tree/'packages/web-react').mkdir(parents=True)
        (tree/'node_modules').mkdir()
        for dep in (self.repo/'node_modules').iterdir():
            (tree/'node_modules'/dep.name).symlink_to(dep)
        return tree

    def attach(self, tree):
        return cache.share(tree,self.raw,cache.GROUPS,self.staged,self.repo,self.store)

    def test_identical_scopes_reuse_sealed_copy_and_resolve_same_react(self):
        first, second = self.tree('one'), self.tree('two')
        self.assertEqual(self.attach(first), self.attach(second))
        for group in cache.GROUPS:
            self.assertTrue((first/group).samefile(second/group))
            self.assertEqual((first/group).stat().st_mode & 0o222, 0)
        entry = first/cache.GROUPS[1]/'react-lang/index.js'
        self.assertFalse(entry.samefile(self.staged[1]/'react-lang/index.js'))
        subprocess.run(['node','-e',"""
            const assert = require('node:assert/strict')
            assert.equal(require('react'),require('./packages/web-react/node_modules/@openuidev/react-lang'))
            assert.equal(require('react'),require('@openuidev/lang-core'))
        """], cwd=second, check=True)

    def test_bytes_and_layout_cannot_drift(self):
        first = self.tree('one')
        self.attach(first)
        payload = first/cache.GROUPS[1]/'react-lang/index.js'
        payload.chmod(0o644)
        payload.write_text('tampered')
        payload.chmod(0o444)
        second = self.tree('two')
        with self.assertRaises(ValueError):
            self.attach(second)
        self.assertFalse(os.path.lexists(second/cache.GROUPS[0]))

    def test_peer_shadow_and_lock_mismatch(self):
        tree = self.tree('one')
        (tree/'packages/web-react/node_modules/react').mkdir(parents=True)
        with self.assertRaises(ValueError):
            self.attach(tree)
        (self.repo/'package-lock.json').write_text('{}')
        with self.assertRaises(ValueError):
            self.attach(self.tree('two'))

    def test_unexpected_cache_entry_is_never_repaired_in_place(self):
        name = self.attach(self.tree('one'))
        parent = self.store/name
        parent.chmod(0o755)
        other = parent/'node_modules-foreign'
        other.touch()
        parent.chmod(0o555)
        with self.assertRaises(ValueError):
            self.attach(self.tree('two'))
        self.assertTrue(other.is_file())


if __name__ == '__main__':
    unittest.main()
