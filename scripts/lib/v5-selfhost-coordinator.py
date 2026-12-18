#!/usr/bin/python3
"""Selfhost coordinator snapshots. No checkout, ref updates, train or lease writes.

This is an early *dispatch* handoff only. The installed worker remains the sole
owner of PR resolution, recovery and delivery. Only an already tested, promoted
and still registered protected merge can supply the next dispatch implementation.
"""
import argparse
import contextlib
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple

BASE = Path('/var/lib/openclaude-v5-selfhost')
REPO = Path('/opt/openclaude/openclaude-v5-selfhost')
LIVE = Path('/opt/openclaude/openclaude-v5-selfhost-live')
RUN = Path('/run/openclaude-v5-selfhost')
BRANCH = 'feat/v5-aurora-rewrite'
REMOTE = 'dream-star-end/smart-assistant'
ENTRY = 'scripts/v5-lease-worker.sh'
# Only these paths may *trigger* an early handoff. No load from the worktree.
TRIGGERS = (ENTRY, 'scripts/v5-selfhost-dual-slot-lib.sh',
            'scripts/v5-selfhost-remote-relay-lib.sh',
            'scripts/lib/v5-selfhost-batch-admission.sh',
            'scripts/lib/v5-selfhost-flip-capacity.sh',
            'scripts/lib/v5-selfhost-fenced-accounting.sh')
HEX = re.compile('[a-f0-9]{40}')
ID = re.compile(r'ls-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}')
MAX_AGE = 6 * 3600
MAX_FILES = 2048
MAX_BYTES = 64 * 1024 * 1024


def require(ok, why):
    if not ok:
        raise ValueError(why)


def call(*cmd, timeout=10):
    # Do not log GH output, URLs with credentials, raw subprocess errors or SQL.
    result = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    require(not result.returncode, 'failed: ' + Path(cmd[0]).name)
    return result.stdout.decode().strip()


def git(*args):
    return call('git', '--no-replace-objects', '-C', str(REPO), *args)


class Proof(NamedTuple):
    source: str
    ride: str
    pr: int
    head: str
    sha: str


def candidates(db):
    # Require actual worker merge, not a manually merged or stale PR registration.
    rows = db.execute("""
      SELECT p.id,l.id,p.want_pr,json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha'),p.promoted_sha
        FROM pr_lease p JOIN lease l ON l.id=p.promoted_lease_id AND l.want_sha=p.promoted_sha
       WHERE p.status='promoted' AND p.resource='deploy:selfhost' AND p.mode='ride'
         AND l.resource=p.resource AND l.mode='ride' AND l.status='registered'
         AND l.owner_uid=p.owner_uid
         AND json_extract(p.result_json,'$.prAutoMerge.enabled')=1
         AND json_extract(p.result_json,'$.prAutoMerge.mergeMethod')='squash'
         AND json_extract(p.result_json,'$.pr.baseRef')=?
         AND json_extract(p.result_json,'$.pr.headSha')=json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')
         AND EXISTS (SELECT 1 FROM event e WHERE e.subject_id=p.id AND e.event='pr-auto-merged'
           AND e.actor GLOB 'worker:[0-9]*'
           AND e.detail IN ('pr=#'||p.want_pr||' locked_head='||json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')||' method=squash state=clean',
                            'pr=#'||p.want_pr||' locked_head='||json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')||' method=squash state=unstable',
                            'pr=#'||p.want_pr||' locked_head='||json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')||' method=squash state=has_hooks'))
       ORDER BY l.seq DESC LIMIT 64""", (BRANCH,))
    for row in rows:
        p = Proof(*row)
        if (ID.fullmatch(p.source) and ID.fullmatch(p.ride) and HEX.fullmatch(p.head)
                and HEX.fullmatch(p.sha) and 0 < p.pr < 10**10):
            yield p


def idle(db):
    for path in (BASE/'release-policy/unresolved.json', BASE/'dual-slot-recovery-required.json',
                 BASE/'coordinator.disabled'):
        try:
            path.lstat()
        except FileNotFoundError:
            continue
        raise ValueError('recovery/disable barrier')
    require(not db.execute("""SELECT 1 FROM train WHERE resource='deploy:selfhost'
             AND status NOT IN ('committed','failed')
             UNION ALL SELECT 1 FROM lease WHERE resource='deploy:selfhost' AND status='granted' LIMIT 1""").fetchone(),
            'train or drive in progress')


