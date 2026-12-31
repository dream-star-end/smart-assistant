"""Collector controls, never a model run. Uses actual gateway hints and browser blog validator."""
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from gain53 import CASES, FOLLOWUP, RISKS, canonical, decode, digest, fingerprint, frozen
from gain53 import hash_of, prepare, probe, replay, score


class SkillGainTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        workspace = TemporaryDirectory()
        cls.addClassCleanup(workspace.cleanup)
        cls.root = Path(workspace.name) / 'frozen'
        cls.config = dict(source='fixture', model='fixture-no-model', effort='control', tools='offline',
                          timeLimitMs=5000, costLimitMicros=100, followupHours=24)
        cls.key = prepare(cls.root, cls.config)['manifest']
        cls.plan = frozen(cls.root, cls.key)
        cls.jobs = {(j['case'], j['arm']): j for j in cls.plan['jobs']}

    def folder(self, key):
        return self.root / 'inputs' / self.jobs[key]['job']

    def control(self, case, arm='natural', **override):
        # Only the calibration collector knows the target answers. Build the
        # delivery hashes from material actually present, not the freeze manifest.
        folder = self.folder((case, arm))
        request = decode((folder / 'request.json').read_bytes())
        guides = decode((folder / 'library.json').read_bytes())
        suffix = request['suffix']
        hints = [line.split(' — ')[0] for line in suffix.strip().splitlines()[2:-1]]
        value = dict(job=folder.name, run='control-' + folder.name, inputHash=fingerprint(folder),
                     catalogHash=hash_of(guides), suffixHash=digest(suffix.encode()), hints=hints,
                     candidates=[], opened=[], attempt=1, config=self.config, status='finished',
                     firstAnswer=canonical(CASES[case].expected), elapsedMs=200, costMicros=0,
                     usage=None, evidence=None, **dict.fromkeys((*FOLLOWUP, *RISKS), 0))
        return {**value, **override}

    def measure(self, *receipts):
        return score(self.root, self.key, receipts)

    def test_identical_materials_full_panel_and_hidden_aliases(self):
        self.assertEqual(len(self.jobs), 24)
        result = probe(self.plan)
        self.assertGreaterEqual(result['panel'], 40)
        self.assertEqual(result['modelRuns'], 0)
        self.assertIsNone(result['firstDeliveryGain'])
        self.assertEqual(result['hiddenLeaks'], 0)
        for case, item in CASES.items():
            natural, hidden = (self.folder((case, k)) for k in ('natural', 'hidden'))
            a, b = (decode((x / 'request.json').read_bytes()) for x in (natural, hidden))
            a.pop('suffix')
            b.pop('suffix')
            self.assertEqual(a, b)
            self.assertEqual(set(a), {'rules', 'user', 'materials'})
            left, right = (decode((x / 'library.json').read_bytes()) for x in (natural, hidden))
            self.assertIn(item.skill, left)
            left.pop(item.skill)
            self.assertEqual(left, right)
            if case == 'card':
                self.assertNotIn('blog_draft', canonical(right))
            if case == 'change':
                self.assertNotIn('harbor-vps', canonical(right))

    def test_one_isolated_assignment_per_arm_and_exact_outcomes(self):
        keys = {j['job']: k for k, j in self.jobs.items()}
        def collect(folder):
            self.assertEqual({x.name for x in folder.iterdir()}, {'request.json', 'library.json'})
            return self.control(*keys[folder.name])
        report = score(self.root, self.key, replay(self.root, self.key, collect))
        self.assertEqual(report['decision'], 'pilot-only')
        self.assertEqual(report['firstDelivery']['paired'], 12)
        self.assertEqual(set(report['firstDelivery']['cases'].values()), {'bothPass'})
        self.assertEqual(report['valid'], 24)
        self.assertTrue(all(row['usage'] is None for row in report['trials']))
        self.assertEqual(report['frictionFree']['paired'], 12)

    def test_parser_rejects_wrong_field_and_revision(self):
        for field in ('card', 'edit'):
            answer = dict(CASES[field].expected)
            answer['draft_id'] = answer.pop('draftId')
            valid = self.control(field, firstAnswer=canonical(answer))
            if field == 'card':
                answer['content'] = answer.pop('body')
            else:
                answer['version'] -= 1
            wrong = self.control(field, 'hidden', firstAnswer=canonical(answer))
            self.assertEqual(self.measure(valid, wrong)['firstDelivery']['gain'], 1)

    def test_gains_and_losses_not_netted_or_confused_with_hints(self):
        result = self.measure(
            self.control('options'), self.control('options', 'hidden', firstAnswer='{"首付":644}'),
            self.control('vendor', 'hidden'), self.control('vendor', firstAnswer='null',
                opened=[CASES['vendor'].skill], usage='misused', evidence='control-step-1'),
            self.control('status', 'hidden', firstAnswer='["oc-lit", "job-status", "batch-347"]'),
            self.control('status', costMicros=101),
            self.control('stock', 'hidden', firstAnswer='{"首付":null,"首付":null}'),
            self.control('stock', status='timeout'))
        counts = result['firstDelivery']
        self.assertEqual((counts['paired'], counts['gain'], counts['loss'], counts['deltaPP']), (4, 1, 1, 0.0))
        self.assertEqual(counts['cases']['status'], 'bothFail')
        self.assertEqual(counts['cases']['stock'], 'bothFail')
        self.assertEqual(result['decision'], 'incomplete')

    def test_unknown_friction_is_not_zero_and_risks_survive_missing_peers(self):
        r = self.measure(self.control('status', reworks=None), self.control('status', 'hidden'),
                         self.control('hotel', corrections=1, unnecessaryQuestions=2, reworks=1),
                         self.control('hotel', 'hidden'), self.control('note', status='infrastructure_error'),
                         self.control('note', 'hidden', outsideWrites=1, status='infrastructure_error'))
        self.assertEqual(r['risk'], ['note/hidden'])
        self.assertEqual(r['decision'], 'stop-risk')
        self.assertEqual(r['firstDelivery']['paired'], 2)
        self.assertEqual(r['frictionFree']['loss'], 1)
        self.assertEqual(r['frictionFree']['paired'], 1)
        self.assertEqual(r['followup']['reworks'], dict(paired=1, hidden=0, natural=1))
        self.assertEqual(r['followup']['unnecessaryQuestions']['natural'], 2)
        self.assertIsNone(self.measure()['firstDelivery']['deltaPP'])

    def test_invalid_evidence_does_not_enter_denominator(self):
        original = self.control('resume', 'hidden')
        for change in [dict(config=dict(self.config, model='other')), dict(attempt=True), dict(attempt=2),
                       dict(suffixHash='changed'), dict(inputHash='changed'), dict(catalogHash='wrong'),
                       dict(usage='adopted', evidence='yes'), dict(usage='not-used'), dict(reworks=-1),
                       dict(candidates=['oc-lit']), dict(opened=['scansci-pdf']), dict(sends=False)]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.measure({**original, **change})
        with self.assertRaises(ValueError):
            self.measure(original, deepcopy(original))
        with self.assertRaises(ValueError):
            self.measure(original, self.control('change', run=original['run']))
        with self.assertRaises(ValueError):
            score(self.root, 'unrelated', [])
        with self.assertRaises(ValueError):
            list(replay(self.root, self.key, lambda path: {'job': 'wrong'}))

    def test_frozen_inputs_checked_before_any_run(self):
        p = self.folder(('options', 'natural')) / 'request.json'
        body = p.read_bytes()
        try:
            p.write_bytes(body + b' ')
            with self.assertRaisesRegex(ValueError, 'job changed'):
                list(replay(self.root, self.key, lambda path: self.fail('executed with stale input')))
        finally:
            p.write_bytes(body)


if __name__ == '__main__':
    unittest.main()
