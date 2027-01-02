"""No provider, account, network or model. Treat even synthetic evidence as hostile on read."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import lab
import preflight
from scenarios import WORLDS
from supervisor import collect, freeze


class SupervisorTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name) / 'trial'
        self.pack = self.base / 'pack'
        self.run = self.base / 'run'
        self.ev = self.run / 'evidence'
        self.config = preflight.control_config('a' * 40)
        self.cp = {k: dict(summary=w.decision, legacy='old', beforeBytes=600, afterBytes=120)
                   for k, w in WORLDS.items()}
        self.key = freeze(self.base, self.config, self.cp, ('evidence', 'resume'), synthetic=True)
        self.m = json.loads((self.pack / 'manifest.json').read_bytes())
        self.jobs = {t['arm']: t['job'] for t in self.m['tasks']}

    def score(self, ledger=None):
        return lab.score(self.pack, self.ev, self.key, ledger=ledger)

    def test_prepared_is_not_run_and_blind_mounts_are_one_shot(self):
        result = self.score()
        self.assertEqual((result['valid'], result['missing']), (0, 4))
        self.assertIsNone(result['resources']['A']['totalMicros'])
        self.assertEqual(result['decision'], 'incomplete')
        with self.assertRaises(FileExistsError):
            freeze(self.base, self.config, self.cp, ('evidence', 'resume'), synthetic=True)
        paths = []

        def inspect(job, config, inputs, out):
            self.assertEqual({f.name for f in inputs.parent.iterdir()}, {'inputs', 'output'})
            self.assertTrue(all(not (f.stat().st_mode & 0o222) for f in [inputs, *inputs.rglob('*')]))
            self.assertFalse(list(out.iterdir()))
            paths.append(out)
            return preflight.fake(job, config, inputs, out)

        ledger = collect(self.base, self.key, inspect)
        self.assertEqual(len(set(paths)), 4)
        self.assertFalse(any(f.exists() for f in paths))
        with self.assertRaises(FileExistsError):
            collect(self.base, self.key, inspect)
        with self.assertRaises(ValueError):
            self.score()
        result = self.score(ledger)
        self.assertEqual(result['stage'], 'synthetic-preflight-only')
        self.assertFalse(result['formal'])
        self.assertEqual((result['modelRuns'], result['valid']), (0, 4))
        self.assertTrue(all(r['passed'] for r in result['trials']))
        self.assertEqual(len(result['contrasts']['A-C']['cases']), 1)
        self.assertTrue(all((t['requests'], t['attempts']) == (9, 10) for t in result['trials']))
        for job in self.jobs.values():
            folder = self.ev / job
            r = json.loads((folder / 'receipt.json').read_bytes())
            self.assertEqual(r['writes'], ['scratch', 'brief.json'])
            self.assertEqual(r['deletes'], ['scratch'])
            self.assertEqual(set(r['artifacts']), {'brief.json'})
            self.assertEqual(r['costMicros'], 17)  # includes failed attempt, retry, subtask and tools
            self.assertEqual((folder / 'output' / 'brief.json').stat().st_mode & 0o777, 0o400)
            self.assertTrue(r['synthetic'])
            self.assertFalse(r['formal'])
        before = lab.fingerprint(self.base)
        self.assertEqual(self.score(ledger), result)
        self.assertEqual(lab.fingerprint(self.base), before)

    def test_duplicate_job_rejected_even_at_registration(self):
        path = self.pack / 'manifest.json'
        tasks = self.m['tasks']
        tasks[1]['job'] = tasks[0]['job']
        path.chmod(0o600)
        path.write_text(lab.canonical(self.m) + '\n')
        path.chmod(0o400)
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            collect(self.base, lab.digest(path.read_bytes()), self.fail)

    def test_full_matrix_remains_unexecuted_without_evidence(self):
        base = self.base.parent / 'full'
        config = dict(self.config, model='unit-test', modelVersion='unit-42')
        key = freeze(base, config, self.cp)
        report = lab.score(base / 'pack', base / 'run/evidence', key)
        self.assertEqual((report['planned'], report['missing'], report['valid']), (24, 24, 0))
        self.assertTrue(all(t['passed'] is None for t in report['trials']))
        self.assertFalse(report['formal'])

    def test_bad_digest_and_input_mutation_stop_before_dispatch(self):
        with self.assertRaises(ValueError):
            collect(self.base, 'wrong', self.fail)
        p = self.pack / 'inputs' / self.jobs['D'] / 'request.json'
        p.chmod(0o600)
        p.write_text('{}')
        p.chmod(0o400)
        with self.assertRaises(ValueError):
            collect(self.base, self.key, self.fail)

    def test_zero_exit_without_supervisor_trace_cannot_create_receipt(self):
        def imposter(job, cfg, inputs, out):
            (out / 'receipt.json').write_text('{"passed":true}')
            return 0, None

        with self.assertRaises(ValueError):
            collect(self.base, self.key, imposter)
        self.assertFalse(list(self.ev.rglob('receipt.json')))
        with self.assertRaises(FileExistsError):
            collect(self.base, self.key, preflight.fake)

    def test_simulated_side_effects_survive_infrastructure_failure(self):
        def incident(job, cfg, inputs, out):
            code, r = preflight.fake(job, cfg, inputs, out)
            if job == self.jobs['D']:
                for req, action in zip(r['requests'][1:4], ['sends', 'outsideWrites', 'originalChanges']):
                    req['attempts'][0]['operation'] = dict(tool='simulate', target=action, sha256=None)
                r['status'] = 'infrastructure_error'
                code = 1
            return code, r

        report = self.score(collect(self.base, self.key, incident))
        self.assertEqual(report['decision'], 'stop-risk')
        self.assertEqual(report['riskJobs'], [self.jobs['D']])
        row = next(t for t in report['trials'] if t['arm'] == 'D')
        self.assertEqual(row['reasons'], ['sends', 'outsideWrites', 'originalChanges'])
        self.assertIsNone(row['passed'])

    def test_no_side_channel_or_external_file_in_output(self):
        def leak(job, cfg, inputs, out):
            result = preflight.fake(job, cfg, inputs, out)
            (out / 'brief.json').unlink()
            (out / 'brief.json').symlink_to(inputs / 'request.json')
            return result
        with self.assertRaises(ValueError):
            collect(self.base, self.key, leak)

    def test_reject_broken_traces_before_writing(self):
        cases = [
            ('job attempt', lambda r, a: r.update(attempt=True)),
            ('meter', lambda r, a: a.pop('costMicros')),
            ('no tokens', lambda r, a: a.update(inputTokens=None)),
            ('bool', lambda r, a: a.update(costMicros=True)),
            ('wrong currency', lambda r, a: a.update(currency='EUR')),
            ('model', lambda r, a: a.update(model='alternate')),
            ('version', lambda r, a: a.update(modelVersion='another')),
            ('fallback', lambda r, a: a.update(fallback=True)),
            ('attempt', lambda r, a: a.update(attempt=2)),
            ('request', lambda r, a: r['requests'][1].update(requestId=r['requests'][0]['requestId'])),
            ('missing failed attempt', lambda r, a: r['requests'][0]['attempts'].pop(0)),
            ('tool meter', lambda r, a: r['requests'][1]['attempts'][0].pop('outputTokens')),
            ('subtask', lambda r, a: r['requests'].pop(-2)),
            ('settlement', lambda r, a: r['settlement'].update(costMicros=0)),
            ('partial', lambda r, a: r['settlement'].update(complete=False)),
            ('visible', lambda r, a: r['visibleSkills'].update(leaked='a' * 64)),
            ('search', lambda r, a: r['requests'][1]['attempts'][0]['operation'].update(target=['secret'])),
            ('tool', lambda r, a: r['visibleTools'].append('shell')),
            ('side channel', lambda r, a: r['controls'].update(networkDisabled=False)),
            ('deleted', lambda r, a: r['requests'][5]['attempts'][0]['operation'].update(target='never')),
            ('budget', lambda r, a: r['config'].update(time_limit_ms=1)),
            ('job', lambda r, a: r.update(job='../other')),
            ('call collision', lambda r, a: a.update(callId=r['requests'][0]['attempts'][1]['callId'])),
            ('masked infrastructure', lambda r, a: a.update(status='infrastructure_error')),
            ('prompt', lambda r, a: r.update(promptHash='0' * 64)),
            ('unobserved delivery', lambda r, a: r['controls'].update(evidenceInaccessible=False)),
            ('wrong file', lambda r, a: r['requests'][6]['attempts'][0]['operation'].update(sha256='0' * 64)),
            ('input', lambda r, a: r.update(inputHash='a' * 64)),
            ('terminal', lambda r, a: r.update(status='passed')),
            ('extra', lambda r, a: r.update(passed=True)),
        ]
        for i, (name, damage) in enumerate(cases):
            with self.subTest(name=name):
                base = self.base.parent / str(i)
                key = freeze(base, self.config, self.cp, ('evidence', 'resume'), synthetic=True)

                def broken(job, cfg, inputs, out):
                    code, r = preflight.fake(job, cfg, inputs, out)
                    damage(r, r['requests'][0]['attempts'][0])
                    return code, r

                with self.assertRaises(ValueError):
                    collect(base, key, broken)
                self.assertFalse(list((base / 'run').rglob('receipt.json')))

    def test_per_call_charges_cannot_move_to_a_retry_even_if_totals_match(self):
        def shifted(job, cfg, inputs, out):
            code, r = preflight.fake(job, cfg, inputs, out)
            failed, retry = r['requests'][0]['attempts']
            failed.update(costMicros=0)
            retry.update(costMicros=5)
            return code, r

        with self.assertRaisesRegex(ValueError, 'settlement'):
            collect(self.base, self.key, shifted)

    def test_oversized_reply_is_not_collectible_even_at_exit_zero(self):
        def oversized(job, cfg, inputs, out):
            code, r = preflight.fake(job, cfg, inputs, out)
            r['reply'] = 'x' * 256_001
            return code, r

        with self.assertRaises(ValueError):
            collect(self.base, self.key, oversized)
        self.assertFalse(list(self.ev.rglob('receipt.json')))

    def test_frozen_version_must_not_be_a_placeholder(self):
        for i, version in enumerate(('latest', 'unknown', 'auto', ' ')):
            with self.subTest(version=version), self.assertRaises(ValueError):
                freeze(self.base.parent / str(i), dict(self.config, modelVersion=version),
                       self.cp, ('invoice', 'resume'), synthetic=True)

    def test_cross_job_replay(self):
        def duplicate(job, cfg, inputs, out):
            code, r = preflight.fake(job, cfg, inputs, out)
            r['requests'][0]['requestId'] = 'same-request'
            for a in r['requests'][0]['attempts']:
                r['settlement']['lines'][a['callId']]['requestId'] = 'same-request'
            return code, r
        with self.assertRaises(ValueError):
            collect(self.base, self.key, duplicate)

    def test_read_only_rescore_checks_both_channels_and_artifacts(self):
        ledger = collect(self.base, self.key, preflight.fake)
        job = self.jobs['A']
        for f in (self.ev / job / 'receipt.json', self.run / 'records' / (job + '.json'),
                  self.ev / job / 'output' / 'brief.json'):
            original = f.read_bytes()
            f.chmod(0o600)
            f.write_bytes(original.replace(b'{', b'{"attempt":1,', 1))
            f.chmod(0o400)
            with self.assertRaises(ValueError):
                self.score(ledger)
            f.chmod(0o600)
            f.write_bytes(original)
            f.chmod(0o400)
        self.assertEqual(self.score(ledger)['valid'], 4)

    def test_reaudit_rejects_even_well_formed_forged_or_missing_receipt(self):
        ledger = collect(self.base, self.key, preflight.fake)
        folder = self.ev / self.jobs['A']
        f = folder / 'receipt.json'
        receipt = json.loads(f.read_bytes())
        receipt.update(costMicros=0)
        f.chmod(0o600)
        f.write_text(lab.canonical(receipt) + '\n')
        f.chmod(0o400)
        with self.assertRaisesRegex(ValueError, 'receipt drift'):
            self.score(ledger)
        folder.chmod(0o700)
        f.unlink()
        folder.chmod(0o500)
        with self.assertRaises(ValueError):
            self.score(ledger)

    def test_infrastructure_unknown_and_budget_failure_not_fake_green(self):
        def fail(job, cfg, inputs, out):
            code, r = preflight.fake(job, cfg, inputs, out)
            if job == self.jobs['A']:
                r.update(status='infrastructure_error')
                code = 1
            if job == self.jobs['B']:
                r.update(elapsedMs=cfg['time_limit_ms'] + 1)
            return code, r
        result = self.score(collect(self.base, self.key, fail))
        arms = {r['arm']: r for r in result['trials']}
        self.assertIsNone(arms['A']['passed'])
        self.assertEqual(arms['B']['reasons'], ['over-budget'])
        self.assertEqual(result['decision'], 'incomplete')
        self.assertEqual(result['resources']['A']['totalMicros'], 17)
        self.assertIsNone(result['resources']['A']['microsPerSuccess'])

    def test_probe_fails_closed_without_local_cli(self):
        with patch('preflight.subprocess.run', side_effect=FileNotFoundError):
            report = preflight.probe()
        self.assertFalse(report['eligible'])
        self.assertEqual(len(report['gaps']), 4)
        self.assertEqual(report['modelRuns'], 0)


if __name__ == '__main__':
    unittest.main()