@contextlib.contextmanager
def database():
    with contextlib.closing(sqlite3.connect((BASE/'lease.db').as_uri()+'?mode=ro', uri=True, timeout=1)) as db:
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        idle(db)
        yield db


def live_sha():
    require(LIVE.is_symlink(), 'not a release link')
    sha = json.loads((LIVE/'.complete').read_bytes())['sourceCommit']
    require(HEX.fullmatch(sha), 'bad live SHA')
    return sha


def fingerprint(sha):
    return git('ls-tree', '-r', sha, '--', *TRIGGERS)


def select(live, tip, pr=None):
    require(HEX.fullmatch(live) and HEX.fullmatch(tip) and live_sha()==live, 'live generation changed')
    with database() as db:
        rides = list(candidates(db))
    if not rides or live==tip:
        return None
    latest = fingerprint(tip)
    if latest == fingerprint(live):
        return None
    for p in rides:
        if pr is not None and p.pr != pr:
            continue
        if fingerprint(p.sha) != latest:
            continue
        parents = git('rev-list','--parents','-1',p.sha).split()
        if len(parents)!=2 or fingerprint(parents[1]) == latest:
            continue
        # A worker must never select an older gate or an unrelated commit
        # that merely happens to include a gate change.
        git('merge-base','--is-ancestor',live,p.sha)
        git('merge-base','--is-ancestor',p.sha,tip)
        return p
    return None


def authenticate(p):
    require(git('remote','get-url','origin') == 'https://github.com/'+REMOTE+'.git', 'wrong remote')
    info = json.loads(call('gh','pr','view',str(p.pr),'--repo',REMOTE,'--json',
                           'state,baseRefName,headRefOid,mergeCommit,statusCheckRollup', timeout=18))
    require(info['state']=='MERGED' and info['baseRefName']==BRANCH and info['headRefOid']==p.head
            and info['mergeCommit']['oid']==p.sha, 'PR identity mismatch')
    checks = info['statusCheckRollup']
    require(0 < len(checks) < 100 and any(c.get('conclusion')=='SUCCESS' for c in checks)
            and all((c.get('status')=='COMPLETED' and c.get('conclusion') in ('SUCCESS','SKIPPED'))
                    or (c.get('__typename')=='StatusContext' and c.get('state')=='SUCCESS') for c in checks),
            'incomplete or non-green checks')
    # Verify the protected tip independently of any writable remote-tracking ref.
    current = call('git','ls-remote','--exit-code','https://github.com/'+REMOTE+'.git','refs/heads/'+BRANCH)
    require(current == git('rev-parse','refs/remotes/origin/'+BRANCH)+'\trefs/heads/'+BRANCH, 'remote drift')


def inventory(sha):
    # Materialize Git blobs (not git archive, which honors export-subst/ignore).
    # Include the complete scripts closure. No symlinks, submodules or generated code.
    files = {}
    for line in git('ls-tree','-r',sha,'--','scripts').splitlines():
        meta, name = line.split('\t')
        mode, kind, oid = meta.split()
        require(kind=='blob' and mode in ('100644','100755') and HEX.fullmatch(oid)
                and re.fullmatch(r'scripts/[a-zA-Z0-9_./+@-]+', name)
                and '..' not in Path(name).parts and str(Path(name))==name, 'invalid capsule path')
        files[name] = (oid, 0o555 if mode=='100755' else 0o444)
    require(ENTRY in files and 'scripts/v5-lease-lib.sh' in files and len(files)<=MAX_FILES, 'invalid closure')
    return files


def blob_hash(data):
    return hashlib.sha1(b'blob '+str(len(data)).encode()+b'\0'+data).hexdigest()


def build(path, files):
    ids = ''.join(oid+'\n' for oid,_ in files.values()).encode()
    result = subprocess.run(['git','--no-replace-objects','-C',str(REPO),'cat-file','--batch'],
                            input=ids,capture_output=True,timeout=20,check=True)
    require(len(result.stdout) < MAX_BYTES, 'oversize coordinator')
    stream = io.BytesIO(result.stdout)
    for name,(oid,mode) in files.items():
        got, kind, size = stream.readline().decode().split()
        require(got==oid and kind=='blob', 'blob mismatch')
        data = stream.read(int(size))
        require(stream.read(1)==b'\n' and blob_hash(data)==oid, 'blob corrupt')
        file = path/name
        file.parent.mkdir(parents=True, exist_ok=True)
        with file.open('xb') as f:
            f.write(data)
        file.chmod(mode)
    for name in TRIGGERS:
        if name in files:
            call('/bin/bash','-n',str(path/name))


