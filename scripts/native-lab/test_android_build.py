"""Offline Android preview boundaries. No host, SDK, user project, device or network."""
import hashlib
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile
from contextlib import ExitStack, redirect_stdout
from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

HERE = Path(__file__).resolve().parent
KIT = HERE.parents[1] / 'packages/commercial/agent-sandbox/ccb-baseline/skills/coding-suite/scripts/appkit'
sys.path[:0] = [str(HERE), str(KIT)]
import android_preview as preview
import build_host as host
import build_sandbox as sandbox


def sha(data):
    return hashlib.sha256(data).hexdigest()


def archive(items, compression=zipfile.ZIP_STORED):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', compression=compression) as z:
        for name, data in items:
            z.writestr(name, data)
    return buf.getvalue()


APP = 'org.example.lab'
MANIFEST = b'<manifest package="org.example.lab"/>'
APK_PARTS = [('AndroidManifest.xml', b'\x03\x00\x08\x00'), ('classes.dex', b'dex\n035\0' + bytes(104))]
APK = archive(APK_PARTS)
VERIFIED = APP.encode() + b'\n' + APK
PROOF = 'Verified using v3 scheme (APK Signature Scheme v3): true\nNumber of signers: 1\n'
BADGE = "package: name='org.example.lab'\nsdkVersion:'29'\nlaunchable-activity: name='org.example.lab.Main'\n"


