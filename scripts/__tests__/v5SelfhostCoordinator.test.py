"""Offline recovery drill: real git objects, SQLite, locks and frozen Bash dispatch."""
import contextlib
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
import unittest
from unittest.mock import patch

HERE=Path(__file__).resolve().parent
SPEC=importlib.util.spec_from_file_location('coordinator',HERE.parent/'lib/v5-selfhost-coordinator.py')
c=importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(c)
RID='ls-20261218T120000Z-0123456789ab'


class Coordinator(unittest.TestCase):
    def setUp(self):
        t=tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.root=Path(t.name)
        self.base=self.root/'state'
        self.repo=self.root/'repo'
        self.live=self.root/'live'
        self.run=self.root/'run'
        for d in [self.repo,self.base,self.run,self.root/'release']:
            d.mkdir()
        self.live.symlink_to('release')
        m=patch.multiple(c,BASE=self.base,REPO=self.repo,LIVE=self.live,RUN=self.run)
        m.start()
        self.addCleanup(m.stop)
        self.db=sqlite3.connect(self.base/'lease.db')
        self.addCleanup(self.db.close)
        self.db.executescript("""
          CREATE TABLE train(resource,status);
          CREATE TABLE lease(id,resource,mode,status,owner_uid,want_sha,seq);
          CREATE TABLE pr_lease(id,resource,mode,status,owner_uid,want_pr,promoted_sha,promoted_lease_id,result_json);
          CREATE TABLE event(subject_id,event,actor,detail);
        """)
        c.git('init','-q','-b',c.BRANCH)
        c.git('config','user.email','fixture@example.invalid')
        c.git('config','user.name','fixture')
        c.git('config','commit.gpgsign','false')
        c.git('config','core.hooksPath','/dev/null')
        c.git('remote','add','origin','https://github.com/'+c.REMOTE+'.git')
        scripts=self.repo/'scripts'
        scripts.mkdir()
        (scripts/'v5-lease-lib.sh').write_text('true\n')
        (scripts/'lib').mkdir()
        (scripts/'lib'/'dependency.sh').write_text('x=42\n')
        self.worker=self.repo/c.ENTRY
        self.worker.write_text('exit 98\n')
        self.worker.chmod(0o755)
        self.old=self.commit('old')
        (self.live/'.complete').write_text(json.dumps(dict(sourceCommit=self.old)))
        self.worker.write_text("""
WORKER_LOCK="$TESTROOT/run/lease-worker.lock"
lease_live_committed_sha() { echo "$TEST_LIVE"; }
lease_remote_tip() { echo "$TEST_TIP"; }
dispatch_train() {
  if flock -n "$WORKER_LOCK" true; then exit 41; fi
  echo "$OC_V5_COORDINATOR_TARGET" >> "$TESTROOT/calls"
  return "${TEST_EXIT:-0}"
}
""")
        self.sha=self.commit('coordinator')
        self.head=self.sha
        self.pin()
        self.reset_db()

    def commit(self,msg):
        c.git('add','-A')
        c.git('commit','-qm',msg)
        return c.git('rev-parse','HEAD')

    def pin(self):
        self.tip=c.git('rev-parse','HEAD')
        c.git('update-ref','refs/remotes/origin/'+c.BRANCH,self.tip)

    def reset_db(self):
        self.db.executescript('DELETE FROM pr_lease;DELETE FROM lease;DELETE FROM event;DELETE FROM train;')
        proof=json.dumps(dict(prAutoMerge=dict(enabled=True,mergeMethod='squash',lockedHeadSha=self.head),
                              pr=dict(baseRef=c.BRANCH,headSha=self.head)))
        self.db.execute("INSERT INTO pr_lease VALUES (?,'deploy:selfhost','ride','promoted','3',41,?,?,?)",
                        (RID,self.sha,RID,proof))
        self.db.execute("INSERT INTO lease VALUES (?,'deploy:selfhost','ride','registered','3',?,1)",(RID,self.sha))
        self.db.execute("INSERT INTO event VALUES (?,'pr-auto-merged','worker:132',?)",
                        (RID,f'pr=#41 locked_head={self.head} method=squash state=clean'))
        self.db.commit()

    def prepare(self):
        with patch.object(c,'authenticate'):
            return c.prepare(self.old,self.tip,41,self.head)

    def test_real_archive_not_worktree(self):
        self.worker.write_text('exit 77')
        p,path=self.prepare()
        self.assertNotIn('exit 77',(path/c.ENTRY).read_text())
        self.assertEqual(stat.S_IMODE((path/c.ENTRY).stat().st_mode),0o555)
        self.assertEqual((p,path),self.prepare())
        self.assertEqual('registered',self.db.execute('SELECT status FROM lease').fetchone()[0])
        self.assertEqual(c.live_sha(),self.old)
        self.assertEqual(len(list((self.base/'coordinators').iterdir())),1)

    def test_attest(self):
        p,_=self.prepare()
        good=dict(state='MERGED',baseRefName=c.BRANCH,headRefOid=self.head,
                  mergeCommit=dict(oid=self.sha),statusCheckRollup=[dict(status='COMPLETED',conclusion='SUCCESS')])
        actual=c.call
        response={}
        def call(*args,**kw):
            if args[0]=='gh':
                return json.dumps(response)
            if args[1]=='ls-remote':
                return self.tip+'\trefs/heads/'+c.BRANCH
            return actual(*args,**kw)
        with patch.object(c,'call',call):
            for bad in [dict(state='OPEN'),dict(baseRefName='other'),dict(headRefOid=self.old),
                        dict(mergeCommit=dict(oid=self.old)),dict(statusCheckRollup=[]),
                        dict(statusCheckRollup=[dict(status='COMPLETED',conclusion='FAILURE')]),
                        dict(statusCheckRollup=[dict(status='IN_PROGRESS')])]:
                response={**good,**bad}
                with self.assertRaises(ValueError):
                    c.authenticate(p)
            response=good
            c.authenticate(p)

    def test_lease_evidence(self):
        for sql in ["DELETE FROM event","UPDATE event SET actor='other'",
                    "UPDATE lease SET status='cancelled'","UPDATE lease SET owner_uid='5'",
                    "UPDATE pr_lease SET status='waiting'","UPDATE pr_lease SET resource='deploy:other'",
                    "UPDATE pr_lease SET want_pr=999","UPDATE lease SET want_sha='bad'"]:
            self.reset_db()
            self.db.execute(sql)
            self.db.commit()
            self.assertIsNone(self.prepare(),sql)

    def test_barriers(self):
        for sql in ["INSERT INTO train VALUES ('deploy:selfhost','running')",
                    "INSERT INTO lease(resource,status) VALUES ('deploy:selfhost','granted')"]:
            self.reset_db()
            self.db.execute(sql)
            self.db.commit()
            with self.assertRaises(ValueError):
                self.prepare()
        self.reset_db()
        for path in ('coordinator.disabled','dual-slot-recovery-required.json','release-policy/unresolved.json'):
            f=self.base/path
            f.parent.mkdir(exist_ok=True)
            f.symlink_to(self.base/'missing')
            with self.assertRaises(ValueError):
                self.prepare()
            f.unlink()

    def test_drift(self):
        (self.repo/'README').write_text('unrelated')
        self.commit('unrelated')
        self.pin()
        self.assertIsNotNone(self.prepare())
        self.worker.write_text('exit 1')
        self.commit('new worker')
        self.pin()
        self.assertIsNone(self.prepare())
        with self.assertRaises(ValueError):
            c.select(self.sha,self.tip)

    def test_mixed_build(self):
        self.head=self.old
        self.reset_db()
        with self.assertRaisesRegex(ValueError,'tested scripts differ'):
            self.prepare()

    def test_bad_archive(self):
        (self.repo/'scripts/link').symlink_to('/dev/null')
        commit=self.commit('bad')
        with self.assertRaises(ValueError):
            c.inventory(commit)

    def test_denies_tamper_and_expiry(self):
        _,path=self.prepare()
        with patch.object(c.time,'time',return_value=c.time.time()+c.MAX_AGE+10):
            with self.assertRaises(ValueError):
                self.prepare()
        worker=path/c.ENTRY
        worker.chmod(0o755)
        worker.write_text('exit 0')
        worker.chmod(0o555)
        with self.assertRaisesRegex(ValueError,'drift'):
            self.prepare()

    @contextlib.contextmanager
    def owner(self):
        with (self.run/'lease-worker.lock').open('w') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            os.dup2(lock.fileno(),212)
            try:
                with patch.dict(os.environ,TESTROOT=str(self.root),TEST_LIVE=self.old,TEST_TIP=self.tip,TEST_EXIT='0'):
                    yield
            finally:
                os.close(212)

    def test_dispatch_under_sole_writer(self):
        p,path=self.prepare()
        with self.owner():
            self.assertEqual(c.launch(p,path,self.old,self.tip),0)
        self.assertEqual((self.root/'calls').read_text(),self.tip+'\n')
        self.assertIsNotNone(self.prepare())

    def test_no_replay_after_failure(self):
        p,path=self.prepare()
        with self.owner(), patch.dict(os.environ,TEST_EXIT='8'):
            self.assertEqual(c.launch(p,path,self.old,self.tip),1)
        self.assertEqual((self.root/'calls').read_text(),self.tip+'\n')
        with self.assertRaisesRegex(ValueError,'unconfirmed'):
            self.prepare()

    def test_final_confirmation_requires_both_locks_and_current_ride(self):
        p,path=self.prepare()
        marker=path.parent/(p.sha+'.unconfirmed')
        marker.write_text(f'{p.ride} {self.old} {self.tip}\n')
        with self.owner(), (self.run/'deploy.lock').open('w') as du:
            # FD 8 may be in use by the runner. Map the fixture's actual FD.
            actual=c.lock
            with patch.object(c,'lock',lambda fd,name: actual(du.fileno() if fd==8 else fd,name)):
                with self.assertRaisesRegex(ValueError,'not held'):
                    c.confirm(p.sha,self.old,self.tip)
                fcntl.flock(du,fcntl.LOCK_EX|fcntl.LOCK_NB)
                c.confirm(p.sha,self.old,self.tip)
                with self.assertRaises(ValueError):
                    c.confirm(p.sha,self.old,self.old)
                self.db.execute("UPDATE lease SET status='cancelled'")
                self.db.commit()
                with self.assertRaisesRegex(ValueError,'no longer active'):
                    c.confirm(p.sha,self.old,self.tip)

    def test_launch_marker_accepted_by_confirm(self):
        p,path=self.prepare()
        # Run real launch() so the .unconfirmed file is produced by launch() itself,
        # not hand-crafted in the test fixture.
        with self.owner(), patch.dict(os.environ,TEST_EXIT='8'):
            self.assertEqual(c.launch(p,path,self.old,self.tip),1)
        with self.owner(), (self.run/'deploy.lock').open('w') as du:
            fcntl.flock(du,fcntl.LOCK_EX|fcntl.LOCK_NB)
            actual=c.lock
            with patch.object(c,'lock',lambda fd,name: actual(du.fileno() if fd==8 else fd,name)):
                c.confirm(p.sha,self.old,self.tip)
                marker=path.parent/(p.sha+'.unconfirmed')
                marker.write_text(f'{p.ride} {self.old} {self.tip}\\n')
                with self.assertRaisesRegex(ValueError,'handoff scope drift'):
                    c.confirm(p.sha,self.old,self.tip)

    def test_cancel_after_freeze(self):
        p,_=self.prepare()
        self.db.execute("UPDATE lease SET status='cancelled'")
        self.db.commit()
        with self.assertRaises(ValueError):
            c.revalidate(p,self.old,self.tip)


if __name__=='__main__':
    unittest.main(verbosity=2)
