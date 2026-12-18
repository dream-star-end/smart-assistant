"""Portable smoke tests. stdlib only, no SDK, key, network or device needed."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

KIT = Path(__file__).resolve().parent


class AppKitCase(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.root = self.home/'project'
        self.call('sample','--out',self.root)

    def call(self, *args, success=True):
        r = subprocess.run([sys.executable,'-B',str(KIT),*map(str,args)],text=True,capture_output=True,timeout=15)
        self.assertEqual(r.returncode==0,success,(r.stderr,r.stdout))
        return r

    def report(self, *args, success=False, action='inspect'):
        out=self.home/'report'
        self.call(action,'--root',self.root,'--out',out,*args,success=success)
        return json.loads((out/'report.json').read_text())['results']

    def test_routes(self):
        records = {i['target']:i for i in self.report()}
        self.assertEqual(len(records),7)
        self.assertEqual(records['ios']['stack'],'expo')
        self.assertEqual(records['harmony']['stack'],'arkui-page')
        self.assertEqual(records['harmony']['state'],'blocked')
        self.assertEqual(records['android']['skills'][0],'expo-project-structure')
        self.assertEqual(records['linux']['stack'],'tauri')
        self.assertEqual(records['web']['state'],'planned')

    def test_mixed_success_and_digest(self):
        results=self.report('--target','harmony','--target','web', action='build')
        self.assertEqual([r['state'] for r in results],['blocked','built'])
        archive=self.home/'report'/results[1]['file']
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(),results[1]['sha256'])
        with zipfile.ZipFile(archive) as z:
            self.assertEqual(sorted(z.namelist()),['index.html','offline.js'])

    def test_does_not_overwrite(self):
        page=self.root/'web'/'index.html'
        page.write_text('kept')
        self.call('sample','--out',self.root,success=False)
        self.assertEqual(page.read_text(),'kept')

    def test_dirty_directory(self):
        (self.root/'web'/'.env').write_text('private')
        r=self.report('--target','web',action='build')[0]
        self.assertEqual((r['state'],r['file']),('blocked',''))

    @unittest.skipIf(sys.platform=='win32','Windows links may require privileges')
    def test_forbidden_link(self):
        (self.root/'web'/'other.js').symlink_to(self.root/'mobile'/'App.js')
        self.assertEqual(self.report('--target','web',action='build')[0]['state'],'blocked')

    def test_no_implicit_execution(self):
        p=self.root/'android'
        p.mkdir()
        (p/'settings.gradle').touch()
        (p/'gradlew').write_text('echo nope > ran')
        self.assertEqual(self.report('--target','android',action='build')[0]['state'],'blocked')
        self.assertFalse((p/'ran').exists())

    def test_no_default_device(self):
        self.assertEqual(self.report('--target','android','--isolated',action='capture')[0]['state'],'blocked')

    def test_guides(self):
        d=json.loads(self.call('guides').stdout)
        self.assertEqual(len(d),11)
        for entry in d.values():
            self.assertRegex(entry['sha256'],'^[0-9a-f]{64}$')

    def test_guide_integrity(self):
        (self.home/'camerax.md').write_text('modified')
        r=self.call('guide','--sources',self.home,'--name','camerax',success=False)
        self.assertIn('摘要不符',r.stderr)
        self.call('guide','--sources',self.home,'--name','../other',success=False)

    def test_no_dcloud(self):
        (self.root/'package.json').write_text('{"dependencies":{"@dcloudio/uni-app":"*"}}')
        r=self.report('--target','android','--isolated',action='build')[0]
        self.assertEqual((r['stack'],r['state']),('uni-app','blocked'))


if __name__=='__main__':
    unittest.main()
