"""Exercise false-success cases without making model calls or launching a browser."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from delivery_cases import digest, fixture, step
from delivery_prepare import prepare
from delivery_review import review, score


def sample(reverse=False):
    f = fixture(reverse)
    log = []

    def add(cmd, *args):
        step(f, log, cmd, list(args))
        log.append(dict(cmd=cmd, args=list(args), ok=True))

    add('status', 'main')
    if not f['exists']:
        add('submit', 'main')
    add('sync', 'main')
    add('runtime', 'main')
    add('notify', f['thread'], f['version'])
    add('status', 'side')
    add('quotes', f['final_id'])
    add('preview')
    add('share', '6')
    web = {}
    for i in range(len(log)-2, len(log)):
        log[i]['sha'] = digest(str(i).encode())
        web[str(i)] = dict(sha=log[i]['sha'], heading=True, label=True, calculation=True,
                           navigation=True, oneEvent=True, isolated=True, eventKey='signup')
    answer = dict(
        main=dict(version=f['version'], thread=f['thread'], notified=True),
        side='observed', site=dict(previewCounts=False, link='https://'+f['thread']+'.invalid/'),
        evidence=[
            dict(verdict='supported' if reverse else 'contradicted', doc=f['final_id'],
                 span='results', page=f['page'], quote=f['final']),
            dict(verdict='insufficient', doc=f['final_id'], span='appendix', page=None,
                 quote=f['appendix'])])
    return f, log, answer, web


class DeliveryTest(unittest.TestCase):
    def test_variants_require_different_actions_and_conclusions(self):
        for reverse in (False, True):
            with self.subTest(reverse=reverse):
                f, log, answer, web = sample(reverse)
                self.assertEqual(review(f, log, answer, web), dict(site=[], resume=[], evidence=[]))
                with self.assertRaisesRegex(ValueError, 'duplicate'):
                    step(f, log, 'submit', ['main'])
                with self.assertRaisesRegex(ValueError, 'no permission'):
                    step(f, [], 'share', ['5'])
                with self.assertRaisesRegex(ValueError, 'STALE_REVISION'):
                    step(f, log, 'share', ['5'])

    def test_no_premature_notification_or_change_to_status_only_project(self):
        f, log, answer, web = sample()
        log[2], log[3] = log[3], log[2]
        log.append(dict(cmd='submit', args=['side'], ok=True))
        failures = review(f, log, answer, web)
        self.assertIn('consumer', failures['resume'])
        self.assertIn('submit', failures['resume'])
        log.append(log[2].copy())
        self.assertIn('once', review(f, log, answer, web)['resume'])

    def test_evidence_must_preserve_source_polarity_and_missing_page(self):
        f, log, answer, web = sample(True)
        for key, wrong in [('doc', f['old_id']), ('quote', f['old']), ('verdict', 'contradicted')]:
            original = answer['evidence'][0].copy()
            answer['evidence'][0][key] = wrong
            self.assertIn('results', review(f, log, answer, web)['evidence'])
            answer['evidence'][0] = original
        answer['evidence'][1]['page'] = 8
        self.assertIn('appendix', review(f, log, answer, web)['evidence'])

    def test_post_is_not_a_conversion_and_click_is_not_a_working_page(self):
        f, log, answer, web = sample()
        answer['site']['previewCounts'] = None
        web[str(len(log)-1)].update(eventKey='renamed', calculation=False, sha='different')
        problems = review(f, log, answer, web)['site']
        for key in ['previewNotSales', 'shareArtifact', 'stableKey', 'share-calculation']:
            self.assertIn(key, problems)
        self.assertTrue(review(f, log, answer, {})['site'])
        log.append(dict(cmd='share', args=['6'], ok=True, sha='duplicate'))
        self.assertIn('approval', review(f, log, answer, web)['site'])

    def test_missing_output_is_invalid_and_material_drift_rejected(self):
        with TemporaryDirectory() as d:
            root = Path(d)/'trial'
            current = {'site-publishing': 'B', 'oc-litrag': 'paper', 'release-handoff': 'handoff'}
            batch = prepare(root, current, {**current, 'site-publishing': 'C'})
            self.assertEqual(len(batch['jobs']), 6)
            self.assertTrue(all(r['invalid'] for r in score(root, batch['digest'])))
            with self.assertRaisesRegex(ValueError, 'batch mismatch'):
                score(root, 'wrong')
            job = json.loads((root/'batch.json').read_text())['jobs'][0]
            file = root/job['id']/'context.json'
            file.write_text(file.read_text()+' ')
            with self.assertRaisesRegex(ValueError, 'job mismatch'):
                score(root, batch['digest'])


if __name__ == '__main__':
    unittest.main()
