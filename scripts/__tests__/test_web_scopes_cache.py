"""Isolated real-path and tamper checks. No live release and no package installation."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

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



class LocalIsland(unittest.TestCase):
    def setUp(self):
        script = Path(__file__).resolve().parents[1]/'lib/v5-worktree-web-scopes.py'
        spec = runpy.run_path(str(script))
        self.restore = spec['supplement']
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.release = self.base/'rel-abcdef123-test'
        self.tree = self.base/'tree'
        self.web = self.tree/'packages/web-react/node_modules'
        self.web.mkdir(parents=True)
        (self.tree/'.git').touch()
        (self.tree/'node_modules').mkdir()
        self.types = self.base/'donor/node_modules/@types'
        self.types.mkdir(parents=True)
        (self.types/'react').mkdir()
        (self.tree/'node_modules/@types').symlink_to(self.types)
        self.release.mkdir()
        (self.release/'.complete').write_text(json.dumps({
            'schemaVersion': 2, 'sourceCommit': 'abcdef123'+'0'*31, 'artifactSha256': 'a'*64}))
        quick = '@jitl/quickjs-singlefile-browser-release-sync'
        api = 'quickjs-emscripten-core'
        ffi = '@jitl/quickjs-ffi-types'
        types = ['@dimforge/rapier3d-compat', '@tweenjs/tween.js', '@types/stats.js',
                 '@types/webxr', 'fflate', 'meshoptimizer']
        self.pkgs = {'packages/web-react': {
            'dependencies': {n: '1' for n in [quick, api, 'three', '@openuidev/lang-core',
                                                '@openuidev/react-lang']},
            'devDependencies': {'@types/three': '1'}}}
        for name in [quick, api, ffi, 'three', '@types/three', *types,
                     '@openuidev/lang-core', '@openuidev/react-lang']:
            key = ('packages/web-react/' if name == '@openuidev/react-lang' else '')+'node_modules/'+name
            deps = [ffi] if name in (quick, api) else types if name == '@types/three' else []
            self.pkgs[key] = {'version': '1.0.0', 'dependencies': {n: '1' for n in deps}}
            p = self.release/key
            p.mkdir(parents=True)
            (p/'package.json').write_text(json.dumps(dict(self.pkgs[key], name=name)))
            (p/'index.js').write_text('module.exports = ['+','.join(f'require("{n}")' for n in deps)+']')
        self.write_lock()

    def write_lock(self):
        for root in (self.tree, self.release):
            (root/'package-lock.json').write_text(json.dumps({'packages': self.pkgs}))

    def check_untouched(self):
        self.assertEqual([f.name for f in self.types.iterdir()], ['react'])
        self.assertEqual([f.name for f in (self.tree/'node_modules').iterdir()], ['@types'])
        self.assertEqual(list(self.web.iterdir()), [])

    def test_local_island_and_original_cache_groups(self):
        observed = []
        self.restore(self.tree, self.release, self.base, lambda _t, _r, groups, _s: observed.append(groups))
        self.assertEqual(observed, [cache.GROUPS])
        self.assertFalse((self.types/'three').exists())
        self.assertFalse((self.web/'three/index.js').samefile(self.release/'node_modules/three/index.js'))
        self.release.rename(self.base/'retired')
        self.restore(self.tree, self.release, self.base)
        subprocess.run(['node', '-e', """
            const assert = require('node:assert/strict')
            assert.equal(require('quickjs-emscripten-core')[0],
                         require('@jitl/quickjs-singlefile-browser-release-sync')[0])
            assert.equal(require('@types/three').length, 6)
            assert.deepEqual(require('three'), [])
            assert.deepEqual(require('@openuidev/react-lang'), [])
        """], cwd=self.web.parent, check=True)

    def test_sealed_web_island_is_shared_and_tampering_never_propagates(self):
        def sibling(name):
            tree = self.base/name
            (tree/'node_modules').mkdir(parents=True)
            (tree/'packages/web-react').mkdir(parents=True)
            (tree/'.git').touch()
            (tree/'package-lock.json').write_bytes((self.tree/'package-lock.json').read_bytes())
            self.restore(tree, self.release, self.base, store=cache)
            return tree/'packages/web-react/node_modules'
        with patch.object(cache, 'ISLAND', self.base/'sealed'):
            self.restore(self.tree, self.release, self.base, store=cache)
            other = sibling('second')
            file = self.web/'three/index.js'
            self.assertTrue((self.web/'three').is_symlink())
            self.assertTrue(file.samefile(other/'three/index.js'))
            self.assertFalse(file.stat().st_mode & 0o222)
            self.restore(self.tree, self.release, self.base, store=cache)
            subprocess.run(['node', '-e', """
                const assert = require('node:assert/strict')
                assert.equal(require('quickjs-emscripten-core')[0],
                             require('@jitl/quickjs-singlefile-browser-release-sync')[0])
                assert.equal(require('@types/three').length, 6)
            """], cwd=other.parent, check=True)
            file.chmod(0o644)
            file.write_text('tampered')
            file.chmod(0o444)
            with self.assertRaises(ValueError):
                self.restore(self.tree, self.release, self.base, store=cache)
            private = sibling('third')
            self.assertFalse((private/'three').is_symlink())
            self.assertNotEqual((private/'three/index.js').read_text(), 'tampered')

    def test_lock_manifest_and_closure_fail_before_publish(self):
        (self.release/'package-lock.json').write_text('{}')
        with self.assertRaises(ValueError):
            self.restore(self.tree, self.release, self.base)
        self.check_untouched()
        self.pkgs['node_modules/three']['dependencies']['foreign'] = '1'
        self.write_lock()
        with self.assertRaises(ValueError):
            self.restore(self.tree, self.release, self.base)
        self.check_untouched()
        self.pkgs['node_modules/three']['dependencies'].clear()
        self.write_lock()
        (self.release/'node_modules/meshoptimizer/package.json').write_text('{}')
        with self.assertRaises(ValueError):
            self.restore(self.tree, self.release, self.base)
        self.check_untouched()

    def test_linked_source_and_preexisting_destination_are_never_modified(self):
        link = self.release/'node_modules/three/foreign'
        link.symlink_to(self.types)
        with self.assertRaises(ValueError):
            self.restore(self.tree, self.release, self.base)
        self.check_untouched()
        link.unlink()
        (self.web/'@types').symlink_to(self.types)
        with self.assertRaises(ValueError):
            self.restore(self.tree, self.release, self.base)
        self.assertTrue((self.web/'@types').is_symlink())
        (self.web/'@types').unlink()
        self.check_untouched()
        (self.web/'three').mkdir()
        with self.assertRaises(ValueError):
            self.restore(self.tree, self.release, self.base)
        self.assertEqual(list(self.web.iterdir()), [self.web/'three'])

    def test_install_failure_rolls_back_only_our_moves(self):
        rename = os.rename
        def fail(source, dest, **kwargs):
            if dest == '@openuidev' and Path(source).name == '1':
                raise OSError('simulated failure')
            rename(source, dest, **kwargs)
        with patch.object(os, 'rename', side_effect=fail), self.assertRaises(OSError):
            self.restore(self.tree, self.release, self.base)
        self.check_untouched()


if __name__ == '__main__':
    unittest.main()
