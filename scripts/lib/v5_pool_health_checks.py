"""Offline only: no journal access, service operation or alert delivery."""
from contextlib import redirect_stderr, redirect_stdout
import importlib.util
from io import StringIO
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('health', Path(__file__).with_name('v5_pool_health.py'))
health = importlib.util.module_from_spec(spec)
spec.loader.exec_module(health)

PREFIX = 'pool_dispatch_v1 profile=client-core route='
FAIL = PREFIX + 'unavailable stage=run reason=unavailable elapsed_ms=55 rc=-'
BUSY = PREFIX + 'unavailable stage=admission reason=busy elapsed_ms=0 rc=-'
PAUSE = PREFIX + 'unavailable stage=admission reason=release_queue elapsed_ms=0 rc=-'
GUEST = PREFIX + 'guest stage=run reason=completed elapsed_ms=1000 rc='


def stats(*lines):
    return health.summarize(enumerate(lines, 1))


class Health(unittest.TestCase):
    def test_small_guests_do_not_mask_large_job_failures(self):
        lines = [s.replace('client-core', 'root-ts') for s in
                 (GUEST + '124', FAIL, BUSY, GUEST + '0', GUEST + '256')]
        report = stats(*lines, GUEST + '0', FAIL.replace('client-core', 'web-ts'),
                       'pool_wait_v1 profile=root-ts pressure=1 wait_ms=1234 acquired=1')
        self.assertEqual(report['large_compiles']['root-ts'],
                         dict(decisions=4, guest=2, passed=1, remote_pct=50.0,
                              admission_denied=1, run_unavailable=1))
        self.assertEqual(report['large_compiles']['web-ts']['remote_pct'], 0)
        self.assertNotIn('client-core', report['large_compiles'])
        self.assertNotIn('web-build', report['large_compiles'])

    def test_queue_records_are_not_dispatches_or_recovery(self):
        wait = 'pool_wait_v1 profile=client-core pressure=1 wait_ms=5024 acquired=1'
        report = stats(FAIL, wait, BUSY.replace('reason=busy', 'reason=queue_timeout'),
                       wait.replace('pressure=1', 'pressure=0').replace('acquired=1', 'acquired=0'))
        self.assertEqual(report['queue'], dict(waited=2, acquired=1, under_pressure=1,
                                              max_wait_ms=5024, timeouts=1))
        self.assertEqual((report['decisions'], report['guest'], report['consecutive_unavailable']),
                         (2, 0, 2))
        self.assertEqual(stats(wait + ' bad')['invalid'], 1)
        cancelled = BUSY.replace('reason=busy', 'reason=cancelled')
        report = stats(FAIL, cancelled, cancelled, cancelled)
        self.assertEqual((report['consecutive_unavailable'], report['cancelled'], report['guest']),
                         (1, 3, 0))

    def test_delivery_vs_compiler_result(self):
        report = stats(FAIL, BUSY, GUEST + '0', GUEST + '75', GUEST + '255', FAIL)
        self.assertEqual(report['guest_rc'], {'0': 1, '75': 1, '255': 1})
        self.assertEqual(report['remote_pct'], 50)
        self.assertEqual(report['unavailable_by_stage'], {'admission': 1, 'run': 2})
        self.assertEqual(report['consecutive_unavailable'], 1)

    def test_invalid_or_missing_decisions_do_not_imply_health_or_leak_fields(self):
        report = stats(FAIL + ' secret', GUEST + '256', GUEST + '-', FAIL.replace('rc=-', 'rc=0'),
                       FAIL.replace('client-core', 'unknown'), BUSY.replace('admission', 'secret'))
        self.assertEqual(report['invalid'], 6)
        self.assertIsNone(report['remote_pct'])
        self.assertNotIn('secret', json.dumps(report))
        self.assertEqual(report['consecutive_unavailable'], 0)

    def test_read_only_journal_contract(self):
        lines = [json.dumps({'MESSAGE': msg, '__REALTIME_TIMESTAMP': str(ts)})
                 for ts, msg in enumerate(['systemd start', FAIL, GUEST + '2'], 1)]
        with patch.object(health.subprocess, 'run') as run, patch.object(health.sys, 'argv', ['health']):
            run.return_value.stdout = '\n'.join(lines).encode()
            with redirect_stdout(StringIO()) as log:
                self.assertEqual(health.main(), 0)
            report = json.loads(log.getvalue())
            self.assertEqual((report['decisions'], report['last_guest_us']), (2, 3))
            run.assert_called_once()
            self.assertIn('24 hours ago', run.call_args.args[0])
            self.assertIn('oc-v5-pool-broker.service', run.call_args.args[0])

    def test_probe_error_is_not_an_empty_healthy_sample(self):
        with patch.object(health.subprocess, 'run', side_effect=subprocess.TimeoutExpired('secret', 10)), \
                patch.object(health.sys, 'argv', ['health', '--notify']), redirect_stderr(StringIO()) as err:
            self.assertEqual(health.main(), 1)
            self.assertNotIn('secret', err.getvalue())

    def test_deduplication_planned_stops_guest_recovery_and_idle_window(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(health, 'enqueue') as send:
            def tick(*lines):
                return health.notify(stats(*lines), 1, Path(tmp))
            self.assertEqual(tick(GUEST + '0'), 'unchanged')
            self.assertEqual(tick(PAUSE, PAUSE, PAUSE), 'unchanged')
            self.assertEqual(tick(FAIL, BUSY, PAUSE), 'unchanged')
            seq = [GUEST + '0', FAIL, BUSY, PAUSE, FAIL]
            self.assertEqual(tick(*seq), 'warning_queued')
            self.assertEqual(tick(*seq), 'unchanged')
            self.assertEqual(tick(*seq, FAIL), 'unchanged')
            self.assertEqual(tick(), 'unchanged')
            self.assertEqual(tick(PAUSE), 'unchanged')
            self.assertEqual(tick(*seq, GUEST + '1'), 'recovery_queued')
            self.assertEqual(tick(*seq, GUEST + '1'), 'unchanged')
            self.assertEqual([call.args[1] for call in send.call_args_list], [False, True])

    def test_realert_needs_new_activity_and_cooldown(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(health, 'enqueue') as send:
            root = Path(tmp)
            health.notify(stats(FAIL, FAIL, FAIL), 1, root)
            health.notify(stats(FAIL, FAIL, FAIL, BUSY), 2, root)
            health.notify(stats(FAIL, FAIL, FAIL), health.COOLDOWN + 1, root)
            self.assertEqual(send.call_count, 1)
            health.notify(stats(FAIL, FAIL, FAIL, BUSY), health.COOLDOWN + 1, root)
            self.assertEqual(send.call_count, 2)

    def test_watch_receipt_required_before_advancing_state(self):
        def fake_watch(args, **kwargs):
            self.assertEqual(args[:3], [health.WATCH, '--event', 'pool_offload'])
            self.assertNotIn('--flush', args)
            self.assertNotIn('client-core', ' '.join(args))
            Path(kwargs['env']['WATCH_LOG']).write_text(receipt)

        with tempfile.TemporaryDirectory() as tmp, patch.object(health.subprocess, 'run', side_effect=fake_watch):
            root = Path(tmp)
            bad = stats(FAIL, BUSY, FAIL)
            receipt = 'time watch-alert WARN lock failed\n'
            with self.assertRaises(RuntimeError):
                health.notify(bad, 10, root)
            self.assertFalse((root / 'incident.json').exists())
            receipt = 'time watch-alert QUEUED id=1234-567-8\n'
            self.assertEqual(health.notify(bad, 11, root), 'warning_queued')


if __name__ == '__main__':
    unittest.main()
