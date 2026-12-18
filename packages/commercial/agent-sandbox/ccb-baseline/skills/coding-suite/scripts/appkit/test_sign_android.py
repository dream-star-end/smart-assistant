"""Offline guard tests. API integration can additionally run on a real isolated SDK."""
import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import sign_android as android


@unittest.skipUnless(os.name == 'posix', 'Signing worker is POSIX only')
class TestAndroidSigning(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.input = self.root / 'unsigned.apk'
        self.keys = self.root / 'key'
        self.output = self.root / 'test.apk'
        self.apk()

    def apk(self, extra=None):
        with zipfile.ZipFile(self.input, 'w') as apk:
            apk.writestr('AndroidManifest.xml', b'manifest')
            if extra:
                apk.writestr(extra, b'x')

    def sign(self):
        return android.sign(self.input, self.output, self.keys)

    def test_pre_signed_and_unsafe_archives(self):
        for name in ('META-INF/a.SF', 'meta-inf/x.rsa', 'META-INF/SIG-test', '../payload', 'bad\\path'):
            with self.subTest(name=name):
                self.apk(name)
                with self.assertRaises(ValueError):
                    self.sign()
        self.apk()
        with zipfile.ZipFile(self.input) as apk:
            offset = apk.start_dir
        raw = bytearray(self.input.read_bytes())
        raw[offset-16:offset] = b'APK Sig Block 42'
        self.input.write_bytes(raw)
        with self.assertRaisesRegex(ValueError, 'signing block'):
            self.sign()
        self.assertFalse(self.keys.exists())

    def test_not_an_apk(self):
        self.input.write_bytes(b'Truncated')
        with self.assertRaises(ValueError):
            self.sign()
        self.apk()
        self.input.write_bytes(self.input.read_bytes().replace(b'manifest', b'manifEst'))
        with self.assertRaises(ValueError):
            self.sign()
        self.assertFalse(self.output.exists())

    def test_never_overwrite_or_follow_link(self):
        self.output.write_bytes(b'keep')
        with self.assertRaises(ValueError):
            self.sign()
        self.assertEqual(self.output.read_bytes(), b'keep')
        self.output.unlink()
        self.output.symlink_to(self.root / 'target')
        with self.assertRaises(ValueError):
            self.sign()
        self.output.unlink()
        alias = self.root / 'alias.apk'
        alias.symlink_to(self.input)
        with self.assertRaises(ValueError):
            android.sign(alias, self.output, self.keys)

    def test_unsafe_keydir_or_partial_identity(self):
        self.keys.mkdir()
        self.keys.chmod(0o755)
        with self.assertRaises(ValueError):
            android._identity(self.keys, None)
        self.keys.chmod(0o700)
        identity = self.keys / 'identity'
        identity.mkdir(mode=0o700)
        (identity / 'test.p12').symlink_to(self.input)
        with self.assertRaises(ValueError):
            android._identity(self.keys, None)

    def test_version_traversal(self):
        with patch.dict(os.environ, {'JAVA_HOME': '/', 'ANDROID_HOME': '/',
                                     'ANDROID_BUILD_TOOLS_VERSION': '../untrusted'}):
            with self.assertRaisesRegex(ValueError, 'version'):
                android._tools(self.root)

    def fixture(self, prefix='Signer #1', digest=None, race=False):
        # Simulated tools exercise fail-closed verification and publication, not APK validity.
        cert = b'fake-der'
        digest = digest or hashlib.sha256(cert).hexdigest()

        def run(tool, *args):
            if tool == 'keytool' and args[0] == '-genkeypair':
                key = args[args.index('-keystore') + 1]
                key.write_bytes(b'only for this unit test')
                key.chmod(0o600)
            if tool == 'keytool' and args[0] == '-exportcert':
                return cert
            if tool == 'apksigner' and args[0] == 'sign':
                args[args.index('--out') + 1].write_bytes(b'signed')
            if tool == 'apksigner' and args[0] == 'verify':
                if race:
                    self.output.write_bytes(b'other job')
                return (f'Verified using v2 scheme (test): true\nVerified using v3 scheme (test): true\n'
                        f'Number of signers: 1\n{prefix} certificate SHA-256 digest: {digest}\n').encode()
            return b''
        return patch.object(android, '_tools', return_value=(run, '37.0.0'))

    def test_reuse_and_sdk_output_formats(self):
        with self.fixture():
            result = self.sign()
        self.assertEqual(result['sha256'], hashlib.sha256(self.output.read_bytes()).hexdigest())
        password = self.keys / 'identity/password'
        first = password.read_bytes()
        self.output.unlink()
        with self.fixture('V3.0 Signer:'):
            self.assertEqual(result, self.sign())
        self.assertEqual(first, password.read_bytes())
        self.assertNotIn(first.decode().strip(), str(result))

    def test_reject_foreign_certificate(self):
        with self.fixture(digest='a' * 64):
            with self.assertRaisesRegex(ValueError, 'signer'):
                self.sign()
        self.assertFalse(self.output.exists())

    def test_publish_race_does_not_clobber(self):
        with self.fixture(race=True):
            with self.assertRaises(FileExistsError):
                self.sign()
        self.assertEqual(self.output.read_bytes(), b'other job')
