"""OCV5-1466: metadata only. No checkout, dependency install, remote shell or artifacts.

Serve only via a trusted forced command on a disposable, offline guest. Its
launcher provisions the exact index, dependencies and root permit together
and destroys the guest after one connection (also on disconnect/timeout).
"""
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time

PROFILES = {
    'root-ts': ['node_modules/.bin/tsc', '-b'],
    'web-ts': ['npm', 'run', 'typecheck', '--workspace', 'packages/web-react'],
    'web-build': ['npm', 'run', 'build', '--workspace', 'packages/web-react'],
    'gateway': ['node', 'packages/cli/scripts/build-container-gateway.mjs'],
    'protocol': ['npm', 'run', 'test:protocol'],
    'kernel': ['npm', 'run', 'test:kernel'],
    'client-core': ['npm', 'run', 'test:client-core'],
    'channels': ['npm', 'run', 'test:channels'],
}
SOURCE = Path('/work/source')
SCRIPT = Path('/usr/local/libexec/v5_pool_peer.py')
SEED = SCRIPT.with_name('pool-root-seed.gz')
HELPER = SCRIPT.with_name('build-v5-worktree-tsc-seed.mjs')
STATE = Path('/run/oc-v5-pool')
PATH = '/usr/local/bin:/usr/bin:/bin'
NULL = subprocess.DEVNULL
TTL = 780


def need(condition):
    if not condition:
        raise ValueError('not eligible')


def unique(pairs):
    doc = dict(pairs)
    need(len(doc) == len(pairs))
    return doc


def snapshot(allow_dirty=False):
    # Keep the personal host's Node PATH but never inherit a GIT_DIR, alternate
    # index, credential helper, NODE_OPTIONS or caller npm configuration.
    env = {'PATH': os.environ.get('PATH', PATH), 'GIT_TERMINAL_PROMPT': '0',
           'GIT_NO_LAZY_FETCH': '1', 'GIT_CONFIG_NOSYSTEM': '1',
           'GIT_CONFIG_GLOBAL': '/dev/null', 'npm_config_offline': 'true', 'npm_config_logs_max': '0'}

    def out(*args):
        return subprocess.check_output(args, env=env, stdin=NULL, stderr=NULL, timeout=15).rstrip(b'\n')

    git = ['/usr/bin/git', '-c', 'safe.directory=' + str(Path.cwd()),
           '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']
    need(not out(*git, 'rev-parse', '--show-prefix'))
    # git write-tree takes index.lock even with a populated cache-tree.
    # Concurrent observers must not collide with one another or git add.
    index = Path(os.fsdecode(out(*git, 'rev-parse', '--git-path', 'index')))
    index_stat = index.lstat()
    need(stat.S_ISREG(index_stat.st_mode))
    initial = index.read_bytes()
    with tempfile.TemporaryDirectory() as temp:
        private = Path(temp, 'index')
        private.write_bytes(initial)
        # Git uses the index timestamp to recheck same-tick, equal-size edits.
        # A fresh timestamp on the copy can make a dirty file look clean.
        os.utime(private, ns=(index_stat.st_atime_ns, index_stat.st_mtime_ns))
        env['GIT_INDEX_FILE'] = str(private)
        pin = inspect_index(out, git, allow_dirty=allow_dirty)
    need(index.read_bytes() == initial)
    return pin


def inspect_index(out, git, allow_dirty=False):
    def check_others():
        others = out(*git, 'ls-files', '-z', '--others', '--exclude-standard')
        if others:
            # Only the worktree manager's root metadata, never a link or glob.
            stamp = Path('.v5-worktree-cache.json')
            need(others == os.fsencode(stamp) + b'\0' and stat.S_ISREG(stamp.lstat().st_mode))

    base = out(*git, 'rev-parse', '--verify', 'HEAD')
    # Honor neither assume-unchanged nor skip-worktree as evidence of equality.
    need(all(not f or f.startswith(b'H ') for f in out(*git, 'ls-files', '-v', '-z').split(b'\0')))
    if allow_dirty:
        # Stage uncommitted working tree files strictly inside the private temp
        # index (respecting .gitignore) and exclude the worktree stamp file.
        out(*git, 'add', '-A')
        out(*git, 'rm', '--cached', '--ignore-unmatch', '-q', '--', '.v5-worktree-cache.json')
    tree = out(*git, 'write-tree')
    need(all(re.fullmatch(b'[a-f0-9]{40}', value) for value in (base, tree)))
    check_others()
    out(*git, 'diff', '--quiet', '--no-ext-diff', '--ignore-submodules=none', '--')
    lock = Path('package-lock.json')
    need(not lock.is_symlink() and out(*git, 'rev-parse', ':package-lock.json') ==
         out(*git, 'hash-object', '--no-filters', str(lock)))
    ts = json.loads(Path('node_modules/typescript/package.json').read_bytes())['version']
    node, npm = (out(cmd, '--version').decode('ascii') for cmd in ('node', 'npm'))
    need(all(re.fullmatch(r'v?\d+\.\d+\.\d+[\w.+-]{0,48}', v) for v in (node, npm, ts)))
    if allow_dirty:
        # Reject concurrent edits or newly created untracked files during snapshot.
        check_others()
        out(*git, 'diff', '--quiet', '--no-ext-diff', '--ignore-submodules=none', '--')
    need(tree == out(*git, 'write-tree') and base == out(*git, 'rev-parse', 'HEAD'))
    return dict(tree=tree.decode(), base=base.decode(), lock=sha256(lock.read_bytes()).hexdigest(),
                node=node, npm=npm, ts=ts)


