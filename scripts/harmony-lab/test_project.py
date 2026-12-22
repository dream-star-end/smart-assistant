"""No device, build daemon, account, network, or owner credentials."""
from contextlib import redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
NATIVE = HERE.parent/'native-lab'
KIT = HERE.parents[1]/'packages/commercial/agent-sandbox/ccb-baseline/skills/coding-suite/scripts/appkit'
sys.path[:0] = [str(HERE), str(KIT), str(NATIVE)]
from test_project_hap import fixture, encode
from build_sandbox import unpack
import native_preview as preview
import project_relay
import worker
import importlib.util

spec = importlib.util.spec_from_file_location('isolated_build', NATIVE/'build_host.py')
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)
SHA = 'a'*64
APP = b'org.example.ledger'


class Project(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base/'harmony'
        for file in preview.REQUIRED:
            path = self.root/file
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('{}')
        self.hap = encode(fixture())
        self.digest = hashlib.sha256(self.hap).hexdigest()

    def test_only_selected_sources(self):
        (self.root/'README.md').write_text('not input')
        (self.root/'local.properties').write_text('not input')
        out = self.base/'out'
        unpack(preview.harmony_source(self.root), out)
        self.assertEqual(set(str(f.relative_to(out)) for f in out.rglob('*') if f.is_file()), preview.REQUIRED)
        for name in ('a.p12', 'b.pem', 'signature.p7b', '.env', 'test.hap', 'id_rsa', 'c.so'):
            p = self.root/'entry/src/main'/name
            p.write_bytes(b'x')
            with self.assertRaises(ValueError):
                preview.harmony_source(self.root)
            p.unlink()
        (self.root/'link').symlink_to(self.base)
        with self.assertRaises(ValueError):
            preview.harmony_source(self.root)
        (self.root/'link').unlink()
        (self.root/'build-profile.json5').write_text('{"signingConfigs": [ {"name":"private"} ]}')
        with self.assertRaises(ValueError):
            preview.harmony_source(self.root)

    def test_input_escape(self):
        for name in ('../escape','/tmp/file','a/./b','a\\b','.env'):
            with self.assertRaises(ValueError):
                unpack(encode({name:b'a'}), self.base/os.urandom(4).hex())
        self.assertFalse((self.base/'escape').exists())

    def test_capability_is_not_a_build(self):
        with patch.object(subprocess, 'check_output', return_value=b'1\n1\n0\n1\n') as call:
            result = preview.capabilities()
            self.assertFalse(result['harmony']['builder'])
            self.assertTrue(result['android']['relay'])
            self.assertNotIn('start', call.call_args.args[0][1])

    def test_exact_source_and_receipt(self):
        payload = preview.harmony_source(self.root)
        info = dict(ok=True, source=hashlib.sha256(payload).hexdigest(), app=APP.decode(), digest=self.digest)
        argv = ['native_preview.py', '--platform', 'harmony', '--root', str(self.root)]
        with patch.dict(os.environ, OC_USER_ID='3'), patch.object(Path, 'is_file', autospec=True,
                side_effect=lambda p: str(p)==preview.android.HOST or p.exists()), patch.object(sys, 'argv', argv), \
                patch.object(subprocess, 'run') as run:
            run.return_value.returncode = 0
            run.return_value.stdout = json.dumps(info).encode()
            out = io.StringIO()
            with redirect_stdout(out):
                preview.main()
            self.assertEqual(out.getvalue().splitlines()[0], '【设备预览：鸿蒙#'+self.digest+'】')
            self.assertIn('CLARVY_PREVIEW_V1 harmony '+self.digest, out.getvalue())
            self.assertEqual(run.call_args.args[0], [preview.android.HOST, preview.BUILD])
            self.assertEqual(run.call_args.kwargs['input'], payload)
            for update in (dict(source=SHA), dict(digest='short'), dict(app='app;cmd'), dict(ok=False)):
                run.return_value.stdout = json.dumps({**info, **update}).encode()
                with self.assertRaises(ValueError):
                    preview.main()

    def test_hap_never_uses_apk_or_demo(self):
        cache = self.base/'artifacts'
        old = os.umask(0o077)
        try:
            receipt = broker.publish(cache, SHA, APP+b'\n'+self.hap, 'hap')
            self.assertEqual(receipt['digest'], self.digest)
            with patch.object(project_relay, 'CACHE', cache), patch.object(project_relay, 'PART', 'hap'):
                self.assertEqual(project_relay.artifact(self.digest), (APP, self.hap))
                path = cache/self.digest/'hap'
                path.write_bytes(b'changed')
                with self.assertRaises(ValueError):
                    project_relay.artifact(self.digest)
                path.write_bytes(self.hap)
                os.utime(cache/self.digest, (1,1))
                with self.assertRaises(ValueError):
                    project_relay.artifact(self.digest)
        finally:
            os.umask(old)

    def test_exact_launch_target_and_control_boundary(self):
        # Replace only the disposable path. Keep the real bounded reader and HAP validator.
        dest = self.base/'preview'
        def work(path):
            self.assertEqual(path, '/work/preview')
            return dest
        with patch.object(worker, 'Path', side_effect=work), patch.multiple(worker, PROJECT_DIGEST=None,
                HAP=None, APP=None, ABILITY=None), patch.object(os, 'geteuid', return_value=1234):
            r,w = os.pipe()
            with os.fdopen(r,'rb',buffering=0) as controls:
                os.write(w, len(self.hap).to_bytes(4,'big')+bytes([len(APP)])+APP+self.hap+b'stop')
                os.close(w)
                worker.project(self.digest, r)
                self.assertEqual(controls.read(), b'stop')
                self.assertEqual((worker.APP, worker.ABILITY), (APP.decode(), 'LedgerAbility'))
                self.assertEqual(worker.HAP.read_bytes(), self.hap)
                with self.assertRaises(RuntimeError):
                    worker.project(SHA,r)

    def test_harmony_compiler_error_sanitized_and_surfaced(self):
        from build_sandbox import extract_error
        ets = self.root/'entry/src/main/ets/pages/Index.ets'
        ets.parent.mkdir(parents=True, exist_ok=True)
        ets.write_text('@Entry struct Index {}')
        raw = (
            b"\x1b[31m> hvigor ERROR: Failed :entry:default@CompileArkTS...\x1b[0m\n"
            b"1 ERROR: 10505001 ArkTS Compiler Error\n"
            b"Error Message: Property 'foo' does not exist on type 'Index' token=secret123456 "
            b"in /home/admin/private.key At File: /work/project/entry/src/main/ets/pages/Index.ets:42:10\n"
        )
        diag = extract_error(raw, self.root)
        self.assertEqual(diag['location'], 'entry/src/main/ets/pages/Index.ets:42:10')
        self.assertIn("Property 'foo' does not exist", diag['error'])
        self.assertNotIn('/work/project/', diag['error'])
        self.assertNotIn('/home/admin/', diag['error'])
        self.assertNotIn('secret123456', diag['error'])
        self.assertLessEqual(len(diag['error'].encode('utf-8')), 280)

        with patch.object(subprocess, 'run') as run:
            run.return_value.returncode = 1
            run.return_value.stdout = json.dumps(dict(ok=False, stage='build', **diag)).encode('utf-8')
            with self.assertRaises(ValueError) as ctx:
                preview.harmony(self.root)
            self.assertIn('鸿蒙：离线编译失败（entry/src/main/ets/pages/Index.ets:42:10）：', str(ctx.exception))
            self.assertIn("Property 'foo' does not exist", str(ctx.exception))


if __name__ == '__main__':
    unittest.main()
