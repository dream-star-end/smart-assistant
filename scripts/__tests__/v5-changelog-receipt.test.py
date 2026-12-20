"""Run: python3 -B scripts/__tests__/v5-changelog-receipt.test.py"""
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import unittest

LIB = Path(__file__).resolve().parents[1] / 'lib'
PRELUDE = (LIB / 'v5-validation-receipt.py').read_text().split('if __name__ ==', 1)[0]
REMOTE = PRELUDE + (LIB / 'v5-changelog-receipt.py').read_text()
SOURCE = 'a' * 40
OWNER = '1' * 24
NONCE = '2' * 32
NEW, EARLIER, REMOVED = ('3' * 64, '4' * 64, '5' * 64)
BUILT = '20261220-033000'
DAY = '2026-12-06'

HOLDER = '''
import fcntl, json, os, sys, time
from pathlib import Path
lock, owner, admission = sys.argv[1:]
fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
if fd != 9:
    os.dup2(fd, 9)
    os.close(fd)
fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
meta = Path(lock + '.meta')
meta.write_text(json.dumps(dict(deploy_id=owner, remote_pid=os.getpid(), started_at=time.time(), ttl=60)))
meta.chmod(0o600)
Path(lock + '.admission-nonce').write_text(admission)
print('ready', flush=True)
sys.stdin.read()
'''


@unittest.skipUnless(Path('/proc/self/fdinfo').exists(), 'requires Linux flock observation')
class ChangelogReceipt(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.lock = self.root / 'lock'
        self.holder = subprocess.Popen(
            [sys.executable, '-c', HOLDER, str(self.lock), OWNER, NONCE],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.holder.communicate, input='', timeout=4)
        self.assertTrue(select.select([self.holder.stdout], [], [], 5)[0])
        self.assertEqual(self.holder.stdout.readline().strip(), 'ready')
        self.active = self.root / ('rel-' + SOURCE[:9] + '-' + BUILT)
        self.active.mkdir(mode=0o755)
        self.marker = self.active / '.complete'
        self.marker.write_text(json.dumps(dict(schemaVersion=2, sourceCommit=SOURCE, builtAt=BUILT)))
        self.log = self.active / 'changelog.json'
        self.write_log([
            dict(version='1.0.2.1', channel='preview'),
            dict(version='1.0.2.0', channel='public', publication=dict(id=NEW)),
            dict(version='1.0.1.0', channel='public', publication=dict(id=EARLIER)),
            dict(version='1.0.0.0', channel='public'),
        ])
        self.target = self.root / '.changelog-published.json'

    def write_log(self, entries):
        self.log.write_text(json.dumps(dict(schemaVersion=2, releases=entries)))

    def invoke(self, expected=NEW, owner=OWNER, admission=NONCE, source=SOURCE,
               active=None, ok=True):
        result = subprocess.run(
            [sys.executable, '-', str(self.root), str(active or self.active), owner,
             str(self.lock), admission, source, expected],
            input=REMOTE, capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0 if ok else 1, result.stderr)
        if not ok:
            self.assertIn('changelog publication refused:', result.stderr)

    def test_first_success_only_admits_latest_and_retains_old_dates(self):
        before = {p.name: p.read_bytes() for p in self.active.iterdir()}
        self.invoke(expected='-')
        self.assertFalse(self.target.exists())
        tz = timezone(timedelta(hours=8))
        started = datetime.now(tz).date().isoformat()
        self.invoke()
        first = json.loads(self.target.read_text())
        self.assertEqual(set(first['published']), {NEW})
        self.assertIn(first['published'][NEW], {started, datetime.now(tz).date().isoformat()})
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o644)
        self.target.write_text(json.dumps(dict(schemaVersion=1, published={
            NEW: DAY, EARLIER: DAY, REMOVED: DAY})))
        self.invoke()
        self.assertEqual(json.loads(self.target.read_text()), dict(
            schemaVersion=1, published={NEW: DAY, EARLIER: DAY}))
        inode = self.target.stat().st_ino
        self.invoke()
        self.assertEqual(self.target.stat().st_ino, inode)
        self.assertEqual({p.name: p.read_bytes() for p in self.active.iterdir()}, before)

    def test_rollback_can_only_intersect_previously_published_ids(self):
        self.target.write_text(json.dumps(dict(schemaVersion=1, published={EARLIER: DAY, REMOVED: DAY})))
        self.invoke(expected='-')
        self.assertEqual(json.loads(self.target.read_text())['published'], {EARLIER: DAY})
        self.write_log([dict(version='1.0.0.0', channel='public')])
        self.invoke(expected='-')
        self.assertEqual(json.loads(self.target.read_text())['published'], {})
        self.target.write_text(json.dumps(dict(schemaVersion=1, published={EARLIER: DAY})))
        self.log.write_text(json.dumps(dict(currentVersion='v1.0.5', releases=[])))
        self.invoke(ok=False)
        self.invoke(expected='-')
        self.assertEqual(json.loads(self.target.read_text())['published'], {})

    def test_stale_owner_nonce_wrong_source_and_wrong_id_never_write(self):
        for bad in [dict(owner='wrong'), dict(admission='wrong'),
                    dict(source=SOURCE[:-1] + 'f'), dict(expected=EARLIER),
                    dict(expected=REMOVED)]:
            self.invoke(ok=False, **bad)
        self.holder.terminate()
        self.holder.wait(timeout=4)
        self.invoke(ok=False)
        self.assertFalse(self.target.exists())

    def test_unsafe_paths_and_invalid_inputs_preserve_receipt(self):
        self.invoke()
        original = self.target.read_bytes()
        alias = self.root / 'alias'
        alias.symlink_to(self.active, target_is_directory=True)
        self.invoke(active=alias, ok=False)
        self.invoke(active=str(self.active) + '/../' + self.active.name, ok=False)
        for path in [self.marker, self.log]:
            saved = self.root / path.name
            path.rename(saved)
            self.invoke(ok=False)
            path.symlink_to(saved)
            self.invoke(ok=False)
            path.unlink()
            saved.rename(path)
            path.chmod(0o666)
            self.invoke(ok=False)
            path.chmod(0o644)
        self.write_log([dict(version='1.0.2.1', channel='preview', publication=dict(id=NEW))])
        self.invoke(ok=False)
        self.assertEqual(self.target.read_bytes(), original)

    def test_bad_receipt_is_never_silently_reset(self):
        self.target.write_text(json.dumps(dict(schemaVersion=1, published={EARLIER: '2026-02-30'})))
        original = self.target.read_bytes()
        self.invoke(ok=False)
        self.assertEqual(self.target.read_bytes(), original)
        self.target.unlink()
        victim = self.root / 'not-a-receipt'
        self.target.symlink_to(victim)
        self.invoke(ok=False)
        self.assertTrue(self.target.is_symlink())
        self.assertFalse(victim.exists())


if __name__ == '__main__':
    unittest.main()