class Offline(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.mocks = ExitStack()
        self.addCleanup(self.mocks.close)
        self.mocks.enter_context(patch.object(subprocess, 'Popen', side_effect=AssertionError('unexpected process')))

    def file(self, name, data=b'x'):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path


class Source(Offline):
    def test_pack_unpack_and_stable_digest(self):
        self.file('AndroidManifest.xml', MANIFEST)
        java = self.file('src/Main.java')
        self.file('build/old.apk')
        self.file('local.properties')
        mode, raw = preview.package(self.root)
        self.assertEqual(mode, 'java')
        self.assertEqual(preview.package(self.root), (mode, raw))
        java.write_bytes(b'changed')
        self.assertNotEqual(sha(preview.package(self.root)[1]), sha(raw))
        target = self.root / 'copy'
        sandbox.unpack(raw, target)
        self.assertEqual((target/'src/Main.java').read_bytes(), b'x')
        self.assertEqual((target/'AndroidManifest.xml').read_bytes(), MANIFEST)
        self.assertFalse((target/'build').exists())
        self.assertFalse((target/'local.properties').exists())

    def test_gradle_detection_and_ambiguity(self):
        self.file('mobile/android/settings.gradle.kts')
        self.file('mobile/android/app/src/main/AndroidManifest.xml', MANIFEST)
        self.assertEqual(preview.layout(self.root), (self.root/'mobile/android', 'gradle'))
        self.assertEqual(preview.layout(self.root, True), (self.root/'mobile/android/app/src/main', 'java'))
        self.file('settings.gradle')
        self.assertRaises(ValueError, preview.package, self.root)

    def test_reject_keys_hidden_files_embedded_packages_and_bad_paths(self):
        self.file('settings.gradle')
        for name in ['.env', 'private/owner.jks', 'res/app.PEM', 'credentials.json', 'old.apk',
                     'key.properties', 'google-services.json', 'app/signing.properties', 'a\\b', 'a:b']:
            with self.subTest(name=name):
                p = self.file(name)
                self.assertRaises(ValueError, preview.package, self.root)
                p.unlink()
        self.file('gradle.properties', b'exampleToken=fixture')
        self.assertRaises(ValueError, preview.package, self.root)

    def test_no_silent_java_fallback_or_linked_input(self):
        self.file('AndroidManifest.xml', MANIFEST)
        self.file('src/Main.kt')
        self.assertRaises(ValueError, preview.package, self.root, True)
        a = self.file('a')
        (self.root/'sym').symlink_to(a)
        self.assertRaises(ValueError, preview.read, self.root/'sym', 10)
        self.assertRaises(ValueError, preview.read, a, 0)
        os.link(a, self.root/'hard')
        self.assertRaises(ValueError, preview.read, a, 10)

    def preview_cli(self, args, reply, uid='3'):
        with patch.object(preview, 'HOST', str(self.file('fake-host'))), \
             patch.dict(os.environ, OC_USER_ID=uid), patch.object(sys, 'argv', ['preview', *args]), \
             patch.object(subprocess, 'run', side_effect=reply), redirect_stdout(io.StringIO()) as text:
            preview.main()
            return text.getvalue()

    def test_artifact_pin_owner_and_wire_binding(self):
        path = self.file('input.apk', APK)
        args = ['--apk', str(path), '--sha256', sha(APK)]
        never = AssertionError('invalid input forwarded')
        self.assertRaises(ValueError, self.preview_cli, args, never, '4')
        self.assertRaises(ValueError, self.preview_cli, args[:-1] + ['0'*64], never)
        self.assertRaises(ValueError, self.preview_cli, args[:-2], never)
        wire = b'apk\n' + APK

        def reply(cmd, **opts):
            self.assertEqual(cmd, [preview.HOST, preview.ENTRY])
            self.assertEqual(opts['input'], wire)
            self.assertFalse(opts.get('shell'))
            return SimpleNamespace(returncode=0, stdout=json.dumps(record).encode())

        record = dict(ok=True, app=APP, digest=sha(APK), source=sha(wire))
        text = self.preview_cli(args, reply)
        self.assertEqual(text.splitlines()[0], '【设备预览：Android#' + sha(APK) + '】')
        self.assertIn('CLARVY_PREVIEW_V1 android ' + sha(APK), text)
        for change in [dict(source=sha(APK)), dict(app='bad\nname'), dict(digest='A'*64),
                       dict(ok=False, stage='verify')]:
            with self.subTest(change=change), patch.dict(record, change):
                self.assertRaises(ValueError, self.preview_cli, args, reply)

    def test_android_compiler_error_sanitized_and_forwarded(self):
        raw = (b"/work/source/src/Main.java:18: error: cannot find symbol token=secret9999 "
               b"at /home/owner/key.jks\n")
        diag = sandbox.extract_error(raw)
        self.assertEqual(diag['location'], 'src/Main.java:18')
        self.assertIn('cannot find symbol', diag['error'])
        self.assertNotIn('/work/source/', diag['error'])
        self.assertNotIn('/home/owner/', diag['error'])
        self.assertNotIn('secret9999', diag['error'])
        self.assertLessEqual(len(diag['error'].encode('utf-8')), 280)

        def fail_reply(cmd, **opts):
            return SimpleNamespace(returncode=1, stdout=json.dumps(dict(ok=False, stage='java', **diag)).encode())

        path = self.file('input.apk', APK)
        with self.assertRaises(ValueError) as ctx:
            self.preview_cli(['--apk', str(path), '--sha256', sha(APK)], fail_reply)
        self.assertIn('src/Main.java:18', str(ctx.exception))
        self.assertIn('cannot find symbol', str(ctx.exception))


class Sandbox(Offline):
    def setUp(self):
        super().setUp()
        self.mocks.enter_context(patch.object(sandbox, 'BASE', self.root))

    def test_untrusted_archive(self):
        link = zipfile.ZipInfo('link')
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        target = self.root/'unpacked'
        for name in ['../escape', str(self.root/'absolute'), 'a/./b', 'a//b', '.hidden', 'x\\y', 'a:b',
                     'app/build/outputs/apk/debug/stale.bin', 'app/stale.APK', 'nested/stale.apks', link]:
            with self.subTest(name=name):
                self.assertRaises(ValueError, sandbox.unpack, archive([(name, b'x')]), target)
        self.assertRaises(ValueError, sandbox.unpack, archive([('a', b'ab')], zipfile.ZIP_DEFLATED), target)
        with patch.object(sandbox, 'MAX', 1):
            self.assertRaises(ValueError, sandbox.unpack, archive([('a', b'ab')]), target)
        self.assertFalse((self.root/'escape').exists())

    def test_no_external_entities_or_ambiguous_gradle_output(self):
        self.file('src/Main.java')
        self.file('AndroidManifest.xml', b'<!DOCTYPE manifest>' + MANIFEST)
        with patch.object(sandbox, 'run') as run:
            self.assertRaises(ValueError, sandbox.java, self.root)
            run.assert_not_called()
            self.file('settings.gradle.kts')
            self.file('gradlew')
            def generate(*args):
                self.file('app/build/outputs/apk/debug/a.apk', APK)
                self.file('app/build/outputs/apk/debug/b.apk', APK)
            run.side_effect = generate
            self.assertRaises(ValueError, sandbox.gradle, self.root)
            argv = run.call_args.args
            self.assertEqual(str(argv[0]), '/gradle/bin/gradle')
            self.assertIn('--offline', argv)
            self.assertIn('--no-daemon', argv)
            self.assertIn(':app:assembleDebug', argv)

    def test_structure_and_abi_before_tools(self):
        with patch.object(sandbox, 'run') as run:
            for items in [APK_PARTS[:1], APK_PARTS[1:], APK_PARTS + [('lib/arm64-v8a/foo.so', b'x')]]:
                self.assertRaises(ValueError, sandbox.verify, archive(items), False)
            run.assert_not_called()

    def test_sandbox_requires_unprivileged_offline_environment(self):
        with patch.object(sandbox.os, 'geteuid', return_value=0):
            self.assertRaises(ValueError, sandbox.main, 'java')
        with patch.object(sandbox.os, 'geteuid', return_value=500), \
             patch.object(sandbox.os, 'getcwd', return_value='/work'), \
             patch.object(sandbox.os, 'access', return_value=False), \
             patch.object(sandbox.socket, 'if_nameindex', return_value=[(1, 'lo'), (2, 'eth0')]):
            self.assertRaises(ValueError, sandbox.main, 'gradle')

    def test_test_signer_passes_no_password_in_argv_and_verifies_signed_copy(self):
        signed = APK + b'test-signature'
        def tool(binary, *args, env=None, **kwargs):
            self.assertNotIn('synthetic-value', args)
            if Path(binary).name == 'keytool' or args[0] == 'sign':
                self.assertEqual(env['LAB_PASS'], 'synthetic-value')
                if args[0] == 'sign':
                    (self.root/'signed.apk').write_bytes(signed)
                return ''
            self.assertIsNone(env)
            self.assertEqual(args[-1], self.root/'signed.apk')
            return PROOF if args[0] == 'verify' else BADGE

        with patch.object(sandbox.secrets, 'token_hex', return_value='synthetic-value'), \
             patch.object(sandbox, 'run', side_effect=tool):
            self.assertEqual(sandbox.verify(APK, True), APP.encode() + b'\n' + signed)

    def test_signed_single_launchable_api29_package(self):
        with patch.object(sandbox, 'run', side_effect=[PROOF, BADGE]) as run:
            self.assertEqual(sandbox.verify(APK, False), VERIFIED)
            self.assertEqual([str(c.args[1]) for c in run.call_args_list], ['verify', 'dump'])
        for proof, badge in [(PROOF.replace(': true', ': false'), BADGE), (PROOF.replace(': 1', ': 2'), BADGE),
                             (PROOF, BADGE.replace("'29'", "'30'")), (PROOF, BADGE.split('launchable-')[0]),
                             (PROOF, BADGE.replace(APP, 'com.android.settings')),
                             (PROOF, BADGE.replace("lab'\n", "lab' split='feature'\n"))]:
            with self.subTest(proof=proof, badge=badge), patch.object(sandbox, 'run', side_effect=[proof, badge]):
                self.assertRaises(ValueError, sandbox.verify, APK, False)


class Broker(Offline):
    def invoke(self, data):
        base = MagicMock()
        base.resolve.return_value = base
        base.stat.return_value = SimpleNamespace(st_uid=0, st_mode=0o700)
        base.__truediv__.side_effect = self.root.__truediv__
        # Never access real locks, /proc, systemd or a build node.
        with patch.object(host, 'BASE', base), patch.object(host, 'Path') as path, \
             patch.object(host.os, 'geteuid', return_value=0), patch.object(host.os, 'umask'), \
             patch.object(host.fcntl, 'flock'), patch.object(host.shutil, 'disk_usage', return_value=SimpleNamespace(free=8*1024**3)), \
             patch.object(sys, 'argv', ['broker']), patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(data))), \
             redirect_stdout(io.StringIO()) as text:
            path.return_value.read_text.return_value = 'MemAvailable: 9000000 kB'
            status = host.main()
            return status, json.loads(text.getvalue())

    def test_broker_separates_build_sign_and_verify(self):
        for prefix, modes in [(b'java', ['java', 'sign']), (b'gradle', ['gradle', 'verify']), (b'apk', ['verify'])]:
            data = APK if prefix == b'apk' else b'source'
            wire = prefix + b'\n' + data
            with self.subTest(mode=prefix), patch.object(host, 'sandbox', side_effect=[APK, VERIFIED][-len(modes):]) as run, \
                 patch.object(host, 'publish', return_value=dict(ok=True)) as publish:
                self.assertEqual(self.invoke(wire), (0, dict(ok=True)))
                self.assertEqual(run.call_args_list, [call(m, data if i == 0 else APK) for i, m in enumerate(modes)])
                publish.assert_called_once_with(self.root/'artifacts', sha(wire), VERIFIED)

    def test_reject_untrusted_modes_and_never_publish_after_failure(self):
        with patch.object(host, 'sandbox', side_effect=ValueError('sensitive diagnostics')) as run, \
             patch.object(host, 'publish') as publish:
            for data in [b'sign\nx', b'java\n', b'gradle', b'java --option\nx']:
                self.assertEqual(self.invoke(data)[0], 1)
            run.assert_not_called()
            self.assertEqual(self.invoke(b'apk\nx'), (1, dict(ok=False, stage='verify')))
            publish.assert_not_called()

    def test_broker_forwards_sanitized_build_error_json(self):
        err_packet = b'ERROR ' + json.dumps(dict(location='src/Main.java:18', error='cannot find symbol')).encode('utf-8')
        with patch.object(host, 'sandbox', return_value=err_packet), patch.object(host, 'publish') as publish:
            status, payload = self.invoke(b'java\nsource')
            self.assertEqual(status, 1)
            self.assertEqual(payload, dict(ok=False, stage='java', location='src/Main.java:18', error='cannot find symbol'))
            publish.assert_not_called()

    def test_sandbox_launch_uses_fixed_argv_and_isolation(self):
        def fake(cmd, **opts):
            self.assertEqual(opts['input'], b'project')
            self.assertFalse(opts.get('shell'))
            self.assertNotIn('project', cmd)
            self.assertEqual(cmd[-2:], ['/runner.py', 'java'])
            for prop in ('DynamicUser=yes', 'PrivateNetwork=yes', 'PrivateDevices=yes',
                         'ProtectSystem=strict', 'NoNewPrivileges=yes', 'MemorySwapMax=0'):
                self.assertIn(prop, cmd)
            opts['stdout'].write(APK)
            opts['stdout'].flush()
            return SimpleNamespace(returncode=0)
        with patch.object(host, 'BASE', self.root), patch.object(host.sp, 'run', side_effect=fake):
            self.assertRaises(ValueError, host.sandbox, 'unknown', b'project')
            self.assertEqual(host.sandbox('java', b'project'), APK)

    def test_publish_is_content_addressed_and_fails_closed(self):
        cache = self.root/'artifacts'
        with patch.object(host.fcntl, 'flock'):
            for raw in [b'no delimiter', b'bad/name\n' + APK, b'org.demo\nnot apk']:
                self.assertRaises(ValueError, host.publish, cache, sha(raw), raw)
            actual = host.publish(cache, sha(b'request'), VERIFIED)
            self.assertEqual(actual['digest'], sha(APK))
            self.assertEqual((cache/actual['digest']/'apk').read_bytes(), APK)
            self.assertRaises(ValueError, host.publish, cache, sha(b'request'), b'org.other\n' + APK)
            self.assertEqual((cache/actual['digest']/'app').read_text(), APP)


if __name__ == '__main__':
    unittest.main()
