#!/usr/bin/env python3
"""Small artifacts, real local git+flock, production prepare/flip functions.
No production DB, service, release directory, lock or network access.
"""
import ctypes
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/lib'))
from deploySelfhostSource import read_deploy_selfhost_source
from masterReleaseLibSource import read_master_release_lib_source
DEPLOY = read_deploy_selfhost_source(ROOT)
LIB = ROOT / 'scripts/lib/v5-selfhost-prepare.sh'


def fn(name):
    return re.search(r'^' + name + r'\(\) \{.*?^\}', DEPLOY, re.M | re.S)[0]


class Prepared(unittest.TestCase):
    def setUp(self):
        # Production receipts deliberately reject /tmp's world-writable ancestor.
        self.tmp = tempfile.TemporaryDirectory(prefix='p4-test-', dir='/root')
        self.addCleanup(self.tmp.cleanup)
        self.t = Path(self.tmp.name)
        self.repo = self.t / 'repo'
        self.env = {'PATH': os.environ['PATH'], 'HOME': str(self.t), 'LC_ALL': 'C.UTF-8',
                    'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null'}
        self.run_cmd('git', 'init', '-q', '-b', 'feat/v5-selfhost', str(self.repo))
        self.git('config', 'user.name', 'p4-test')
        self.git('config', 'user.email', 'p4@example.invalid')
        (self.repo / 'source').write_text('A')
        self.git('add', '.')
        self.git('commit', '-qm', 'A')
        self.sha = self.git('rev-parse', 'HEAD')
        self.run_cmd('git', 'init', '-q', '--bare', str(self.t / 'origin'))
        self.git('remote', 'add', 'origin', str(self.t / 'origin'))
        self.git('push', '-q', 'origin', 'HEAD')
        for d in ('master', 'runtime', 'platform/bundles', 'run'):
            (self.t / d).mkdir(parents=True, exist_ok=True)
        self.script = '\n'.join([
            'set -Eeuo pipefail', f'T={str(self.t)!r}', f'REPO_ROOT={str(self.repo)!r}',
            f'SCRIPT_DIR={str(ROOT / "scripts")!r}', f'SHA={self.sha}',
            'OC_V5_SELFHOST_PREPARED_ROOT="$T/prepared"; OC_V5_SELFHOST_PREPARE_LOCK="$T/run/prepare.lock"',
            f'source {str(LIB)!r}',
            'source "$SCRIPT_DIR/lib/v5-selfhost-prewarm.sh"',
            'OC_HOST_GATE_SLOTS_DIR="$T/slots"; OC_V5_PREWARM_PRESSURE_DIR="$T/psi"',
            'mkdir -p "$T/slots" "$T/psi"',
            'echo "full avg10=0.00 avg60=0.00 avg300=0.00 total=0" >"$T/psi/io"',
            'cp "$T/psi/io" "$T/psi/memory"',
            'SELFHOST_DEPLOY_LOCK_DIR="$T/run"; SELFHOST_DEPLOY_LOCK="$T/run/deploy.lock"',
            'MASTER_GATE_LOADAVG="$T/loadavg"; echo "1.00 0 0 1/1 1" >"$MASTER_GATE_LOADAVG"',
            'MASTER_GATE_PROC_ROOT="$T/proc"; mkdir -p "$MASTER_GATE_PROC_ROOT"',
            'SELFHOST_DEPLOY_LOCK_WAIT=5; SELFHOST_DEPLOY_LOCK_POLL=1',
            'SELFHOST_DEPLOY_LOCK_HOLDER=""; SELFHOST_DEPLOY_LOCK_HOLDER_OWNED=0',
            'MASTER_RELEASES_ROOT="$T/master"; OC_HOTCFG_RELEASES_ROOT="$T/runtime"; OC_HOTCFG_PLATFORM_ROOT="$T/platform"',
            'RUNTIME_IMAGE=test:image; OC_BUN_BIN=true; DRY=0; PLATFORM_FROM_HEAD=1',
            'log() { echo "$*"; }; die() { echo "$*" >&2; exit 73; }',
            fn('source_commit'), fn('selfhost_lock_py'), fn('proc_starttime_of'),
            fn('acquire_selfhost_deploy_lock'), fn('selfhost_lock_holder_info'),
            'release_policy_mutation_barrier() { :; }; selfhost_backup_lock_holder() { return 1; }',
            'prewarm_quiesce() { ! flock -n "$SELFHOST_DEPLOY_LOCK" true || die quiesce-without-deploy-lock; [[ "${FAIL_QUIESCE:-0}" == 0 ]]; }',
            'master_web_dist_key() { echo web-inputs; }',
            'selfhost_release_preflight() { [[ "${LOW_SPACE:-0}" == 0 ]] || die low-build-space; }',
            'docker() { printf "sha256:%064d\\n" 1; }',
            'fixture_wait() {',
            '  local attempt; for ((attempt=0; attempt<500; attempt++)); do',
            '    [[ ! -e "$1" ]] || return 0; sleep .01',
            '  done; die "fixture event timeout: $1"',
            '}',
            # Isolate expensive builders, but exercise actual orchestration and receipt IO.
            'build_master_release() {',
            '  flock -n "$SELFHOST_DEPLOY_LOCK" true && echo deploy-free >>"$T/events" || echo deploy-busy >>"$T/events"',
            '  echo build >>"$T/events"; echo master >>"$T/gates"',
            '  [[ "${FAIL_BUILD:-0}" == 0 ]] || die master-gate-failed',
            '  if [[ -n "${BUILD_BLOCK:-}" ]]; then touch "$T/build-ready"; fixture_wait "$BUILD_BLOCK"; fi',
            '  BUILT_MASTER_RELEASE="$MASTER_RELEASES_ROOT/rel-test"; mkdir -p "$BUILT_MASTER_RELEASE"',
            '  printf \'{"sourceCommit":"%s"}\\n\' "$1" >"$BUILT_MASTER_RELEASE/.complete"',
            '}',
            'build_runtime_release() {',
            '  echo runtime >>"$T/gates"; [[ "${FAIL_RUNTIME:-0}" == 0 ]] || die runtime-gate-failed',
            '  BUILT_RUNTIME_RELEASE="$OC_HOTCFG_RELEASES_ROOT/rel-0123456789ab"; mkdir -p "$BUILT_RUNTIME_RELEASE"',
            '  printf \'{"sourceCommit":"%s","digest":"e3b0c44298fc"}\\n\' "$1" >"$BUILT_RUNTIME_RELEASE/MANIFEST.json"',
            '}',
            fn('start_runtime_release_bg'), fn('await_runtime_release_bg'),
            fn('collect_runtime_release_bg'), fn('reap_runtime_release_bg'),
            'TMPDIR="$T"; RUNTIME_BG_PID=""; RUNTIME_BG_LOG=""; RUNTIME_BG_RESULT=""; RUNTIME_BG_RC=""',
            'build_platform_bundle() {',
            '  echo platform >>"$T/gates"; [[ "${FAIL_PLATFORM:-0}" == 0 ]] || die platform-gate-failed',
            '  BUILT_BUNDLE_REV=0123456789ab; mkdir -p "$OC_HOTCFG_PLATFORM_ROOT/bundles/$BUILT_BUNDLE_REV"',
            '  echo \'{"sourceCommit":"old-identical-content","digest":"e3b0c44298fc"}\' >"$OC_HOTCFG_PLATFORM_ROOT/bundles/$BUILT_BUNDLE_REV/MANIFEST.json"',
            '}',
            'tsum_note() { printf "%s=%s\\n" "$1" "$2" >>"$T/notes"; }',
        ])

    def run_cmd(self, *args):
        return subprocess.check_output(args, env=self.env, text=True, stderr=subprocess.PIPE,
                                       timeout=15).strip()

    def git(self, *args):
        return self.run_cmd('git', '-C', str(self.repo), *args)

    def bash(self, body, ok=True):
        p = subprocess.run(['bash', '-c', self.script + '\n' + body], env=self.env,
                           text=True, capture_output=True, timeout=15)
        if ok:
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        else:
            self.assertNotEqual(p.returncode, 0, p.stdout + p.stderr)
        return p

    def spawn(self, body):
        process = subprocess.Popen(['bash', '-c', self.script + '\n' + body], env=self.env,
                                   text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self.reap_process, process)
        return process

    @staticmethod
    def reap_process(process):
        if process.poll() is None:
            process.kill()  # Only this fixture's Popen child, never a shared process.
        process.communicate(timeout=10)

    def finish(self, process, ok=True):
        stdout, stderr = process.communicate(timeout=15)
        if ok:
            self.assertEqual(process.returncode, 0, stdout + stderr)
        else:
            self.assertNotEqual(process.returncode, 0, stdout + stderr)
        return stdout + stderr

    def wait_event(self, name):
        path = self.t / name
        deadline = time.monotonic() + 8
        while not path.exists():
            self.assertLess(time.monotonic(), deadline, f'fixture event timeout: {name}')
            time.sleep(.01)

    def assert_artifact_lock(self, held=False):
        result = subprocess.run(['flock', '-n', str(self.t / 'run/prepare.lock'), 'true'],
                                env=self.env, capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 1 if held else 0, result.stderr)

    def build_count(self):
        events = self.t / 'events'
        return events.read_text().splitlines().count('build') if events.exists() else 0

    def release_fifo(self, name):
        fd = os.open(self.t / name, os.O_RDWR | os.O_NONBLOCK)
        try:
            os.write(fd, b'finish\n')
        finally:
            os.close(fd)

    def prepare(self):
        return self.bash('selfhost_prepare_candidate "$SHA"')

    @property
    def receipt(self):
        return self.t / 'prepared' / (self.sha + '.json')

    def advance(self):
        (self.repo / 'source').write_text('B')
        self.git('commit', '-qam', 'B')
        self.git('push', '-q', 'origin', 'HEAD')

    def tip_reads(self, *outcomes):
        # Only intercept the exact origin ref read. Unscripted calls read the real bare peer.
        self.env['REAL_GIT'] = shutil.which('git')
        self.env['PATH'] = f"{self.t}:{os.environ['PATH']}"
        (self.t / 'outcomes').write_text('\n'.join(outcomes) + '\n')
        shim = self.t / 'git'
        shim.write_text(r"""#!/bin/bash
set -eu
if [[ "$*" == *" ls-remote --exit-code origin refs/heads/feat/v5-selfhost" ]]; then
  echo read >>"$HOME/reads"
  case "$(sed -n "$(wc -l <"$HOME/reads")p" "$HOME/outcomes")" in
    offline)
      echo partial-response
      echo "fatal: unable to access 'https://github.com/example/repo.git/': Failed to connect to github.com port 443 after 271 ms: Couldn't connect to server" >&2
      exit 128 ;;
    timeout) exit 124 ;;
    auth) echo "fatal: Authentication failed" >&2; exit 128 ;;
    missing) exit 2 ;;
    malformed) echo not-a-ref; exit 0 ;;
  esac
fi
exec "$REAL_GIT" "$@"
""")
        shim.chmod(0o700)
        return self.t / 'reads'

    def test_post_build_disconnect_recovers_without_rebuilding(self):
        reads = self.tip_reads('ok', 'offline')
        self.prepare()
        self.assertEqual(len(reads.read_text().splitlines()), 3)
        self.assertTrue(self.receipt.is_file())
        self.assertEqual(self.build_count(), 1)
        self.assert_artifact_lock()

    def test_post_build_outage_never_seals_from_local_head(self):
        reads = self.tip_reads('ok', 'offline', 'offline', 'offline')
        result = self.bash('selfhost_prepare_candidate "$SHA"', ok=False)
        self.assertIn('cannot verify selfhost remote tip', result.stderr)
        self.assertEqual(len(reads.read_text().splitlines()), 4)
        self.assertEqual(self.build_count(), 1)
        self.assertFalse(self.receipt.exists())
        self.assert_artifact_lock()

    def test_tip_retry_still_rejects_changed_peer(self):
        self.advance()
        reads = self.tip_reads('timeout')
        result = self.bash('selfhost_prepare_assert_tip "$SHA"', ok=False)
        self.assertIn('selfhost tip changed', result.stderr)
        self.assertEqual(len(reads.read_text().splitlines()), 2)

    def test_flip_disconnect_then_auth_failure_keeps_seal_and_stops(self):
        self.prepare()
        before = self.receipt.read_bytes()
        reads = self.tip_reads('offline', 'auth')
        result = self.bash('selfhost_prepared_enter_flip "$SHA"; touch "$T/live-write"', ok=False)
        self.assertIn('cannot verify selfhost remote tip', result.stderr)
        self.assertEqual(len(reads.read_text().splitlines()), 2)
        self.assertEqual(self.receipt.read_bytes(), before)
        self.assertFalse((self.t / 'live-write').exists())

    def test_tip_identity_and_authorization_errors_are_not_retried(self):
        for outcome in ('missing', 'auth', 'malformed'):
            with self.subTest(outcome=outcome):
                reads = self.tip_reads(outcome)
                result = self.bash('selfhost_prepare_assert_tip "$SHA"', ok=False)
                self.assertIn('cannot verify selfhost remote tip', result.stderr)
                self.assertEqual(reads.read_text().splitlines(), ['read'])
                reads.unlink()

    def test_prepare_under_previous_flip_lock_then_flip_owns_lock(self):
        holder = self.spawn('''
exec 8>"$SELFHOST_DEPLOY_LOCK"
flock 8
touch "$T/deploy-held"
fixture_wait "$T/deploy-release"
''')
        self.wait_event('deploy-held')
        self.prepare()
        self.assertTrue(self.receipt.is_file())
        self.assertEqual((self.t / 'events').read_text().splitlines(), ['deploy-busy', 'build'])
        flip = self.spawn('''
flock() {
  if [[ "$*" == '-n 8' ]]; then
    if command flock "$@"; then return 0; fi
    touch "$T/flip-blocked"
    return 1
  fi
  command flock "$@"
}
selfhost_prepared_enter_flip "$SHA"
touch "$T/flip-owned"
flock -n "$SELFHOST_DEPLOY_LOCK" true && exit 99
[[ "$SELFHOST_SPLIT_PREPARED" == 1 && -e "$SELFHOST_PREPARED_ROOT/$SHA.json" ]]
selfhost_prepared_complete "$SHA" "$BUILT_MASTER_RELEASE"
[[ ! -e "$SELFHOST_PREPARED_ROOT/$SHA.json" ]]
''')
        self.wait_event('flip-blocked')
        self.assertFalse((self.t / 'flip-owned').exists())
        (self.t / 'deploy-release').touch()
        self.finish(holder)
        self.assertIn('已取得 selfhost', self.finish(flip))
        self.assertRegex((self.t / 'notes').read_text(), r'flip.verifySec=\d+\.\d{3}')

    def test_reuse_runs_no_build_and_serializes_two_prepares(self):
        first = self.spawn('BUILD_BLOCK="$T/build-continue"; selfhost_prepare_candidate "$SHA"')
        self.wait_event('build-ready')
        second = self.spawn('touch "$T/second-started"; selfhost_prepare_candidate "$SHA"')
        self.wait_event('second-started')
        self.assert_artifact_lock(held=True)
        self.assertFalse(self.receipt.exists())
        (self.t / 'build-continue').touch()
        self.finish(first)
        self.finish(second)
        self.assertEqual(self.build_count(), 1)
        self.assertEqual(json.loads(self.receipt.read_text())['sourceCommit'], self.sha)

    def test_disk_admission_only_reuses_exact_seal_read_only(self):
        self.prepare()
        before = self.receipt.read_bytes()
        probe = """
source "$SCRIPT_DIR/lib/v5-selfhost-flip-capacity.sh"
LEASE_REPO_ROOT="$REPO_ROOT"
df() { printf 'header\nfixture 0 0 7835112 0 /\n'; }
selfhost_build_space "$SHA"
"""
        self.bash(probe)
        self.advance()
        # Stale tip and wrong tree must not borrow a seal.
        new_sha = self.git('rev-parse', 'HEAD')
        self.assertEqual(self.bash(f'SHA={new_sha}\n' + probe, ok=False).returncode, 78)
        self.assertEqual(self.bash('git() { printf "%040d" 1; }\n' + probe, ok=False).returncode, 78)
        marker = self.t / 'master/rel-test/.complete'
        marker.write_text(marker.read_text() + ' ')
        self.assertEqual(self.bash(probe, ok=False).returncode, 78)
        self.assertEqual(before, self.receipt.read_bytes())
        self.assert_artifact_lock()

    def test_drain_hint_requires_pinned_seal_and_exact_candidate_image(self):
        self.prepare()
        before = self.receipt.read_bytes()
        hint = """
source "$SCRIPT_DIR/lib/v5-selfhost-flip-capacity.sh"
LEASE_REPO_ROOT="$REPO_ROOT"
V5_ENV="$T/env"
printf 'OC_RUNTIME_IMAGE=test:image\\nOC_RUNTIME_IMAGE_ID=%s\\n' "${PIN:-$(docker)}" > "$V5_ENV"
u="$T/master/rel-test/deploy/v5-selfhost"
mkdir -p "$u"; echo UnsetEnvironment=OC_PLATFORM_BUNDLE >"$u/openclaude-v5-selfhost-egress@.service"
lease_sql() { echo "${POLICY:-0}"; }
v5_selfhost_should_skip_egress_flip() { [[ "$CAND_REL" == "$T/master/rel-test" ]]; }
selfhost_share_unchanged 75 0 "$SHA"
[[ "$SELFHOST_SHARE_DRAIN_EGRESS" == 1 ]]
"""
        self.bash(hint)
        self.bash('POLICY=1\n' + hint, ok=False)
        self.bash('PIN=mismatched\n' + hint, ok=False)
        marker = self.t / 'master/rel-test/.complete'
        marker.write_text(marker.read_text() + ' ')
        self.bash(hint, ok=False)
        self.assertEqual(before, self.receipt.read_bytes())
        self.assertEqual(self.build_count(), 1)

    def test_stale_request_preserves_current_tip_receipt_bytes(self):
        self.prepare()
        self.advance()
        target = self.git('rev-parse', 'HEAD')
        self.bash(f'selfhost_prepare_candidate {target}')
        receipt = self.t / 'prepared' / (target + '.json')
        expected = receipt.read_bytes()
        builds = self.build_count()
        rejected = self.prepare_stale()
        self.assertIn('selfhost tip changed', rejected.stderr)
        self.assertEqual(receipt.read_bytes(), expected)
        self.assertEqual(self.build_count(), builds)
        self.assert_artifact_lock()

    def prepare_stale(self):
        return self.bash('selfhost_prepare_candidate "$SHA"', ok=False)

    def test_tip_advance_while_waiting_for_lock_preserves_new_receipt(self):
        holder = self.spawn('''
selfhost_prepare_lock
touch "$T/artifact-held"
fixture_wait "$T/new-tip-ready"
next=$(cat "$T/new-tip")
original=$(declare -f selfhost_prepare_unlock)
eval "${original/selfhost_prepare_unlock/actual_prepare_unlock}"
selfhost_prepare_unlock() {
  cp "$SELFHOST_PREPARED_ROOT/$next.json" "$T/expected-receipt"
  actual_prepare_unlock
}
selfhost_prepare_candidate "$next"
''')
        self.wait_event('artifact-held')
        waiter = self.spawn('''
flock() {
  if [[ "$1" == 9 ]]; then touch "$T/waiter-at-lock"; fi
  command flock "$@"
}
selfhost_prepare_candidate "$SHA"
''')
        self.wait_event('waiter-at-lock')
        self.assert_artifact_lock(held=True)
        self.advance()
        target = self.git('rev-parse', 'HEAD')
        (self.t / 'new-tip').write_text(target)
        (self.t / 'new-tip-ready').touch()
        self.finish(holder)
        self.assertIn('selfhost tip changed', self.finish(waiter, ok=False))
        self.assertEqual((self.t / 'prepared' / (target + '.json')).read_bytes(),
                         (self.t / 'expected-receipt').read_bytes())
        self.assertEqual(self.build_count(), 1)
        self.assert_artifact_lock()

    def test_failed_flip_keeps_candidate_and_success_does_not_consume_a_different_one(self):
        self.prepare()
        self.bash('selfhost_prepared_enter_flip "$SHA"; die idle-timeout', ok=False)
        self.assertTrue(self.receipt.exists())
        self.bash('selfhost_prepared_complete "$SHA" "$MASTER_RELEASES_ROOT/rel-different"')
        self.assertTrue(self.receipt.exists())
        self.prepare()
        self.assertEqual((self.t / 'events').read_text().splitlines().count('build'), 1)

    def test_completion_is_idempotent_and_preserves_other_sha_receipt(self):
        self.prepare()
        original = self.receipt.read_bytes()
        other_sha = 'f' * 40
        other = self.receipt.parent / (other_sha + '.json')
        other.write_bytes(original)
        self.bash('selfhost_prepared_complete "$SHA" "$MASTER_RELEASES_ROOT/rel-different"')
        self.assertEqual(self.receipt.read_bytes(), original)
        self.assertEqual(other.read_bytes(), original)
        self.bash('''
selfhost_prepared_complete "$SHA" "$MASTER_RELEASES_ROOT/rel-test"
selfhost_prepared_complete "$SHA" "$MASTER_RELEASES_ROOT/rel-test"
''')
        self.assertFalse(self.receipt.exists())
        self.assertEqual(other.read_bytes(), original)
        for root in ('master', 'runtime', 'platform/bundles'):
            self.assertTrue(any((self.t / root).iterdir()))
        self.assert_artifact_lock()

    def test_prepares_remote_tip_ahead_of_head_while_previous_flip_holds_lock(self):
        old = self.sha
        self.advance()
        self.sha = self.git('rev-parse', 'HEAD')
        self.git('reset', '-q', '--hard', old)
        holder = self.spawn('''
exec 8>"$SELFHOST_DEPLOY_LOCK"
flock 8
touch "$T/deploy-held"
fixture_wait "$T/deploy-release"
''')
        self.wait_event('deploy-held')
        self.bash(f'SHA={self.sha}; LEASE_TARGET_SHA="$SHA"\n' + '''
preflight_common() { :; }; assert_fix_trailers() { :; }
cmd_prepare
''')
        (self.t / 'deploy-release').touch()
        self.finish(holder)
        self.assertEqual(self.git('rev-parse', 'HEAD'), old)
        self.assertEqual(json.loads(self.receipt.read_text())['sourceCommit'], self.sha)

    def test_controller_change_requires_refresh_even_when_tip_object_exists(self):
        old = self.sha
        (self.repo / 'scripts').mkdir()
        (self.repo / 'scripts/deploy-v5-selfhost.sh').write_text('# new controller\n')
        self.git('add', '.')
        self.git('commit', '-qm', 'controller')
        self.git('push', '-q', 'origin', 'HEAD')
        target = self.git('rev-parse', 'HEAD')
        self.git('reset', '-q', '--hard', old)
        result = self.bash(f'selfhost_prepare_candidate {target}', ok=False)
        self.assertIn('changes the build controller', result.stderr)
        self.assertFalse((self.t / 'events').exists())

    def test_tutorial_fixture_ahead_of_checkout_seals_and_reuses_exact_tip(self):
        # #1916: the only scripts/lib delta was a tutorial mock. The worker
        # and every prepare/flip recheck must agree; the receipt still pins
        # the full target tree, including that mock.
        lib = self.repo / 'scripts/lib'
        media = lib / 'tutorial-media'
        media.mkdir(parents=True)
        fixture = media / 'fixturesCore.ts'
        fixture.write_text('export const goals = true\n')
        for path in [lib / 'unknown.ts', media / 'unexpected.sh']:
            path.write_text('original\n')
        self.git('add', '.')
        self.git('commit', '-qm', 'base')
        old = self.git('rev-parse', 'HEAD')
        fixture.write_text('export const goals = false\n')
        self.git('commit', '-qam', 'tutorial fixture')
        self.git('push', '-q', 'origin', 'HEAD')
        self.sha = self.git('rev-parse', 'HEAD')
        tree = self.git('rev-parse', 'HEAD^{tree}')
        self.git('reset', '-q', '--hard', old)
        for path in [lib / 'unknown.ts', media / 'unexpected.sh']:
            path.write_text('changed\n')
            result = self.bash(f'selfhost_prepare_candidate {self.sha}', ok=False)
            self.assertIn('changes the build controller', result.stderr)
            self.git('restore', str(path))
        self.assertFalse((self.t / 'events').exists())
        self.bash(f'MODE=prepare OC_V5_SELFHOST_DRAIN_PREPARE=1 selfhost_prepare_candidate {self.sha}')
        self.assertEqual(self.git('rev-parse', 'HEAD'), old)
        self.assertEqual(json.loads(self.receipt.read_text())['sourceTree'], tree)
        self.git('merge', '--ff-only', self.sha)
        result = self.bash(f'selfhost_prepare_candidate {self.sha}; selfhost_prepared_enter_flip {self.sha}')
        self.assertIn('reuse sealed prepared candidate', result.stdout)
        self.assertEqual(self.build_count(), 1)

    def test_drain_prepare_rechecks_host_after_dispatch(self):
        cmd = 'MODE=prepare OC_V5_SELFHOST_DRAIN_PREPARE=1 selfhost_prepare_candidate "$SHA"'
        busy = self.bash('exec 5>"$T/slots/heavy-1.lock"; flock -xn 5; ' + cmd, ok=False)
        self.assertIn('host budget in use', busy.stderr)
        self.assertFalse((self.t / 'events').exists())
        self.assertFalse((self.t / 'prepared').exists())
        self.assert_artifact_lock()
        self.bash(cmd)
        self.assertTrue(self.receipt.exists())
        self.assertEqual(self.build_count(), 1)

    def test_drain_prepare_cannot_prune_receipt_sealed_after_dispatch(self):
        self.prepare()
        original = self.receipt.read_bytes()
        self.advance()
        tip = self.git('rev-parse', 'HEAD')
        result = self.bash(f'MODE=prepare OC_V5_SELFHOST_DRAIN_PREPARE=1 selfhost_prepare_candidate {tip}', ok=False)
        self.assertIn('drain prepare deferred: sealed receipt already present', result.stderr)
        self.assertEqual(self.receipt.read_bytes(), original)
        self.assertEqual(self.build_count(), 1)
        self.assert_artifact_lock()

    def failed_train(self):
        # Publish through the real prepare path and bind the executor's seal
        # in a private Lease Center, never in the host DB.
        self.git('branch', '-m', 'feat/v5-aurora-rewrite')
        self.git('push', '-q', 'origin', 'HEAD')
        self.script += r'''
export OC_V5_LEASE_DB="$T/lease.db" OC_V5_LEASE_LOCK="$T/lease-db.lock"
source "$SCRIPT_DIR/v5-lease-lib.sh"
'''
        self.bash('''
lease_init_db
INVOCATION_ID=fixture; LEASE_TRAIN_ACTIVE=1
LEASE_TRAIN_ID=tr-20261215T120326Z-1db0101611dc; OC_V5_LEASE_TRAIN_ID="$LEASE_TRAIN_ID"
lease_sql "INSERT INTO train(id,resource,target_sha,status,owner,executor_pid,created_at,started_at,updated_at)
 VALUES('$LEASE_TRAIN_ID','deploy:selfhost','$SHA','building','worker:1',$$,'now',datetime('now'),'now');"
selfhost_prepare_candidate "$SHA"
lease_sql "UPDATE train SET status='failed',finished_at=datetime('now');
 $(lease_event_sql "$LEASE_TRAIN_ID" train-failed "deploy:$$" 'rc=1')"
''')
        self.advance()
        return self.git('rev-parse', 'HEAD')

    def test_drain_prepare_preserves_verified_failed_ancestor_and_reuses_new_seal(self):
        previous = self.failed_train()
        # Replay a tutorial-only delta against the real worker's git check
        # with a pending, independently verified predecessor receipt.
        media = self.repo / 'scripts/lib/tutorial-media'
        media.mkdir(parents=True)
        (media / 'fixturesCore.ts').write_text('export const goals = false\n')
        self.git('add', '.')
        self.git('commit', '-qm', 'tutorial mock')
        self.git('push', '-q', 'origin', 'HEAD')
        tip = self.git('rev-parse', 'HEAD')
        self.git('reset', '-q', '--hard', previous)
        original = self.receipt.read_bytes()
        old_inode = self.receipt.stat().st_ino
        self.bash(f'TIP={tip}\n' + r'''
export V5_REMOTE_RELAY_STATE_FILE="$T/state" V5_REMOTE_RELAY_ACTIVE_SOCK="$T/active"
export V5_REMOTE_RELAY_SOCK_PREFIX="$T/remote-relay" V5_DUAL_SLOT_RECOVERY_LOCK="$T/recovery"
source "$SCRIPT_DIR/v5-selfhost-remote-relay-lib.sh"
source <(awk '/^worker_drain_unit\(\)|^worker_prepare_during_drain\(\)/ {p=1} p{print} /^}/{p=0}' "$SCRIPT_DIR/v5-lease-worker.sh")
LEASE_BRANCH=feat/v5-aurora-rewrite
LEASE_REPO_ROOT="$REPO_ROOT"; LEASE_LIVE_LINK="$T/live"; LEASE_DEPLOY_LOCK="$SELFHOST_DEPLOY_LOCK"
DEPLOY_BIN="$REPO_ROOT/scripts/deploy-v5-selfhost.sh"; INVOCATION_ID=fixture
MASTER_GATE_TEST_LOCK_DIR="$T/mutex"; mkdir "$MASTER_GATE_TEST_LOCK_DIR"
mkdir -p "$T/live/deploy/v5-selfhost"
touch "$T/live/deploy/v5-selfhost/"{openclaude-v5-selfhost-egress@.service,openclaude-v5-selfhost-egress@.socket,"$V5_REMOTE_RELAY_SLOT_TPL"}
touch "$T"/remote-relay-{A,B}.sock
ln -s remote-relay-A.sock "$T/active"
echo '{"activeSlot":"A","instanceId":"original","migrated":true}' >"$T/state"
systemctl() {
  [[ "$1" == show ]] || return 1
  local state=inactive
  case "$2" in
    *egress@A.service|*egress@A.socket|*remote-relay@A.service) state=active ;;
    *remote-relay@B.service) state=deactivating ;;
  esac
  printf 'LoadState=loaded\nActiveState=%s\nJob=\n' "$state"
}
curl() { echo '{"ok":true,"slot":"A","listenMode":"sd_activation"}'; }
remote_relay_probe_health() { echo original; }
df() { printf 'header\nfixture 0 0 %s 0 /\n' "$free"; }
wlog() { :; }
systemd-run() { flock -xn "$LEASE_DEPLOY_LOCK" true && printf '%s\n' "$@" >>"$T/launch"; }
lease_sql "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,want_sha,created_at,updated_at)
 VALUES('ride','deploy:selfhost','ride','registered','test','3','$TIP','now','now');
 INSERT INTO event(subject_id,event,actor,detail,created_at)
 VALUES('ride','capacity-held','worker:1','draining','2020-01-01T00:00:00Z');"
free=7835112 worker_prepare_during_drain "$TIP" fast
[[ ! -f "$T/launch" ]]
free=12000000
worker_prepare_during_drain "$TIP" fast
worker_prepare_during_drain "$TIP" fast
[[ -s "$T/launch" && $(grep -c '^--prepare$' "$T/launch") = 1 ]] || die no-prepare
[[ $(lease_sql "SELECT status FROM lease WHERE id='ride'") = registered ]]
[[ $(lease_sql 'SELECT count(*) FROM train') = 1 ]]
''')
        launch = (self.t / 'launch').read_text().splitlines()
        self.assertIn('--setenv=OC_V5_LEASE_DB=' + str(self.t / 'lease.db'), launch)
        self.assertIn('--target-sha=' + tip, launch)
        peer, = [s.split('=', 2)[2] for s in launch if s.startswith('--setenv=OC_V5_SELFHOST_DRAIN_PEER=')]
        self.assertRegex(peer, '^[a-f0-9]{64}$')
        command = (f'MODE=prepare OC_V5_SELFHOST_DRAIN_PREPARE=1 OC_V5_SELFHOST_DRAIN_PEER={peer} '
                   f'selfhost_prepare_candidate {tip}')
        self.assertIn('sealed receipt', self.bash(command.replace(peer, 'f' * 64), ok=False).stderr)
        # Even a byte-identical replacement between dispatch and lock must veto.
        saved = self.t / 'saved'
        self.receipt.rename(saved)
        self.assertIn('sealed receipt', self.bash(command, ok=False).stderr)
        self.receipt.write_bytes(original)
        os.utime(self.receipt, ns=(saved.stat().st_atime_ns, saved.stat().st_mtime_ns))
        self.assertIn('sealed receipt', self.bash(command, ok=False).stderr)
        saved.replace(self.receipt)
        self.assertIn('low-build-space', self.bash('LOW_SPACE=1; ' + command, ok=False).stderr)
        self.assertEqual(self.build_count(), 1)
        # Pin separate paths as the real builders would for the next SHA.
        self.script = self.script.replace('rel-test', 'rel-second').replace(
            'rel-0123456789ab', 'rel-abcdef012345')
        self.bash(command)
        self.assertEqual(self.receipt.stat().st_ino, old_inode)
        self.assertEqual(self.receipt.read_bytes(), original)
        self.bash('selfhost_prepare_lock; selfhost_prepare_identity "$SHA"; '
                  'selfhost_prepared_load "$SHA"; selfhost_prepare_unlock')
        new = self.receipt.with_name(tip + '.json')
        self.assertEqual(json.loads(new.read_text())['sourceCommit'], tip)
        self.bash(command, ok=False)
        self.git('merge', '--ff-only', tip)
        self.bash(f'LOW_SPACE=1; selfhost_prepare_candidate {tip}; selfhost_prepared_enter_flip {tip}')
        self.assertEqual(self.build_count(), 2)
        self.assert_artifact_lock()

    def test_drain_peer_requires_the_last_executor_and_unchanged_markers(self):
        tip = self.failed_train()
        cmd = ('selfhost_prepared_state drain-peer ' + tip + ' "$REPO_ROOT" "$LEASE_DB" '
               '"$MASTER_RELEASES_ROOT" "$OC_HOTCFG_RELEASES_ROOT" "$OC_HOTCFG_PLATFORM_ROOT/bundles"')
        pin = self.bash(cmd).stdout.strip()
        self.assertRegex(pin, '^[0-9a-f]{64}$')
        self.bash(cmd.replace(tip, self.sha), ok=False)
        unrelated = self.git('commit-tree', self.git('rev-parse', 'HEAD^{tree}'), '-m', 'other')
        self.bash(cmd.replace(tip, unrelated), ok=False)
        extra = self.receipt.with_name('reserved.json')
        extra.touch()
        self.bash(cmd, ok=False)
        extra.unlink()
        marker = self.t / 'master/rel-test/.complete'
        original = marker.read_bytes()
        marker.write_bytes(original + b' ')
        self.bash(cmd, ok=False)
        marker.write_bytes(original)
        # Start each counterexample from the same valid snapshot.
        with sqlite3.connect(self.t / 'lease.db') as db:
            for sql in (
                "DELETE FROM event WHERE event='prepare-sealed'",
                "UPDATE event SET detail='stale' WHERE event='prepare-sealed'",
                "INSERT INTO lease(id,resource,mode,status,owner,owner_uid,created_at,updated_at) "
                "VALUES('other','deploy:selfhost','drive','granted','fixture','3','now','now')",
                "UPDATE event SET actor='worker:1' WHERE event='train-failed'",
                "UPDATE train SET status='recovery_required'",
                "UPDATE train SET status='committed'",
                "UPDATE train SET owner='manual:1'",
                "UPDATE train SET finished_at='2020-01-01'",
                "INSERT INTO train(id,resource,target_sha,status,owner,created_at,updated_at) "
                "SELECT 'newer',resource,target_sha,'failed',owner,'now','now' FROM train",
            ):
                with self.subTest(sql=sql):
                    copy = self.t / 'mutated.db'
                    with sqlite3.connect(copy) as altered:
                        db.backup(altered)
                        altered.execute(sql)
                    result = self.bash('LEASE_DB="$T/mutated.db"; ' + cmd, ok=False)
                    self.assertIn('unproven failed predecessor', result.stderr)
        self.assertEqual(self.bash(cmd).stdout.strip(), pin)
        self.assertEqual(self.build_count(), 1)

    def test_receipt_reuse_needs_no_second_build_space_admission(self):
        self.prepare()
        self.bash('LOW_SPACE=1; selfhost_prepare_candidate "$SHA"; selfhost_prepared_enter_flip "$SHA"')
        self.assertEqual((self.t / 'events').read_text().splitlines().count('build'), 1)
        self.bash('selfhost_prepare_lock; selfhost_prepared_state remove "$SHA"; selfhost_prepare_unlock')
        self.bash('LOW_SPACE=1; selfhost_prepare_candidate "$SHA"', ok=False)
        self.assertFalse(self.receipt.exists())

    def test_actual_l0_accepts_immutable_prepare_pin_ahead_of_head(self):
        self.advance()
        target = self.git('rev-parse', 'HEAD')
        self.git('reset', '-q', '--hard', self.sha)
        source = read_master_release_lib_source(ROOT)
        actual = re.search(r'^selfhost_release_preflight\(\) \{.*?^\}', source, re.M | re.S)[0]
        self.script += '\n' + actual
        self.bash('''
MASTER_LIVE_LINK="$T/live"; RPF_MIN_FREE_KB=1
mlog() { :; }; rpf_reset() { :; }; rpf_add() { echo "$1:$2" >>"$T/l0"; }
rpf_check_source_pin() { die unexpectedly-requires-head; }
rpf_check_workspace_links() { :; }; rpf_check_migrations() { :; }
rpf_check_proof_db() { :; }; rpf_check_disk() { :; }; master_gate_base_dsn() { :; }
rpf_report() { :; }; rpf_summary() { :; }
''' + f'selfhost_release_preflight {target} prepared')
        self.assertIn('ok:source-pin', (self.t / 'l0').read_text())

    def test_flip_refuses_unquiesced_prewarmer_before_live_mutation(self):
        self.prepare()
        self.bash('FAIL_QUIESCE=1; selfhost_prepared_enter_flip "$SHA"; touch "$T/live-write"', ok=False)
        self.assertFalse((self.t / 'live-write').exists())
        self.assertTrue(self.receipt.exists())

    def test_each_failed_gate_never_publishes_and_explicit_retry_rebuilds(self):
        for flag, reached in [('FAIL_BUILD', ['master']),
                              ('FAIL_RUNTIME', ['master', 'runtime']),
                              ('FAIL_PLATFORM', ['master', 'runtime', 'platform'])]:
            with self.subTest(gate=flag):
                before = self.build_count()
                (self.t / 'gates').write_text('')
                self.bash(flag + '=1; selfhost_prepare_candidate "$SHA"', ok=False)
                self.assertFalse(self.receipt.exists())
                self.assertEqual((self.t / 'gates').read_text().splitlines(), reached)
                self.assertEqual(self.build_count(), before + 1)
                self.assert_artifact_lock()
                self.prepare()
                self.assertTrue(self.receipt.is_file())
                self.assertEqual(self.build_count(), before + 2)
                expected = self.receipt.read_bytes()
                self.prepare()
                self.assertEqual(self.receipt.read_bytes(), expected)
                self.assertEqual(self.build_count(), before + 2)
                self.bash('selfhost_prepared_complete "$SHA" "$MASTER_RELEASES_ROOT/rel-test"')

    def test_changed_inputs_invalidate_without_implicit_retry(self):
        self.prepare()
        result = self.bash('FORCE_NPM_CI=1; selfhost_prepare_candidate "$SHA"', ok=False)
        self.assertIn('receipt invalidated, run prepare again', result.stderr)
        self.assertFalse(self.receipt.exists())
        self.assertEqual(self.build_count(), 1)
        self.assert_artifact_lock()
        self.bash('FORCE_NPM_CI=1; selfhost_prepare_candidate "$SHA"')
        self.assertTrue(self.receipt.is_file())
        self.assertEqual(self.build_count(), 2)
        expected = self.receipt.read_bytes()
        self.bash('FORCE_NPM_CI=1; selfhost_prepare_candidate "$SHA"')
        self.assertEqual(self.receipt.read_bytes(), expected)
        self.assertEqual(self.build_count(), 2)

    def test_publication_failure_has_no_receipt_and_releases_artifact_lock(self):
        self.bash('''
original=$(declare -f selfhost_prepared_receipt)
eval "${original/selfhost_prepared_receipt/actual_prepared_receipt}"
selfhost_prepared_receipt() {
  if [[ "$1" == write ]]; then echo write >>"$T/publication"; return 74; fi
  actual_prepared_receipt "$@"
}
selfhost_prepare_candidate "$SHA"
''', ok=False)
        self.assertEqual((self.t / 'publication').read_text(), 'write\n')
        self.assertEqual((self.t / 'gates').read_text().splitlines(), ['master', 'runtime', 'platform'])
        self.assertFalse(self.receipt.exists())
        self.assert_artifact_lock()
        self.prepare()
        self.assertTrue(self.receipt.is_file())
        self.assertEqual(self.build_count(), 2)

    def test_interrupted_prepare_releases_lock_without_publishing(self):
        os.mkfifo(self.t / 'master-continue')
        process = self.spawn('''
build_master_release() {
  touch "$T/master-ready"
  IFS= read -r token <"$T/master-continue"
}
selfhost_prepare_candidate "$SHA"
''')
        self.wait_event('master-ready')
        self.assert_artifact_lock(held=True)
        process.terminate()
        self.finish(process, ok=False)
        self.assertEqual(process.returncode, -signal.SIGTERM)
        self.assertFalse(self.receipt.exists())
        self.assert_artifact_lock()
        self.prepare()
        self.assertTrue(self.receipt.is_file())

    def test_failed_prepare_reaps_real_runtime_child_before_releasing_lock(self):
        os.mkfifo(self.t / 'runtime-continue')
        process = self.spawn('''
original=$(declare -f build_runtime_release)
eval "${original/build_runtime_release/fixture_runtime_build}"
build_runtime_release() {
  touch "$T/runtime-ready"
  IFS= read -r token <"$T/runtime-continue"
  fixture_runtime_build "$1"
}
build_master_release() {
  start_runtime_release_bg "$1"
  fixture_wait "$T/runtime-ready"
  touch "$T/master-failed"
  die master-gate-failed
}
trap reap_runtime_release_bg EXIT
selfhost_prepare_candidate "$SHA"
''')
        try:
            self.wait_event('master-failed')
            self.assertIsNone(process.poll())
            self.assert_artifact_lock(held=True)
            self.assertFalse(self.receipt.exists())
            self.bash('selfhost_prepared_gc touch "$T/gc"')
            self.assertFalse((self.t / 'gc').exists())
        finally:
            self.release_fifo('runtime-continue')
            output = self.finish(process, ok=False)
        self.assertEqual(process.returncode, 73)
        self.assertIn('等待后台 runtime release 构建收尾', output)
        self.assertEqual(list(self.t.glob('ocv5-runtime-release-bg.*')), [])
        self.assert_artifact_lock()
        self.assertFalse(self.receipt.exists())
        self.prepare()
        self.assertTrue(self.receipt.is_file())

    def test_runtime_child_retains_artifact_lock_after_prepare_is_killed(self):
        # Adopt/reap only this test's orphaned runtime child after killing its
        # saved Popen parent. No process groups, shared PIDs or production IO.
        libc = ctypes.CDLL(None, use_errno=True)
        previous = ctypes.c_int()
        self.assertEqual(libc.prctl(37, ctypes.byref(previous), 0, 0, 0), 0)
        self.assertEqual(libc.prctl(36, 1, 0, 0, 0), 0)
        child_pid = None
        child_reaped = False
        process = None
        os.mkfifo(self.t / 'runtime-continue')
        os.mkfifo(self.t / 'master-continue')
        try:
            process = self.spawn('''
original=$(declare -f build_runtime_release)
eval "${original/build_runtime_release/fixture_runtime_build}"
build_runtime_release() {
  touch "$T/runtime-ready"
  IFS= read -r token <"$T/runtime-continue"
  fixture_runtime_build "$1"
}
build_master_release() {
  start_runtime_release_bg "$1"
  echo "$RUNTIME_BG_PID" >"$T/runtime-pid"
  fixture_wait "$T/runtime-ready"
  touch "$T/master-ready"
  IFS= read -r token <"$T/master-continue"
}
trap reap_runtime_release_bg EXIT
selfhost_prepare_candidate "$SHA"
''')
            self.wait_event('master-ready')
            child_pid = int((self.t / 'runtime-pid').read_text())
            self.assertGreater(child_pid, 1)
            self.assertNotEqual(child_pid, process.pid)
            self.assert_artifact_lock(held=True)
            process.kill()
            self.finish(process, ok=False)
            self.assertEqual(process.returncode, -signal.SIGKILL)
            self.assertFalse(self.receipt.exists())
            self.assert_artifact_lock(held=True)
            deferred = self.bash('selfhost_prepared_gc touch "$T/gc"')
            self.assertIn('GC deferred: prepare is running', deferred.stdout)
            self.assertFalse((self.t / 'gc').exists())
            self.release_fifo('runtime-continue')
            deadline = time.monotonic() + 8
            while True:
                reaped, status = os.waitpid(child_pid, os.WNOHANG)
                if reaped:
                    child_pid = None
                    child_reaped = True
                    self.assertEqual(os.waitstatus_to_exitcode(status), 0)
                    break
                self.assertLess(time.monotonic(), deadline, 'runtime child did not finish')
                time.sleep(.01)
            self.assert_artifact_lock()
            self.assertFalse(self.receipt.exists())
            self.prepare()
            self.assertTrue(self.receipt.is_file())
        finally:
            pid_file = self.t / 'runtime-pid'
            if not child_reaped and child_pid is None and pid_file.exists():
                child_pid = int(pid_file.read_text())
            if process is not None:
                self.reap_process(process)
            if child_pid is not None:
                try:
                    os.kill(child_pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                os.waitpid(child_pid, 0)
            libc.prctl(36, previous.value, 0, 0, 0)

    def test_reject_inherited_lock_and_trailer_skip(self):
        for flag in ('OC_V5_SELFHOST_DEPLOY_LOCK_HELD', 'OC_V5_SKIP_TRAILER_GATE'):
            with self.subTest(flag=flag):
                self.bash(flag + '=1; selfhost_prepare_candidate "$SHA"', ok=False)
                self.assertFalse(self.receipt.exists())

    def test_changed_tip_cannot_flip_or_gc_pin_forever(self):
        self.prepare()
        self.advance()
        self.bash('selfhost_prepared_enter_flip "$SHA"; touch "$T/live-write"', ok=False)
        self.assertFalse((self.t / 'live-write').exists())
        self.bash('selfhost_prepared_gc touch "$T/gc"')
        self.assertTrue((self.t / 'gc').exists())
        self.assertFalse(self.receipt.exists())

    def clone_and_push_linear(self, name='peer', content='B'):
        peer = self.t / name
        self.run_cmd('git', 'clone', '-q', '-b', 'feat/v5-selfhost', str(self.t / 'origin'), str(peer))
        self.run_cmd('git', '-C', str(peer), 'config', 'user.name', 'p4-peer')
        self.run_cmd('git', '-C', str(peer), 'config', 'user.email', 'peer@example.invalid')
        (peer / 'source').write_text(content)
        self.run_cmd('git', '-C', str(peer), 'commit', '-qam', f'linear-{content}')
        self.run_cmd('git', '-C', str(peer), 'push', '-q', 'origin', 'HEAD:refs/heads/feat/v5-selfhost')
        return self.run_cmd('git', '-C', str(peer), 'rev-parse', 'HEAD')

    def clone_and_force_diverge(self, name='diverge', content='DIVERGED'):
        peer = self.t / name
        self.run_cmd('git', 'clone', '-q', '-b', 'feat/v5-selfhost', str(self.t / 'origin'), str(peer))
        self.run_cmd('git', '-C', str(peer), 'config', 'user.name', 'p4-peer')
        self.run_cmd('git', '-C', str(peer), 'config', 'user.email', 'peer@example.invalid')
        (peer / 'source').write_text(content)
        self.run_cmd('git', '-C', str(peer), 'commit', '--amend', '-qam', f'diverge-{content}')
        self.run_cmd('git', '-C', str(peer), 'push', '-q', '--force', 'origin', 'HEAD:refs/heads/feat/v5-selfhost')
        return self.run_cmd('git', '-C', str(peer), 'rev-parse', 'HEAD')

    def test_diverged_tip_during_build_no_receipt(self):
        peer = self.t / 'peer-diverge'
        self.run_cmd('git', 'clone', '-q', '-b', 'feat/v5-selfhost', str(self.t / 'origin'), str(peer))
        self.run_cmd('git', '-C', str(peer), 'config', 'user.name', 'p4-peer')
        self.run_cmd('git', '-C', str(peer), 'config', 'user.email', 'peer@example.invalid')
        result = self.bash(f'''
PEER={str(peer)!r}
original=$(declare -f build_platform_bundle); eval "${{original/build_platform_bundle/old_platform}}"
build_platform_bundle() {{
  old_platform "$1"
  echo DIVERGED >"$PEER/source"
  git -C "$PEER" commit --amend -qam diverged
  git -C "$PEER" push -q --force origin HEAD:refs/heads/feat/v5-selfhost
}}
selfhost_prepare_candidate "$SHA"
''', ok=False)
        self.assertIn('selfhost tip diverged or reverted', result.stderr)
        self.assertFalse(self.receipt.exists())
        self.assert_artifact_lock()

    def test_linear_tip_advance_during_build_preserves_receipt_and_flips(self):
        # Set up an older live commit C0 so live is strictly behind $SHA (C1),
        # while a separate clone linearly pushes C2 during build (unfetched in REPO_ROOT).
        c0 = self.sha
        self.advance()
        self.sha = self.git('rev-parse', 'HEAD')
        live_dir = self.t / 'master' / 'rel-old-live'
        live_dir.mkdir(parents=True, exist_ok=True)
        (live_dir / '.complete').write_text(json.dumps({'sourceCommit': c0}))
        (self.t / 'live').symlink_to(live_dir)

        peer = self.t / 'peer-linear'
        self.run_cmd('git', 'clone', '-q', '-b', 'feat/v5-selfhost', str(self.t / 'origin'), str(peer))
        self.run_cmd('git', '-C', str(peer), 'config', 'user.name', 'p4-peer')
        self.run_cmd('git', '-C', str(peer), 'config', 'user.email', 'peer@example.invalid')
        refs_before = self.git('for-each-ref')

        res = self.bash(f'''
SHA={self.sha}
MASTER_LIVE_LINK="$T/live"
PEER={str(peer)!r}
original=$(declare -f build_platform_bundle); eval "${{original/build_platform_bundle/old_platform}}"
build_platform_bundle() {{
  old_platform "$1"
  echo C2 >"$PEER/source"
  git -C "$PEER" commit -qam C2
  git -C "$PEER" push -q origin HEAD:refs/heads/feat/v5-selfhost
  git -C "$PEER" rev-parse HEAD >"$T/c2-sha"
  ! git -C "$REPO_ROOT" cat-file -e "$(cat "$T/c2-sha")^{{commit}}" 2>/dev/null
}}
selfhost_prepare_candidate "$SHA"
selfhost_prepared_enter_flip "$SHA"
[[ "$SELFHOST_SPLIT_PREPARED" == 1 ]]
''')
        c2 = (self.t / 'c2-sha').read_text().strip()
        self.assertNotEqual(c2, self.sha)
        self.assertTrue(self.receipt.is_file())
        self.assertEqual(json.loads(self.receipt.read_text())['sourceCommit'], self.sha)
        # Canonical HEAD and all local/remote refs must remain untouched by the object-only fetch.
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.sha)
        self.assertEqual(self.git('for-each-ref'), refs_before)
        self.assertIn('selfhost tip 线性前进', res.stdout)
        self.assertIn(f'tipAdvancedAncestor={self.sha[:12]}->{c2[:12]}', (self.t / 'notes').read_text())

    def test_linear_tip_advance_refuses_live_downgrade(self):
        c0 = self.sha
        self.advance()
        self.sha = self.git('rev-parse', 'HEAD')
        self.bash(f'SHA={self.sha}; selfhost_prepare_candidate "$SHA"')
        c2 = self.clone_and_push_linear(name='peer-downgrade', content='C2')
        live_link = self.t / 'live'

        # Case 1: live already equals prepared $SHA -> refuse redundant advanced-tip cutover
        live_eq = self.t / 'master' / 'rel-live-eq'
        live_eq.mkdir(parents=True, exist_ok=True)
        (live_eq / '.complete').write_text(json.dumps({'sourceCommit': self.sha}))
        live_link.symlink_to(live_eq)
        r1 = self.bash(f'SHA={self.sha}; MASTER_LIVE_LINK="$T/live"; selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.assertIn('already equals prepared', r1.stderr)

        # Case 2: live is already ahead of prepared $SHA (at C2) -> fail-closed
        live_ahead = self.t / 'master' / 'rel-live-ahead'
        live_ahead.mkdir(parents=True, exist_ok=True)
        (live_ahead / '.complete').write_text(json.dumps({'sourceCommit': c2}))
        live_link.unlink()
        live_link.symlink_to(live_ahead)
        r2 = self.bash(f'SHA={self.sha}; MASTER_LIVE_LINK="$T/live"; selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.assertIn('strict ancestor', r2.stderr)

        # Case 3: live is on a diverged side branch (neither ancestor nor descendant of $SHA) -> fail-closed
        self.git('checkout', '-q', '-b', 'side-live', c0)
        (self.repo / 'side').write_text('SIDE')
        self.git('add', 'side')
        self.git('commit', '-qm', 'side-branch-live')
        side_sha = self.git('rev-parse', 'HEAD')
        self.git('checkout', '-q', 'feat/v5-selfhost')
        self.git('branch', '-q', '-D', 'side-live')
        live_div = self.t / 'master' / 'rel-live-diverged'
        live_div.mkdir(parents=True, exist_ok=True)
        (live_div / '.complete').write_text(json.dumps({'sourceCommit': side_sha}))
        live_link.unlink()
        live_link.symlink_to(live_div)
        r3 = self.bash(f'SHA={self.sha}; MASTER_LIVE_LINK="$T/live"; selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.assertIn('strict ancestor', r3.stderr)

        # Case 4: MASTER_LIVE_LINK exists with missing .complete, dangling symlink, bad JSON, or unknown commit -> fail-closed
        live_no_complete = self.t / 'master' / 'rel-live-no-complete'
        live_no_complete.mkdir(parents=True, exist_ok=True)
        live_link.unlink()
        live_link.symlink_to(live_no_complete)
        r4a = self.bash(f'SHA={self.sha}; MASTER_LIVE_LINK="$T/live"; selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.assertIn('.complete missing', r4a.stderr)

        live_link.unlink()
        live_link.symlink_to(self.t / 'master' / 'rel-nonexistent')
        r4b = self.bash(f'SHA={self.sha}; MASTER_LIVE_LINK="$T/live"; selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.assertIn('.complete missing', r4b.stderr)

        live_bad_json = self.t / 'master' / 'rel-live-bad-json'
        live_bad_json.mkdir(parents=True, exist_ok=True)
        (live_bad_json / '.complete').write_text('{not-json')
        live_link.unlink()
        live_link.symlink_to(live_bad_json)
        r4c = self.bash(f'SHA={self.sha}; MASTER_LIVE_LINK="$T/live"; selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.assertIn('cannot verify current live sourceCommit', r4c.stderr)

        live_unknown = self.t / 'master' / 'rel-live-unknown'
        live_unknown.mkdir(parents=True, exist_ok=True)
        (live_unknown / '.complete').write_text(json.dumps({'sourceCommit': 'deadbeef' * 5}))
        live_link.unlink()
        live_link.symlink_to(live_unknown)
        r4d = self.bash(f'SHA={self.sha}; MASTER_LIVE_LINK="$T/live"; selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.assertIn('strict ancestor', r4d.stderr)

    def test_diverged_tip_at_flip_rejected(self):
        self.prepare()
        self.clone_and_force_diverge(name='peer-flip-diverge', content='REVERTED')
        res = self.bash('selfhost_prepared_enter_flip "$SHA"; touch "$T/live-write"', ok=False)
        self.assertIn('selfhost tip diverged or reverted', res.stderr)
        self.assertFalse((self.t / 'live-write').exists())

    def test_local_head_changes_reject(self):
        self.prepare()
        (self.repo / 'source').write_text('local')
        self.git('commit', '-qam', 'local')
        self.bash('selfhost_prepared_enter_flip "$SHA"', ok=False)

    def test_gc_defers_ready_running_and_untrusted_state(self):
        self.prepare()
        self.bash('selfhost_prepared_gc touch "$T/gc"')
        self.assertFalse((self.t / 'gc').exists())
        self.bash('selfhost_prepare_lock; selfhost_prepared_state remove "$SHA"; selfhost_prepare_unlock')
        holder = self.spawn('''
selfhost_prepare_lock
touch "$T/artifact-held"
fixture_wait "$T/holder-exit"
selfhost_prepare_unlock
''')
        self.wait_event('artifact-held')
        self.bash('selfhost_prepared_gc touch "$T/gc"')
        self.assertFalse((self.t / 'gc').exists())
        (self.t / 'holder-exit').touch()
        self.finish(holder)
        os.chmod(self.t / 'prepared', 0o777)
        self.bash('selfhost_prepared_gc touch "$T/gc"')
        self.assertFalse((self.t / 'gc').exists())

    def test_gc_defers_dangling_prepared_root(self):
        self.prepare()
        saved = self.t / 'saved-prepared'
        self.receipt.parent.rename(saved)
        (self.t / 'prepared').symlink_to(self.t / 'absent-prepared', target_is_directory=True)
        original = (saved / (self.sha + '.json')).read_bytes()
        artifact = self.t / 'master/rel-test/.complete'
        artifact_before = artifact.read_bytes()
        result = self.bash('selfhost_prepared_gc rm -f "$MASTER_RELEASES_ROOT/rel-test/.complete"')
        self.assertIn('GC deferred: prepared state unreadable', result.stdout)
        self.assertEqual(artifact.read_bytes(), artifact_before)
        self.assertEqual((saved / (self.sha + '.json')).read_bytes(), original)
        self.assertTrue((self.t / 'prepared').is_symlink())
        self.assert_artifact_lock()

    def test_gc_defers_partial_and_untrusted_receipts(self):
        self.prepare()
        original = self.receipt.read_bytes()
        for data in (b'', b'{"sourceCommit":', b'{"master":null}'):
            with self.subTest(partial=data):
                self.receipt.write_bytes(data)
                self.bash('selfhost_prepared_enter_flip "$SHA"', ok=False)
                self.bash('selfhost_prepared_gc touch "$T/gc"')
                self.assertFalse((self.t / 'gc').exists())
                self.assertEqual(self.receipt.read_bytes(), data)
                self.assert_artifact_lock()
        self.receipt.write_bytes(original)
        os.chmod(self.receipt, 0o666)
        self.bash('selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.bash('selfhost_prepared_gc touch "$T/gc"')
        self.assertFalse((self.t / 'gc').exists())
        self.assertEqual(self.receipt.read_bytes(), original)
        # A stale unreadable directory at a receipt path makes prune itself
        # fail; GC must also defer rather than discard evidence or artifacts.
        unreadable = self.receipt.parent / ('f' * 40 + '.json')
        unreadable.mkdir()
        result = self.bash('selfhost_prepared_gc touch "$T/gc"')
        self.assertIn('GC deferred: prepared state unreadable', result.stdout)
        self.assertFalse((self.t / 'gc').exists())
        self.assertTrue(unreadable.is_dir())

    def test_orphan_atomic_temp_is_pruned_only_without_active_publisher(self):
        self.prepare()
        self.bash('selfhost_prepared_complete "$SHA" "$MASTER_RELEASES_ROOT/rel-test"')
        partial = self.t / 'prepared/.receipt-interrupted'
        partial.write_bytes(b'{"sourceCommit":')
        holder = self.spawn('''
selfhost_prepare_lock
touch "$T/artifact-held"
fixture_wait "$T/publisher-exit"
selfhost_prepare_unlock
''')
        self.wait_event('artifact-held')
        self.bash('selfhost_prepared_gc touch "$T/gc"')
        self.assertFalse((self.t / 'gc').exists())
        self.assertEqual(partial.read_bytes(), b'{"sourceCommit":')
        (self.t / 'publisher-exit').touch()
        self.finish(holder)
        self.bash('selfhost_prepared_gc touch "$T/gc"')
        self.assertTrue((self.t / 'gc').exists())
        self.assertFalse(partial.exists())

    def test_receipt_identity_marker_and_manifest_fail_closed(self):
        self.prepare()
        original = self.receipt.read_text()
        for field, value in [('sourceCommit', 'f' * 40), ('sourceTree', 'f' * 40),
                             ('imageId', 'sha256:' + 'f' * 64), ('options', 'changed')]:
            with self.subTest(field=field):
                doc = json.loads(original)
                doc[field] = value
                self.receipt.write_text(json.dumps(doc))
                self.bash('selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.receipt.write_text(original)
        tampered = self.t / 'runtime/rel-0123456789ab/tampered'
        tampered.write_bytes(b'x')
        self.bash('selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.assertRegex((self.t / 'notes').read_text(), r'flip.verifySec=\d+\.\d{3}')
        tampered.unlink()
        (self.t / 'master/rel-test/.complete').write_text('{}')
        self.bash('selfhost_prepared_enter_flip "$SHA"', ok=False)

    def test_missing_symlink_outside_root_receipts_reject(self):
        self.prepare()
        data = json.loads(self.receipt.read_text())
        data['master']['path'] = str(self.repo)
        self.receipt.write_text(json.dumps(data))
        self.bash('selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.receipt.unlink()
        self.bash('selfhost_prepared_enter_flip "$SHA"', ok=False)
        self.receipt.symlink_to(self.repo / 'source')
        self.bash('selfhost_prepared_enter_flip "$SHA"', ok=False)

    def test_real_deploy_orchestration_builds_before_lock_and_defers_live_setup(self):
        (self.t / 'env').write_text('')
        (self.t / 'live').symlink_to(self.repo)
        self.script += '\n' + fn('cmd_deploy') + '\n' + fn('cutover_expected_source_commit')
        self.bash('''
ALLOW_DIRTY=0; RELEASE_POLICY_RESUME=0; LEASE_TRAIN_ACTIVE=0; LEASE_TARGET_SHA="$SHA"
V5_ENV="$T/env"; MASTER_LIVE_LINK="$T/live"
preflight_common() { :; }; explain_dirty_semantics() { :; }
lease_train_begin() { LEASE_TRAIN_ACTIVE=1; echo begin >>"$T/events"; }
selfhost_release_preflight() { [[ "$1" == "$SHA" ]]; }
assert_fix_trailers() { [[ "$1" == "$SHA" ]]; }
assert_p0_web_overlay_contained() { [[ "$1" == "$SHA" ]]; }
release_policy_bind_official_train_request() {
  ! flock -n "$SELFHOST_DEPLOY_LOCK" true
  echo bind >>"$T/events"
}
cutover_adopt_inflight_request() { :; }
ensure_selfhost_env_keys() { die premature-live-write; }
seed_web_assets_pool_from_live() { die premature-live-write; }
ensure_node_modules() { die premature-live-write; }
install_aux_units() { die premature-live-write; }
refresh_ccb_proxy_path() { die premature-live-write; }
ensure_model_authority() { die premature-live-write; }
assert_env_key_drift() { die premature-live-write; }
cmd_cutover() {
  ! flock -n "$SELFHOST_DEPLOY_LOCK" true
  [[ "$(cutover_expected_source_commit)" == "$SHA" ]]
  [[ "$SELFHOST_SPLIT_PREPARED" == 1 ]]
  echo cutover >>"$T/events"
}
lease_train_finish() { echo "$1" >>"$T/events"; }
INVOCATION_ID=fixture; LEASE_TRAIN_ID=fixture; OC_V5_LEASE_TRAIN_ID=fixture
LEASE_DB=/var/lib/openclaude-v5-selfhost/lease.db
timeout() {
  if [[ "$*" == "-k 1s 8s git -c safe.directory=* -C $REPO_ROOT ls-remote --exit-code origin refs/heads/feat/v5-selfhost" ]]; then
    echo bounded-tip >>"$T/tip-deadlines"
    command timeout "$@"
    return $?
  fi
  [[ "$*" == "3 systemctl --no-block start openclaude-v5-selfhost-lease-worker.service" ]] || exit 91
  echo wake >>"$T/events"; return 1
}
cmd_deploy
''')
        self.assertEqual((self.t / 'tip-deadlines').read_text().splitlines(), ['bounded-tip'] * 3)
        self.assertEqual((self.t / 'events').read_text().splitlines(),
                         ['begin', 'deploy-free', 'build', 'bind', 'cutover', 'committed', 'wake'])

    def test_busy_prepare_cannot_hold_flip_lock_for_build_duration(self):
        self.prepare()
        holder = self.spawn('''
selfhost_prepare_lock
touch "$T/artifact-held"
fixture_wait "$T/artifact-release"
''')
        self.wait_event('artifact-held')
        self.bash('''
(selfhost_prepared_enter_flip "$SHA") && exit 99
flock -n "$SELFHOST_DEPLOY_LOCK" true
''')
        (self.t / 'artifact-release').touch()
        self.finish(holder)


if __name__ == '__main__':
    unittest.main()
