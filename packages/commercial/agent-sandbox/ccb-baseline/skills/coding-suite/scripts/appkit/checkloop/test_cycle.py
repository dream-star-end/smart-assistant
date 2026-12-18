"""No model or SDK required. UI assertions also run in the separate browser smoke."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import cycle


class Cycle(unittest.TestCase):
    def setUp(self):
        d=tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.home=Path(d.name).resolve()
        self.original=self.home/'original'
        self.original.mkdir()
        (self.original/'index.html').write_text('old')
        self.job=self.home/'job'
        self.plan=self.home/'cases.json'
        self.plan.write_text('{"schema":"clarvy.web-test/1","cases":[{"id":"save"},{"id":"keep"}]}')
        self.proposal=self.home/'proposal.json'
        stub=patch.object(cycle,'evaluate',side_effect=self.check)
        self.evaluate=stub.start()
        self.addCleanup(stub.stop)

    def check(self,kit,target,source,work,plan):
        value=(source/'index.html').read_text()
        checks=[{'id':name,'passed':ok,'code':'ok' if ok else 'mismatch'}
                for name,ok in [('save',value!='old'),('keep',not value.startswith('regression'))]]
        return dict(state='passed' if all(x['passed'] for x in checks) else 'failed', checks=checks,
                    code='ok' if value=='fixed' else 'mismatch',tests=2,artifactSha256=hashlib.sha256(value.encode()).hexdigest(),testSetSha256='b'*64)

    def start(self):
        return cycle.start(self.original,'web',self.plan,self.job)

    def retry(self, value='fixed', path='index.html',before='old', receipt=None):
        raw=(self.job/'report.json').read_bytes()
        self.proposal.write_text(json.dumps(dict(baseSha256=json.loads(raw)['baselineSha256'],
                                          edits=[dict(path=path,before=before,after=value)])))
        return cycle.retry(self.job,self.proposal,receipt or hashlib.sha256(raw).hexdigest())

    def test_red_green_only_on_disposable_copy(self):
        self.assertEqual(self.start()['state'],'repair_needed')
        self.assertEqual(self.retry()['state'],'fixed')
        self.assertEqual((self.original/'index.html').read_text(),'old')
        self.assertIn('+fixed',(self.job/'fix.patch').read_text())
        with self.assertRaises(cycle.Invalid):
            self.retry()

    def test_no_downgrade_on_regression(self):
        self.start()
        a=self.retry('regression')
        self.assertEqual(a['state'],'repair_needed')
        self.assertFalse((self.job/'fix.patch').exists())
        self.assertEqual(self.retry('regression2','index.html','old')['state'],'exhausted')
        with self.assertRaises(cycle.Invalid):
            self.retry()

    def test_mismatched_evidence_should_stop(self):
        self.start()
        with self.assertRaises(cycle.Invalid):
            self.retry(receipt='0'*64)
        (self.job/'suite.json').write_text('{}')
        with self.assertRaises(cycle.Invalid):
            self.retry()
        self.assertFalse((self.job/'round-1').exists())

    def test_reject_bad_paths_and_edits(self):
        self.start()
        for p in ['../original/index.html','/index.html','test.js','tests/fixture.js',
                  'app/src/test/Demo.java','other.py','index.html.exe']:
            with self.assertRaises(cycle.Invalid):
                self.retry(path=p)
        with self.assertRaises(cycle.Invalid):
            self.retry(before='not present')
        self.assertFalse((self.job/'round-1').exists())

    def test_protect_seed(self):
        self.start()
        (self.job/'seed/index.html').write_text('tampered')
        with self.assertRaises(cycle.Invalid):
            self.retry()

    def test_missing_or_empty_suite_never_passes(self):
        self.evaluate.side_effect=None
        self.evaluate.return_value=dict(state='passed',code='ok',checks=[],tests=0,artifactSha256='a'*64,testSetSha256='')
        self.assertEqual(self.start()['state'],'blocked')

    def test_inconsistent_failures_and_disappearing_checks(self):
        a=self.check(None,None,self.original,None,None)
        self.evaluate.side_effect=[a,dict(a,state='blocked',code='no_engine')]
        self.assertEqual(self.start()['state'],'blocked')

    def test_no_removed_tests(self):
        self.start()
        result=dict(state='passed',code='ok',checks=[dict(id='save',passed=True,code='ok')],
                    tests=1,testSetSha256='c'*64,artifactSha256='a'*64)
        self.evaluate.side_effect=None
        self.evaluate.return_value=result
        self.assertEqual(self.retry()['state'],'blocked')
        self.assertFalse((self.job/'fix.patch').exists())

    def test_no_secrets_or_linked_projects(self):
        (self.original/'release.p12').write_text('not allowed')
        with self.assertRaises(cycle.Invalid):
            self.start()
        self.assertFalse((self.job/'seed/release.p12').exists())
