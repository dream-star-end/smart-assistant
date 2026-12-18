import json
from pathlib import Path
import tempfile
from unittest import TestCase
from unittest.mock import patch

from files import encode,sha,Invalid
import visual


def picture(bad=False,width=96):
    from PIL import Image
    from io import BytesIO
    im=Image.new('RGB',(width,100),(11,96,76))
    if bad:
        im.paste((230,225,210),(15,20,30,36))
    out=BytesIO()
    im.save(out,'PNG')
    return out.getvalue()


class Visual(TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base=Path(tmp.name).resolve()
        self.job=self.base/'job'
        self.src=self.base/'src'
        self.src.mkdir()
        (self.src/'Demo.java').write_text('color=wrong;')
        self.cases=self.base/'cases.json'
        self.region=dict(id='cta',box=[10,10,32,32],maxBps=0,tolerance=20)
        self.cases.write_bytes(encode(dict(schema='clarvy.regions/1',
            referenceSha256=sha(picture()),regions=[self.region])))
        api=patch.object(visual,'artifact',side_effect=lambda apk,app:apk)
        api.start()
        self.addCleanup(api.stop)
        self.ref=self.run_folder('baseline',False,'a'*64)
        self.state=visual.initialize(self.job,self.src,self.cases,self.ref,'a'*64,'org.sample')
        self.r1=self.run_folder('bad1',True)
        self.r2=self.run_folder('bad2',True)
        self.digest=self.state['current']

    def run_folder(self,name,bad,apk='b'*64):
        out=self.base/name
        (out/'lab').mkdir(parents=True)
        raw=picture(bad)
        (out/'lab/foreground.png').write_bytes(raw)
        data=dict(schema='clarvy.pool/1',parallel=1,apkSha256=apk,state='passed',
            elapsedMs=sum(map(ord,name)),results=[dict(slot='lab',state='passed',clean=True,
            captureSha256=sha(raw),kind='android-avd',code='ok',checks=[
                dict(id=k,passed=True) for k in visual.STAGES+['cleanup']])])
        (out/'report.json').write_bytes(encode(data))
        return out

    def test_original_unchanged_fix_only_after_repro(self):
        prop=self.base/'edits.json'
        prop.write_bytes(encode(dict(baseSha256=self.digest,
            edits=[dict(path='Demo.java',before='wrong',after='correct')])))
        with self.assertRaises(Invalid):
            visual.patch(self.job,self.state,prop)
        red=visual.check(self.job,self.state,'b'*64,self.digest,[self.r1,self.r2])
        self.assertEqual(red['stage'],'failed')
        one=red['attempts'][0]['samples'][0]['checks'][0]
        self.assertEqual((one['changed'],one['bounds']),(240,[15,20,30,36]))
        fixed=visual.patch(self.job,red,prop)
        self.assertEqual((self.src/'Demo.java').read_text(),'color=wrong;')
        self.assertEqual((self.job/'candidate-1/Demo.java').read_text(),'color=correct;')
        with self.assertRaises(Invalid):
            visual.check(self.job,fixed,'b'*64,fixed['current'],[self.r1,self.r2])
        green=visual.check(self.job,fixed,'c'*64,fixed['current'],
            [self.run_folder(k,False,'c'*64) for k in ['new1','new2']])
        self.assertEqual(green['stage'],'passed')

    def test_refuse_shared_changed_or_inconsistent_evidence(self):
        for pair in ([self.r1,self.r1],[self.r1,self.ref],[self.r1,self.run_folder('transient',False)]):
            with self.assertRaises(Invalid):
                visual.check(self.job,self.state,'b'*64,self.digest,pair)
        (self.r1/'lab/foreground.png').write_bytes(picture())
        with self.assertRaises(Invalid):
            visual.check(self.job,self.state,'b'*64,self.digest,[self.r1,self.r2])

    def test_frozen_receipt_and_source(self):
        (self.job/'state.json').write_bytes(encode(self.state))
        receipt=sha(encode(self.state))
        self.assertEqual(visual.frozen(self.job,receipt),self.state)
        with self.assertRaises(Invalid):
            visual.frozen(self.job,'a'*64)
        (self.job/'candidate-0/Demo.java').write_text('changed')
        with self.assertRaises(Invalid):
            visual.check(self.job,self.state,'b'*64,self.digest,[self.r1,self.r2])
        (self.job/'regions.json').write_text('{}')
        with self.assertRaises(Invalid):
            visual.frozen(self.job,receipt)

    def test_scope_and_resolution(self):
        for changes in [dict(maxBps=10000),dict(box=[70,70,80,80]),dict(tolerance=True)]:
            with self.assertRaises(Invalid):
                visual.validate_cases(encode(dict(schema='clarvy.regions/1',
                  referenceSha256='a'*64,regions=[dict(self.region,**changes)])),(96,100))
        with self.assertRaises(Invalid):
            visual.compare(visual.image(picture()),visual.image(picture(width=97)),[self.region])

    def test_reject_incomplete_non_kvm_or_unclean(self):
        file=self.r1/'report.json'
        data=json.loads(file.read_bytes())
        for updates in [dict(kind='web'),dict(clean=False),dict(checks=data['results'][0]['checks'][1:])]:
            file.write_bytes(encode(dict(data,results=[dict(data['results'][0],**updates)])))
            with self.assertRaises(Invalid):
                visual.capture(self.r1,'b'*64)