def trusted(path, mode):
    s = path.lstat()
    require(s.st_uid==os.geteuid() and s.st_mode==mode, 'unsealed '+path.name)
    if stat.S_ISREG(mode):
        require(s.st_nlink==1, 'hardlink')


def verify(path, files, proof):
    dirs = {path}
    for name in files:
        dirs.update((path/name).parents)
    for d in dirs:
        if d==path or path in d.parents:
            trusted(d,stat.S_IFDIR|0o555)
    trusted(path/'proof.json',stat.S_IFREG|0o444)
    saved = json.loads((path/'proof.json').read_bytes())
    require(saved['binding']==proof and 0 <= time.time()-saved['issued'] < MAX_AGE, 'stale coordinator proof')
    for name,(oid,mode) in files.items():
        f = path/name
        trusted(f,stat.S_IFREG|mode)
        require(blob_hash(f.read_bytes())==oid, 'snapshot drift')
    require({str(f.relative_to(path)) for f in path.rglob('*') if f not in dirs}
            == set(files)|{'proof.json'}, 'unexpected snapshot content')


def freeze(root, proof, files):
    target = root/proof['sha']
    if not target.exists():
        require(not target.is_symlink(), 'unsafe target')
        with tempfile.TemporaryDirectory(prefix='.building-',dir=root) as work:
            staging=Path(work)/'capsule'
            staging.mkdir()
            build(staging,files)
            f=staging/'proof.json'
            f.write_text(json.dumps(dict(binding=proof,issued=int(time.time())),sort_keys=True)+'\n')
            f.chmod(0o444)
            for d in staging.rglob('*'):
                if d.is_dir():
                    d.chmod(0o555)
            staging.chmod(0o555)
            verify(staging,files,proof)
            staging.rename(target)
    verify(target,files,proof)
    return target


def lock(fd, path):
    st = os.fstat(fd)
    on_disk = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink==1 and st.st_uid==os.geteuid()
            and os.path.samestat(st,on_disk), 'invalid lock')
    require(re.search(r'^lock:\s+\d+: FLOCK +ADVISORY +WRITE .* 0 EOF$',
                      Path(f'/proc/self/fdinfo/{fd}').read_text(),re.M),
            'required lock not held')
    fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)


def revalidate(p, live, tip):
    require(live_sha()==live and git('rev-parse','refs/remotes/origin/'+BRANCH)==tip, 'generation moved')
    with database() as db:
        require(p in candidates(db), 'ride no longer active')


def prepare(live, tip, pr=None, head=None):
    p = select(live,tip,pr)
    if p is None:
        return None
    require(not head or head==p.head, 'locked SHA mismatch')
    root=BASE/'coordinators'
    root.mkdir(mode=0o700,exist_ok=True)
    trusted(root,stat.S_IFDIR|0o700)
    if (root/(p.sha+'.unconfirmed')).exists():
        raise ValueError('unconfirmed previous handoff; inspect before retry')
    proof = {**p._asdict(), 'live':live, 'version':1}
    files = inventory(p.sha)
    if not (root/p.sha).exists():
        authenticate(p)
        # GitHub PR heads may already be gone from the local feature branch.
        if subprocess.run(['git','--no-replace-objects','-C',str(REPO),'cat-file','-e',p.head+'^{commit}'],
                          stderr=subprocess.DEVNULL).returncode:
            git('fetch','--no-tags','--no-write-fetch-head','origin','refs/pull/'+str(p.pr)+'/head')
        require(inventory(p.head)==files, 'tested scripts differ from protected merge')
    path = freeze(root,proof,files)
    revalidate(p,live,tip)
    return p, path


def confirm(sha,live,tip):
    # Called only *after* normal joint admission and deploy.lock acquisition.
    # No remote access, authentication retry, lock acquisition or snapshot build.
    lock(212,RUN/'lease-worker.lock')
    lock(8,RUN/'deploy.lock')
    require(HEX.fullmatch(sha) and HEX.fullmatch(tip) and HEX.fullmatch(live),'invalid handoff')
    root=BASE/'coordinators'
    trusted(root,stat.S_IFDIR|0o700)
    path=root/sha
    trusted(path,stat.S_IFDIR|0o555)
    trusted(path/'proof.json',stat.S_IFREG|0o444)
    receipt=json.loads((path/'proof.json').read_bytes())
    proof=receipt['binding']
    require(proof['sha']==sha and proof['live']==live and proof['version']==1
            and 0 <= time.time()-receipt['issued'] < MAX_AGE, 'stale handoff')
    p=Proof(*(proof[k] for k in Proof._fields))
    require((root/(sha+'.unconfirmed')).read_text()==f'{p.ride} {live} {tip}\\n','handoff scope drift')
    revalidate(p,live,tip)