def parse(line):
    need(len(line) <= 2048 and line.endswith(b'\n'))
    doc = json.loads(line.decode('ascii'), object_pairs_hook=unique)
    need(type(doc) is dict and set(doc) == {'v', 'nonce', 'profile', 'snapshot'})
    need(type(doc['v']) is int and doc['v'] == 1 and doc['profile'] in PROFILES)
    need(re.fullmatch('[a-f0-9]{32}', doc['nonce']) and type(doc['snapshot']) is dict)
    return doc


def owned(path, claim=False):
    for parent in path.parents:
        st = parent.lstat()
        need(stat.S_ISDIR(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022)
    st = path.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and st.st_nlink == 1)
    if claim:
        need(st.st_gid == os.getegid() and stat.S_IMODE(st.st_mode) == 0o660)
    else:
        need(not st.st_mode & 0o022)
    return st


def authorize(req):
    need(min(os.getuid(), os.geteuid(), os.getgid(), os.getegid()) > 0 and 0 not in os.getgroups())
    need(Path(__file__) == SCRIPT and SOURCE.resolve(strict=True) == SOURCE)
    owned(SCRIPT)
    need({p.name for p in Path('/sys/class/net').iterdir()} == {'lo'})
    permit = STATE / 'guest.json'
    need(owned(permit).st_size <= 2048)
    doc = json.loads(permit.read_bytes(), object_pairs_hook=unique)
    need(type(doc['v']) is int and re.fullmatch('[a-f0-9]{32}', doc.pop('job')))
    need(doc.pop('boot') == Path('/proc/sys/kernel/random/boot_id').read_text().strip())
    need(doc == {k: req[k] for k in ('v', 'snapshot', 'profile')})
    if snapshot() != req['snapshot']:
        raise SnapshotMismatch('not eligible')
    need(Path('node_modules/.package-lock.json').is_file())
    if req['profile'] in ('protocol', 'kernel', 'client-core', 'channels'):
        need(os.access('node_modules/.bin/tsx', os.X_OK))
    claim = STATE / 'guest.claim'
    info = owned(claim, claim=True)
    with claim.open('ab', buffering=0) as f:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = os.fstat(f.fileno())
        need(os.path.samestat(info, current) and current.st_size == 0)
        need(f.write(req['nonce'].encode('ascii')) == 32)


def execute(argv, home):
    env = {'PATH': PATH, 'HOME': home, 'TMPDIR': home, 'CI': 'true',
           'NODE_OPTIONS': '--max-old-space-size=4096',
           'GIT_TERMINAL_PROMPT': '0', 'GIT_NO_LAZY_FETCH': '1',
           'npm_config_offline': 'true', 'npm_config_yes': 'false', 'npm_config_audit': 'false'}
    deadline = time.monotonic() + TTL
    if argv == PROFILES['root-ts'] and os.path.lexists(SEED):
        # Admin-provisioned, never from the submitted git tree or guest HOME.
        for resource in (SEED, HELPER, SCRIPT.with_name('v5_pool_seed.mjs')):
            owned(resource)
        status = run_child(['/usr/bin/node', str(HELPER), 'pool-restore', str(SEED)], env, deadline)
        if status not in (0, 75):  # neither installed nor clean cold miss
            return status
    return run_child(argv, env, deadline)


def run_child(argv, env, deadline):
    if time.monotonic() >= deadline:
        return 124
    p = subprocess.Popen(argv, cwd=SOURCE, stdin=NULL, stdout=NULL, stderr=NULL,
                         env=env, start_new_session=True, umask=0o077)
    try:
        rc = p.wait(timeout=max(0, deadline - time.monotonic()))
        return rc if rc >= 0 else 128 - rc
    except subprocess.TimeoutExpired:
        return 124
    finally:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        p.wait(timeout=3)


def main(mode, allow_dirty=False):
    if mode == 'snapshot':
        print(json.dumps(snapshot(allow_dirty=allow_dirty), separators=(',', ':')))
        return 0
    need(mode == 'serve' and not allow_dirty)
    def expired(*_):
        raise TimeoutError('guest admission')

    previous = signal.signal(signal.SIGALRM, expired)
    signal.alarm(45)
    try:
        os.environ.clear()
        os.environ['PATH'] = PATH
        os.chdir(SOURCE)
        req = parse(sys.stdin.buffer.readline(2049))
        authorize(req)
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
    # Beyond this boundary 75 is never a transport status, even for an
    # actual test returning 75. Unknown outcome is a hard error.
    try:
        with tempfile.TemporaryDirectory(dir='/tmp') as home:
            rc = execute(PROFILES[req['profile']], home)
        print(json.dumps({**req, 'rc': rc}, separators=(',', ':')), flush=True)
        return 0
    except Exception:
        print('pool: check incomplete', file=sys.stderr)
        return 70


class SnapshotMismatch(ValueError):
    pass


def admission_error(exc):
    # Only constant failure markers can cross the private VM channel. Never
    # forward file paths, subprocess output or a synthetic command status.
    if isinstance(exc, SnapshotMismatch):
        return 'PIN'
    if isinstance(exc, (subprocess.TimeoutExpired, TimeoutError)):
        return 'TIME'
    if isinstance(exc, subprocess.CalledProcessError):
        return 'TOOL'
    return 'CHECK'


if __name__ == '__main__':
    try:
        argv = sys.argv[1:]
        if argv == ['snapshot', '--allow-dirty']:
            sys.exit(main('snapshot', allow_dirty=True))
        need(len(argv) == 1)
        sys.exit(main(argv[0]))
    except Exception as exc:
        if sys.argv[1:] == ['serve']:
            print('GUEST_DENIED ' + admission_error(exc), flush=True)
        print('pool: snapshot or guest unavailable', file=sys.stderr)
        sys.exit(75)
