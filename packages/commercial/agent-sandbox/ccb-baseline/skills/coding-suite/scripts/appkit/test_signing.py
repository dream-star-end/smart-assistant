"""One-shot approval and refusal tests, no SDK or keys required."""
import argparse
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import signing
import routing


class Signing(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.folder = self.base/'out'
        self.folder.mkdir(mode=0o700)
        self.package = self.base/'source.apk'
        self.package.write_bytes(b'original')
        self.sha = hashlib.sha256(b'original').hexdigest()
        self.args = argparse.Namespace(target=['android'], key_dir=self.base/'keys', artifact=self.package,
                                       isolated=True, digest=self.sha, confirm_in_workbench=False)

    def result(self, expected=1):
        self.assertEqual(signing.run_sign(self.args, self.folder), expected)
        self.assertFalse((self.folder/'ready.json').exists())
        return json.loads((self.folder/'report.json').read_bytes())['results'][0]

    def test_no_approval(self):
        self.args.digest = None
        with patch.object(signing, '_run') as run:
            self.assertEqual(self.result()['state'], 'blocked')
            run.assert_not_called()

    def test_digest_mismatch(self):
        self.args.digest = 'a'*64
        with patch.object(signing, '_run') as run:
            self.assertEqual(self.result()['state'], 'blocked')
            run.assert_not_called()

    def test_missing_hap_credentials(self):
        self.args.target = ['harmony']
        self.args.artifact = self.package.with_suffix('.hap')
        with patch.object(signing, '_run') as run:
            self.assertIn('Profile',self.result()['reason'])
            run.assert_not_called()

    def grant(self, valid=True):
        r = json.loads((self.folder/'ready.json').read_bytes())
        grant = {k:r[k] for k in ('nonce','target','schema','sourceSha256')}
        if not valid:
            grant.update(target='ios')
        self.package.write_bytes(b'after approval')
        (self.folder/('approve-'+r['nonce']+'.json')).write_text(json.dumps(grant))

    def test_snapshot_bound_to_single_grant(self):
        self.args.digest = None
        self.args.confirm_in_workbench = True

        def tool(target, staged, output, keys):
            self.assertEqual(staged.read_bytes(), b'original')
            output.write_bytes(b'signed')
            return dict(verified=True, sourceSha256=self.sha, sha256=hashlib.sha256(b'signed').hexdigest(),
                        certificateSha256='a'*64, bytes=6)
        with patch.object(signing.time,'sleep', lambda _: self.grant()), patch.object(signing,'_run',tool):
            r = self.result(0)
            self.assertEqual(r['state'],'signed')
            self.assertEqual((self.folder/r['file']).read_bytes(),b'signed')

    def test_wrong_grant(self):
        self.args.confirm_in_workbench = True
        with patch.object(signing.time,'sleep', lambda _: self.grant(False)), patch.object(signing,'_run') as run:
            self.assertEqual(self.result()['state'],'blocked')
            run.assert_not_called()

    def test_expired(self):
        self.args.confirm_in_workbench = True
        with patch.object(signing, 'SESSION_SECONDS', 0), patch.object(signing,'_run') as run:
            self.assertEqual(self.result()['state'],'blocked')
            run.assert_not_called()

    def test_unsigned_recipe(self):
        (self.base/'settings.gradle').touch()
        (self.base/'gradlew').touch()
        cmd, _, paths = routing.plan(self.base, 'android','build',unsigned=True)
        self.assertEqual(cmd[-1], ':app:assembleRelease')
        self.assertTrue(paths[0].endswith('-unsigned.apk'))
        with self.assertRaises(routing.Blocked):
            routing.plan(self.base,'android','test',unsigned=True)

    def test_reject_without_verified_output(self):
        with patch.object(signing, '_run', return_value=dict(verified=False)):
            self.assertEqual(self.result()['state'],'failed')
            self.assertFalse((self.folder/'test-signed.apk').exists())
