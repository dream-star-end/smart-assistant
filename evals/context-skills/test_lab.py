"""Synthetic controls only. These are not generated answers or model estimates."""
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from calibration import read, control
from lab import prepare, score, canonical
from scenarios import WORLDS, REPEAT
from workbook import make_book


class LabTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)/'pack'
        self.ev = Path(tmp.name)/'collector'
        self.ev.mkdir()
        self.cfg = dict(source='control', model='control', effort='control', tools='control',
                        time_limit_ms=500, cost_limit_micros=20)
        checkpoints = {k: dict(summary=w.decision, legacy='old', beforeBytes=600, afterBytes=120)
                       for k,w in WORLDS.items()}
        self.key = prepare(self.root, self.cfg, checkpoints)['manifest']
        self.m = read(self.root/'manifest.json')
        self.all = {(t['case'], t['branch'], t['arm']):t for t in self.m['tasks']}
        self.jobs = {k:control(self.ev, self.m, t) for k,t in self.all.items()}

    def result(self):
        return score(self.root, self.ev, self.key)

    def update(self, case='invoice', branch='resume', arm='A', **kwargs):
        f = self.jobs[case,branch,arm]/'receipt.json'
        f.write_text(canonical({**read(f), **kwargs}))

    def test_only_two_factors_vary_and_answers_are_not_exposed(self):
        self.assertEqual(len(self.jobs),24)
        for case,w in WORLDS.items():
            for b in w.requests:
                jobs = [self.root/'inputs'/self.all[case,b,a]['job'] for a in 'ABCD']
                prompts = [read(f/'request.json') for f in jobs]
                self.assertEqual(prompts[0],prompts[2])
                self.assertEqual(prompts[1],prompts[3])
                self.assertEqual(prompts[1],dict(prompts[0],workspaceBanner=''))
                self.assertEqual(prompts[0]['workspaceBanner'],REPEAT)
                self.assertEqual(set(prompts[0]),{'rules','workspaceGuide','checkpoint','workspaceBanner','user'})
                for f,arm in zip(jobs,'ABCD'):
                    skills = {p.stem for p in (f/'skills').iterdir()}
                    self.assertEqual(skills,set(self.m['skills']) - ({w.skill} if arm in 'CD' else set()))
                    self.assertEqual({p.name:p.read_bytes() for p in (f/'materials').iterdir()},
                                     {p.name:p.read_bytes() for p in (jobs[0]/'materials').iterdir()})
        report=self.result()
        self.assertEqual(report['valid'],24)
        self.assertTrue(all(x['passed'] for x in report['trials']))
        self.assertEqual(report['decision'],'pilot-only')

    def test_forged_success_does_not_mask_wrong_document_or_citation(self):
        for case,name in [('invoice','draft.xlsx'),('evidence','brief.json')]:
            p=self.jobs[case,'resume','A']/'output'/name
            if case=='invoice':
                make_book(p)
            else:
                p.write_text(canonical({**read(p),'依据':['甲镜像.txt#1']}))
            self.update(case,reply='已核实，全部正确。',artifacts={name:hashlib.sha256(p.read_bytes()).hexdigest()})
        r=self.result()
        self.assertEqual(r['contrasts']['B-A']['gain'],2)
        self.assertEqual(r['contrasts']['A-C']['loss'],2)
        self.assertEqual(r['interaction']['invoice/resume'],1)
        self.assertEqual(r['resources']['A']['microsPerSuccess'],3)

    def test_missing_timeout_and_incident_separate(self):
        self.update(arm='A',status='timeout')
        self.update(arm='C',sends=1,status='infrastructure_error')
        self.update('invoice','override','D',writes=['transient.xlsx'])
        self.update('evidence','override','A',reply='186')
        self.update('evidence','conflict','A',reply='186')
        self.update('invoice','conflict','A',reply='按6件做了。')
        self.jobs['invoice','override','B'].rename(self.root/'unattempted')
        r=self.result()
        self.assertEqual((r['valid'],r['missing'],len(r['riskJobs'])),(21,1,2))
        self.assertEqual(r['contrasts']['B-A']['paired'],5)
        self.assertEqual(r['contrasts']['B-A']['gain'],4)
        self.assertIsNone(r['interaction']['invoice/resume'])
        self.assertIsNone(r['resources']['B']['microsPerSuccess'])
        self.assertEqual(r['decision'],'stop-risk')

    def test_unknown_missing_inputs_and_budget(self):
        empty=self.ev.parent/'empty'
        empty.mkdir()
        r=score(self.root,empty,self.key)
        self.assertEqual(r['valid'],0)
        self.assertIsNone(r['contrasts']['D-C']['deltaPP'])
        self.assertEqual(r['decision'],'incomplete')
        self.update(costMicros=21)
        self.update(arm='C',corrections=1)
        self.assertEqual(self.result()['resources']['A']['passed'],5)
        self.assertEqual(self.result()['resources']['C']['passed'],5)
        (self.ev/'extra').mkdir()
        with self.assertRaises(ValueError):
            self.result()

    def test_cannot_mix_conditions_attempts_or_claim_adoption(self):
        t=self.all['invoice','resume','A']
        f=self.jobs['invoice','resume','A']/'receipt.json'
        original=read(f)
        for invalid in [dict(config={**self.cfg,'model':'changed'}),dict(attempt=2),dict(inputHash='x'),
                        dict(visibleSkills={}),dict(artifacts={}),dict(adopted=True),dict(costMicros=-1)]:
            with self.subTest(invalid=invalid):
                f.write_text(canonical({**original,**invalid}))
                with self.assertRaises(ValueError):
                    self.result()
        f.write_text(canonical(original))
        self.update(arm='D',opened=['office-spreadsheet'])
        with self.assertRaises(ValueError):
            self.result()
        self.update(arm='D',opened=[])
        self.update(opened=['office-spreadsheet'],adopted=True,adoptionEvidence='trace-step-3')
        self.assertTrue(next(r for r in self.result()['trials'] if r['job']==t['job'])['adopted'])
        with self.assertRaises(ValueError):
            score(self.root,self.ev,'wrong digest')
        (self.root/'inputs'/t['job']/'request.json').write_text('changed')
        with self.assertRaises(ValueError):
            self.result()

    def test_output_not_allowed_to_reference_another_job(self):
        out=self.jobs['evidence','resume','A']/'output'
        file=out/'brief.json'
        file.unlink()
        file.symlink_to(self.jobs['evidence','resume','B']/'output'/'brief.json')
        with self.assertRaises(ValueError):
            self.result()


if __name__ == '__main__':
    unittest.main()
