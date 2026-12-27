"""OCV5-1657. Two real composite TS projects, offline; no broker, VM or network."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile
import unittest

LIB = Path(__file__).resolve().parent
CLI = LIB / 'build-v5-worktree-tsc-seed.mjs'
TSC = Path(os.environ.get('OC_POOL_FIXTURE_TYPESCRIPT', LIB.parents[1] / 'node_modules/typescript'))


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data if isinstance(data, str) else json.dumps(data))


class Seed(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.base = Path(tmp.name)
        cls.template = cls.base / 'personal' / 'clean' / 'source'
        cls.seed = cls.base / 'seed.gz'
        for name in ['package.json', 'package-lock.json', 'node_modules/.package-lock.json']:
            write(cls.template / name, {})
        shutil.copytree(TSC.resolve(strict=True), cls.template / 'node_modules/typescript')
        write(cls.template / 'tsconfig.json', {
            'files': [], 'references': [{'path': 'packages/a'}, {'path': 'packages/b'}],
        })
        for name in ['a', 'b']:
            d = cls.template / 'packages' / name
            write(d / 'tsconfig.json', {
                'compilerOptions': {
                    'outDir': 'dist-types', 'rootDir': 'src', 'composite': True,
                    'strict': True, 'declaration': True, 'emitDeclarationOnly': True,
                    'skipLibCheck': True, 'tsBuildInfoFile': 'dist-types/.tsbuildinfo',
                },
                'include': ['src'],
                'references': [{'path': '../a'}] if name == 'b' else [],
            })
        write(cls.template / 'packages/a/src/x.ts', 'export const x = 1')
        write(cls.template / 'packages/b/src/y.ts',
              'import { x } from "../../a/src/x"; export const y: number = x')
        subprocess.run(['node', str(CLI), 'pool-publish', str(cls.seed)], cwd=cls.template, check=True)
        assert not list(cls.template.glob('packages/*/dist-types'))

    def setUp(self):
        self.dest = self.base / 'guest'
        shutil.copytree(self.template, self.dest)
        self.addCleanup(shutil.rmtree, self.dest)
        self.x = self.dest / 'packages/a/src/x.ts'
        self.out = self.dest / 'packages/a/dist-types'

    def restore(self, status, seed=None):
        rc = subprocess.run(['node', str(CLI), 'pool-restore', str(seed or self.seed)], cwd=self.dest)
        self.assertEqual(rc.returncode, status)
        if status == 75:
            self.assertFalse(list(self.dest.glob('packages/*/dist-types')))

    def build(self, valid):
        result = subprocess.run(['node', 'node_modules/typescript/bin/tsc', '-b'],
                                cwd=self.dest, capture_output=True)
        self.assertEqual(result.returncode == 0, valid, result.stdout)
        if not valid:
            self.assertIn(b'error TS', result.stdout)

    def test_exact_transported(self):
        self.restore(0)
        self.assertTrue((self.out / '.tsbuildinfo').is_file())
        self.build(True)

    def test_valid_increment(self):
        write(self.x, 'export const x = 42')
        self.restore(0)
        self.assertIn('42', (self.out / 'x.d.ts').read_text())
        self.build(True)

    def test_cross_project_breakage(self):
        write(self.x, 'export const x = "oops"')
        self.restore(75)
        self.build(False)

    def test_new_import(self):
        write(self.x, 'import { n } from "./missing"; export const x = n')
        self.restore(75)
        self.build(False)

    def test_new_modules_are_actually_emitted(self):
        write(self.x.with_name('new.ts'), 'export const z = 3')
        write(self.x.with_name('more.ts'), 'export { z } from "./new"')
        write(self.x, 'export { z as x } from "./more"')
        self.restore(0)
        self.assertIn('3', (self.out / 'new.d.ts').read_text())
        self.assertIn('./more', (self.out / 'x.d.ts').read_text())
        self.build(True)

    def test_new_modules_with_errors_or_ambient_changes(self):
        y = self.x.with_name('new.ts')
        write(y, 'export const x: number = "oops"')
        self.restore(75)
        write(y, 'declare const globalName: number')
        self.restore(75)
        write(y, 'export {}; declare global { const globalName: number }')
        self.restore(75)
        write(y, 'export const z = "oops"')
        write(self.x, 'export { z as x } from "./new"')
        self.restore(75)
        self.build(False)

    def test_removed_or_renamed_shape_rejected(self):
        y = self.x.with_name('new.ts')
        self.x.rename(y)
        self.restore(75)
        y.unlink()
        self.restore(75)

    def test_changed_lock_compiler_config_or_dependencies(self):
        for f in ['package-lock.json', 'node_modules/typescript/lib/typescript.js',
                  'packages/a/tsconfig.json', 'node_modules/.package-lock.json']:
            with self.subTest(path=f):
                p = self.dest / f
                previous = p.read_bytes()
                p.write_bytes(previous + b' ')
                self.restore(75)
                p.write_bytes(previous)

    def test_damaged_seed_and_dirty_output(self):
        damaged = self.base / 'bad.gz'
        damaged.write_bytes(self.seed.read_bytes()[:-1])
        self.restore(75, damaged)
        self.out.mkdir()
        self.restore(1)
        self.assertEqual(list(self.out.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
