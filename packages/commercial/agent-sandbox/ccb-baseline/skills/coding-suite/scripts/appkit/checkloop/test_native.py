"""Offline contract tests. Only external build/tool output is simulated."""
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zipfile

from native import run_native


class NativeTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name).resolve()
        self.kit, self.root, self.work = (home/n for n in ('kit','project','out'))
        for d in self.kit,self.root,self.work:
            d.mkdir()
        (self.kit/'__main__.py').touch()
        self.xml = ('<testsuite tests="1"><testcase classname="a.X" name="canSave"/>'
                    '</testsuite>')
        self.reports = self.root/'app/build/test-results/testDebugUnitTest'
        self.build, self.test = 'built','tested'
        self.task = '> Task :app:testDebugUnitTest'
        self.error = ''
        self.bad = self.digest_mismatch = False
        self.calls = []

    def fixture(self, args, **kwargs):
        self.assertIn('--isolated',args)
        self.assertNotIn('shell',kwargs)
        op = next(a for a in ('build','test') if a in args)
        self.calls.append(op)
        dest = Path(args[args.index('--out')+1])
        target = args[args.index('--target')+1]
        folder = dest/target
        folder.mkdir(parents=True)
        item = dict(target=target,action=op,state=self.build if op=='build' else self.test,
                    sha256='',file='')
        (folder/'private.log').write_text(self.error if op=='build' else self.task)
        if op=='build' and self.build=='built':
            package = folder/('artifact.apk' if target=='android' else 'artifact.hap')
            with zipfile.ZipFile(package,'w') as z:
                if target=='android':
                    z.writestr('AndroidManifest.xml',b'\x03\0\x08\0'+bytes(8))
                    if not self.bad:
                        z.writestr('classes.dex',b'dex\n035\0'+bytes(104))
                else:
                    z.writestr('module.json',json.dumps(dict(app={'bundleName':'org.sample'},
                              module={'name':'entry','type':'entry','mainElement':'Main',
                                      'abilities':[{'name':'Main'}]})))
                    z.writestr('resources.index',b'RestoolV2')
                    if not self.bad:
                        z.writestr('ets/modules.abc',b'PANDA\0\0\0'+bytes(100))
            item.update(file=str(package.relative_to(dest)),sha256='a'*64 if self.digest_mismatch
                        else hashlib.sha256(package.read_bytes()).hexdigest())
        elif op=='test' and self.xml:
            self.reports.mkdir(parents=True,exist_ok=True)
            (self.reports/'TEST-a.xml').write_text(self.xml)
        (dest/'report.json').write_text(json.dumps(dict(schema='clarvy.app/1',results=[item])))
        return type('Run',(),{'returncode':int(item['state'] not in ('built','tested'))})()

    def verify(self, state, target='android'):
        with patch('native.subprocess.run',side_effect=self.fixture):
            result = run_native(self.kit,self.root,target,self.work)
        self.assertEqual(result['state'],state,result)
        self.assertNotIn('canSave',json.dumps(result))
        self.assertNotIn('secret',json.dumps(result))
        return result

    def test_android(self):
        result = self.verify('passed')
        self.assertEqual(self.calls,['build','test'])
        self.assertEqual(result['tests'],1)
        self.assertEqual(len(result['testSetSha256']),64)
        self.assertEqual(len(result['artifactSha256']),64)

    def test_assertion_failure_even_if_runner_exits_nonzero(self):
        self.task += ' FAILED'
        self.xml = self.xml.replace('/>','><failure message="secret"/></testcase>')
        self.test='failed'
        result=self.verify('failed')
        self.assertEqual(result['tests'],1)
        self.assertEqual(len(result['testSetSha256']),64)

    def test_gradle_prints_task_start_then_failure(self):
        self.task += '\nPlaceTest > case FAILED\n> Task :app:testDebugUnitTest FAILED'
        self.xml = self.xml.replace('/>','><failure message="secret"/></testcase>')
        self.test='failed'
        self.assertEqual(self.verify('failed')['code'],'junit_failure')

    def test_double_success_is_ambiguous(self):
        self.task += '\n> Task :app:testDebugUnitTest'
        self.verify('blocked')

    def test_different_method_set_same_count(self):
        baseline=self.verify('passed')
        self.work=self.work.parent/'another'
        self.work.mkdir()
        self.root=self.root.parent/'candidate'
        self.root.mkdir()
        self.reports = self.root/'app/build/test-results/testDebugUnitTest'
        self.xml=self.xml.replace('canSave','canDelete')
        other=self.verify('passed')
        self.assertEqual(baseline['tests'],other['tests'])
        self.assertNotEqual(baseline['testSetSha256'],other['testSetSha256'])

    def test_cached(self):
        self.task+=' FROM-CACHE'
        self.verify('blocked')

    def test_skipped(self):
        self.xml = self.xml.replace('/>','><skipped/></testcase>')
        self.verify('blocked')

    def test_missing(self):
        self.xml = ''
        self.verify('blocked')

    def test_zero(self):
        self.xml = '<testsuite tests="0"/>'
        self.verify('blocked')

    def test_incomplete(self):
        self.xml = self.xml.replace('tests="1"','tests="9"')
        self.verify('blocked')

    def test_stale(self):
        self.reports.mkdir(parents=True)
        (self.reports/'TEST-old.xml').write_text(self.xml)
        self.verify('blocked')
        self.assertNotIn('test',self.calls)

    def test_missing_tools(self):
        self.build='failed'
        self.error='FAILURE: Build failed with an exception.\nMissing Android SDK: secret'
        self.verify('blocked')

    def test_compile_error(self):
        self.build='failed'
        self.error='app/src/main/java/org/demo/Main.java:21: error: cannot find symbol secret'
        self.verify('failed')

    def test_digest_mismatch(self):
        self.digest_mismatch=True
        self.verify('blocked')

    def test_harmony(self):
        result=self.verify('passed','harmony')
        self.assertEqual(self.calls,['build'])
        self.assertEqual(result['tests'],0)
        self.assertEqual(result['testSetSha256'],'')

    def test_hap_missing_abc(self):
        self.bad=True
        self.verify('blocked','harmony')