# The installed process owns the whole tick and its PR resolution/outbox. Only
# the dispatch function is handed off. Its native joint.admission -> deploy.lock,
# governor, CI, capacity, FF, lease transaction and executor are unchanged.
DISPATCH = r'''
set -euo pipefail
source "$1"
[[ "$WORKER_LOCK" -ef /proc/$$/fd/212 ]] && flock -n 212 || exit 79
[[ "$(lease_live_committed_sha)" == "$2" ]] || exit 79
[[ "$(lease_remote_tip)" == "$3" ]] || exit 79
export OC_V5_COORDINATOR_TARGET="$3" OC_V5_COORDINATOR_LIVE="$2" OC_V5_COORDINATOR_SHA="$4"
dispatch_train
'''


def launch(p, path, live, tip):
    marker = path.parent/(p.sha+'.unconfirmed')
    # A timeout, power loss or nonzero exit disarms this candidate. Never run
    # another dispatcher inside a failed tick. Live resumes on the next tick.
    with marker.open('x') as f:
        f.write(f'{p.ride} {live} {tip}\n')
        f.flush()
        os.fsync(f.fileno())
    print(f'[coordinator] handoff pr={p.pr} SHA={p.sha} live={live} target={tip}',flush=True)
    done=subprocess.run(['/bin/bash','--norc','-c',DISPATCH,'coordinator',str(path/ENTRY),live,tip,p.sha],
                        pass_fds=(212,),env={**os.environ,'PYTHONDONTWRITEBYTECODE':'1'})
    if done.returncode:
        print('[coordinator] handoff failed; disarmed, no second dispatch',file=sys.stderr)
        return 1
    marker.unlink()
    return 0


def run(live, pr=None, head=None, stage_only=False):
    require(os.geteuid()==0, 'selfhost root only')
    lock(212,RUN/'lease-worker.lock')
    tip=git('rev-parse','refs/remotes/origin/'+BRANCH)
    try:
        chosen=prepare(live,tip,pr,head)
    except (OSError,ValueError,TypeError,KeyError,sqlite3.Error,subprocess.SubprocessError) as e:
        if stage_only:
            raise
        reason = str(e) if type(e) is ValueError else type(e).__name__
        print(f'[coordinator] live retained: {reason}',file=sys.stderr)
        return 3
    if not chosen:
        return 3
    p,path=chosen
    if stage_only:
        print(json.dumps(dict(pr=p.pr,head=p.head,sha=p.sha,ride=p.ride,live=live,root=str(path))))
        return 0
    # Earlier workers do not know the final under-lock confirmation contract.
    # They can be staged for a supervised first transition, not auto-dispatched.
    if b'--confirm-coordinator' not in (path/ENTRY).read_bytes():
        return 3
    return launch(p,path,live,tip)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--live',required=True)
    parser.add_argument('--stage-pr',type=int)
    parser.add_argument('--head')
    parser.add_argument('--confirm-coordinator',nargs=2,metavar=('SHA','TIP'))
    a=parser.parse_args()
    if a.stage_pr is None:
        require(os.geteuid()==0 and re.fullmatch('[a-f0-9]{32}',os.environ.get('INVOCATION_ID',''))
                and Path(__file__).samefile(LIVE/'scripts/lib/v5-selfhost-coordinator.py'),
                'not the installed coordinator')
    if a.confirm_coordinator:
        require(a.stage_pr is None and a.head is None,'mixed modes')
        sha,tip=a.confirm_coordinator
        confirm(sha,a.live,tip)
        return 0
    require((a.stage_pr is None and a.head is None) or
            (a.stage_pr and a.stage_pr>0 and HEX.fullmatch(a.head or '')), 'stage requires PR + exact head')
    return run(a.live,a.stage_pr,a.head,a.stage_pr is not None)


if __name__=='__main__':
    try:
        sys.exit(main())
    except (OSError,ValueError,TypeError,KeyError,sqlite3.Error,subprocess.SubprocessError) as e:
        msg = str(e) if type(e) is ValueError else type(e).__name__
        print(f'[coordinator] refused: {msg}',file=sys.stderr)
        # Distinct from 3 (no candidate). Unexpected failures never authorize
        # the candidate or a second attempt.
        sys.exit(79)
