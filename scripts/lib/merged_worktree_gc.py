"""Personal host only: collect proven merged disposable checkouts, never branches.

No shell interpolation, force-remove, worktree prune or following directory links.
An offline --repo fixture cannot enable host cache sweeping or target host volumes.
"""
import argparse
import collections
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import subprocess
import sys
import syslog
import tempfile
import time

CANON = Path('/opt/openclaude/openclaude-v5-selfhost')
WORK = Path('/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace')
ALIAS = Path('/home/agent/.openclaude/workspace')
EXTRA_WORK_REPOS = ('.git-bare/smart-assistant.git',)
RUN = Path('/run/openclaude-v5-selfhost')
SEEDS = Path('/var/cache/openclaude-v5/worktree/tsc')
TSX = Path('/tmp/tsx-0')
TRUNK = 'feat/v5-aurora-rewrite'
STAMPS = {'.oc-wt-lease.json', '.v5-worktree-cache.json', '.egress-hash', '.remote-relay-hash'}
BUILD = re.compile(r'(?:(?:packages/(?:channels/)?[\w.-]+)/)?(?:node_modules|dist|dist-types|tsconfig(?:\.[\w-]+)?\.tsbuildinfo)')
SECRET = re.compile(r'^(?:\.git|\.env(?:\..*)?|\.npmrc|\.netrc|.*\.(?:pem|key|p12|sqlite3?|db|dump))$', re.I)
OID = re.compile(r'[0-9a-f]{40}')
HOUR = 3600
CACHE_OWNER = 0
TICKET_PAGE = 200
MAX_PAGES = 20


class ReleaseBusy(SystemExit):
    """Only positive evidence of a competing deployment or build is retryable."""


class Skip(Exception):
    """Ineligible; preserve this checkout."""


def check(ok, why):
    if not ok:
        raise Skip(why)


def translate_ws(raw):
    text = str(raw)
    for src, dst in ((str(ALIAS), str(WORK)), (str(WORK), str(ALIAS))):
        if text == src or text.startswith(src + '/'):
            candidate = dst + text[len(src):]
            if not os.path.lexists(text) and (os.path.lexists(candidate) or os.path.isdir(dst)):
                return candidate
    return text


def resolve_dotgit_override(path):
    p = Path(path)
    dot = p / '.git'
    try:
        st = dot.lstat()
    except OSError:
        return ()
    if not stat.S_ISREG(st.st_mode) or st.st_size > 4096:
        return ()
    try:
        rows = dot.read_text(encoding='utf-8', errors='surrogateescape').splitlines()
    except OSError:
        return ()
    if len(rows) != 1 or not rows[0].startswith('gitdir:'):
        return ()
    raw = rows[0][7:].strip()
    if not raw:
        return ()
    abs_p = str(p.resolve())
    target = raw if os.path.isabs(raw) else os.path.normpath(os.path.join(abs_p, raw))
    mapped = translate_ws(target)
    if mapped != target and os.path.isdir(mapped):
        return ('--git-dir=' + mapped, '--work-tree=' + abs_p)
    return ()


def gitdir_backlink(gd):
    raw = (gd / 'gitdir').read_text(encoding='utf-8', errors='surrogateescape').strip()
    if not raw:
        return ''
    full = raw if os.path.isabs(raw) else os.path.normpath(os.path.join(str(gd), raw))
    return translate_ws(full)


def align_worktree_gitdir_for_remove(wt, gd):
    expected_back = str(wt / '.git')
    current_back = (gd / 'gitdir').read_text(encoding='utf-8', errors='surrogateescape').strip()
    if current_back != expected_back:
        tmp_back = gd / 'gitdir.gc-tmp'
        tmp_back.write_text(expected_back + '\n', encoding='utf-8')
        os.replace(tmp_back, gd / 'gitdir')
    if resolve_dotgit_override(wt):
        tmp_dot = gd / 'dotgit.gc-tmp'
        tmp_dot.write_text('gitdir: ' + str(gd) + '\n', encoding='utf-8')
        os.replace(tmp_dot, wt / '.git')


def git(path, *args):
    override = resolve_dotgit_override(path)
    return subprocess.check_output(
        ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c',
         'core.untrackedCache=false', '-C', path, *override, *args], timeout=60)


def lines(repo, *args):
    return git(repo, *args).decode().strip().splitlines()


def worktrees(repo):
    for row in git(repo, 'worktree', 'list', '--porcelain', '-z').split(b'\0\0'):
        if row:
            data = dict(os.fsdecode(v).partition(' ')[::2] for v in row.split(b'\0'))
            yield Path(translate_ws(data['worktree'])), data


def target_ref(repo, target):
    for ref in ([target] if target else ['origin/' + TRUNK, TRUNK, 'HEAD']):
        try:
            return ref, lines(repo, 'rev-parse', '--verify', '--quiet', ref + '^{commit}')[0]
        except subprocess.CalledProcessError:
            pass
    raise ValueError('unknown target ref')


def merged_oids(repo, target, filename):
    if filename:
        raw = Path(filename).read_text()
        try:
            rows = json.loads(raw)
        except ValueError:
            rows = raw.splitlines()
    elif os.getenv('OC_GC_DISABLE_GH') != '1' and shutil.which('gh'):
        try:
            origin = git(repo, 'remote', 'get-url', 'origin').decode()
            if 'github.com' not in origin:
                return set()
            base = re.sub(r'^(?:refs/remotes/origin/|origin/|refs/heads/)', '', target)
            rows = json.loads(subprocess.check_output(
                ['gh', 'pr', 'list', '--state', 'merged', '--base', base,
                 '--limit', '300', '--json', 'headRefOid'], cwd=repo, timeout=15))
        except (ValueError, OSError, subprocess.SubprocessError):
            return set()
    else:
        return set()
    ids = [x.get('headRefOid') if isinstance(x, dict) else x for x in rows]
    return {x.lower() for x in ids if isinstance(x, str) and OID.fullmatch(x.lower())}


def accepted_tickets(wanted=None):
    # --project-id selects the actual project. Only explicit done rows count.
    # Keep both snapshots bounded and outside deployment locks.
    done = set()
    offset = 0
    deadline = time.monotonic() + 45
    try:
        for _ in range(MAX_PAGES):
            left = deadline - time.monotonic()
            if left <= 0:
                raise ValueError('ticket deadline')
            raw = subprocess.check_output([
                'docker', 'exec', '-u', 'agent', '-e', 'HOME=/home/agent', 'oc-v5-u3',
                '/home/agent/.local/bin/oc-task', 'ticket', 'list', '--project-id', 'OCV5',
                '--status', 'done', '--limit', str(TICKET_PAGE), '--offset', str(offset)],
                timeout=min(25, left), stderr=subprocess.DEVNULL)
            page = json.loads(raw)
            cur_total = page['total']
            rows = page['items']
            if (type(cur_total) is not int or cur_total < 0
                    or not isinstance(rows, list)):
                raise ValueError('inconsistent ticket page')
            if not rows:
                break
            for row in rows:
                key = row['identifier']
                if row['status'] != 'done' or not re.fullmatch(r'OCV5-[1-9][0-9]*', key):
                    raise ValueError('invalid ticket')
                done.add(key)
            offset += len(rows)
            if offset >= cur_total or wanted is None or wanted <= done:
                break
        return done  # Tickets beyond the cap remain unverified.
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print('[SAFE-SKIP] taskboard unavailable')
        return set()


def extra_work_repos(personal):
    if not personal:
        return []
    found = []
    for rel in EXTRA_WORK_REPOS:
        candidate = WORK / rel
        try:
            if (candidate.is_dir() and not candidate.is_symlink()
                    and (candidate / 'HEAD').is_file()
                    and (candidate / 'objects').is_dir()):
                resolved = candidate.resolve(strict=True)
                if resolved.is_relative_to(WORK.resolve()):
                    found.append(resolved)
        except OSError:
            continue
    return found


def ticket_ids(repo, wt, meta):
    # Require an unambiguous task number from the tree/branch AND account
    # for other tickets on a shared commit. Keep anonymous scratch trees.
    names = wt.name + ' ' + meta.get('branch', '')
    ids = set(re.findall(r'(?i)ocv5-(\d+)\b', names))
    match = re.match(r'^wt-(\d+)\b', wt.name)
    if match:
        ids.add(match[1])
    if not ids:
        return set()
    subject = git(repo, 'log', '-1', '--format=%s', meta['HEAD']).decode()
    ids.update(re.findall(r'(?i)ocv5-(\d+)\b', subject))
    return {'OCV5-' + i for i in ids}


def accepted(repo, wt, meta, done):
    ids = ticket_ids(repo, wt, meta)
    return not ids or ids <= done


def proof(repo, tip, head, merged):
    try:
        base = lines(repo, 'merge-base', head, tip)[0]
    except subprocess.CalledProcessError:
        raise Skip('unmerged') from None
    if base == head:
        return 'ancestor'
    if head in merged:
        return 'pr-oid'
    # Unlike patch-id, compare full old/new blob ids, modes and paths. Never
    # collapse whitespace-sensitive programs or two empty patches.
    delta = ('diff', '--raw', '-z', '--no-abbrev', '--no-renames')
    change = git(repo, *delta, base, head)
    check(change, 'unmerged')
    first = os.fsdecode(change.split(b'\0')[1])
    for sha in lines(repo, 'log', '--no-merges', '-n', '200', '--format=%H',
                     base + '..' + tip, '--', ':(literal)' + first):
        if git(repo, *delta, sha + '^', sha) == change:
            return 'squash-patch'
    raise Skip('unmerged')


def proof_for_owner(repo, owner_repo, tip, head, merged, is_detached):
    if owner_repo == repo:
        reason = proof(repo, tip, head, merged)
    else:
        try:
            reason = proof(repo, tip, head, merged)
        except Skip as e:
            if str(e) != 'unmerged':
                raise
            if not is_detached and head in merged:
                reason = 'pr-oid'
            else:
                try:
                    git(owner_repo, 'cat-file', '-e', tip + '^{commit}')
                except subprocess.CalledProcessError:
                    raise Skip('unmerged') from None
                reason = proof(owner_repo, tip, head, merged)
    # Detached checkouts have no local branch reference; only allow GC when HEAD
    # is directly reachable from the authoritative trunk tip (never dangling).
    if is_detached:
        check(reason == 'ancestor', 'unmerged')
    return reason


def activity(wt, gd, head):
    # git gc / reflog expire rewrites the log file, sometimes for every
    # worktree in one second. Only a complete final record matching HEAD
    # can replace that mtime. Missing or damaged evidence is not "old".
    log = gd / 'logs/HEAD'
    check(log.is_file() and not log.is_symlink(), 'reflog')
    with log.open('rb') as f:
        f.seek(max(0, os.fstat(f.fileno()).st_size - 65536))
        line = f.read().split(b'\n')
    check(len(line) >= 2 and not line[-1], 'reflog')
    match = re.fullmatch(rb'[0-9a-f]{40} ([0-9a-f]{40}) [^\t]*> ([0-9]+) [+-]\d{4}',
                         line[-2].partition(b'\t')[0])
    check(match and match[1].decode() == head and int(match[2]) > 0, 'reflog')
    return max(int(match[2]), *(f.stat().st_mtime for f in (wt, gd/'HEAD', gd/'index')))


def lease(wt):
    f = wt / '.oc-wt-lease.json'
    if not os.path.lexists(f):
        return
    check(f.is_file() and not f.is_symlink() and f.stat().st_size < 65536, 'leased')
    try:
        raw = json.loads(f.read_bytes())['expiresAt']
        if isinstance(raw, str):
            dt = datetime.datetime.fromisoformat(raw.replace('Z', '+00:00'))
            raw = (dt if dt.tzinfo else dt.replace(tzinfo=datetime.timezone.utc)).timestamp()
        check(type(raw) in (float, int) and 0 < raw <= time.time(), 'leased')
    except (KeyError, TypeError, ValueError, OverflowError):
        raise Skip('leased') from None


def clean(wt):
    stamps = []
    for item in git(wt, 'status', '--porcelain=v1', '--ignored=matching',
                    '--ignore-submodules=none', '--untracked-files=normal', '-z').split(b'\0'):
        if not item:
            continue
        name = os.fsdecode(item[3:]).rstrip('/')
        if item[:3] in (b'?? ', b'!! ') and name in STAMPS:
            st = (wt/name).lstat()
            check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, 'dirty')
            if item.startswith(b'?? '):
                stamps.append(name)
        elif item.startswith(b'!! '):
            check(BUILD.fullmatch(name) or name.endswith('/__pycache__'), 'ignored')
        else:
            raise Skip('dirty')
    return stamps


def verify(wt, head, cutoff, personal):
    check(wt.resolve(strict=True) == wt and not (wt/'.git').is_symlink(), 'alias')
    gd = Path(lines(wt, 'rev-parse', '--absolute-git-dir')[0])
    check(not any((gd/f).exists() for f in ('locked', 'index.lock', 'MERGE_HEAD',
          'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_START', 'sequencer')), 'busy')
    check(lines(wt, 'rev-parse', 'HEAD') == [head], 'drift')
    lease(wt)
    stamps = clean(wt)
    check(activity(wt, gd, head) <= cutoff, 'recent')
    if personal:
        registry = json.loads(Path('/opt/openclaude/worktrees-registry.json').read_bytes())['worktrees']
        check(str(wt) not in registry or registry[str(wt)]['status'] == 'retired', 'registry')
    # Lowercase = assume-unchanged; S = skip-worktree. Both can mask WIP.
    check(all(x.startswith(b'H ') for x in git(wt, 'ls-files', '-v', '-z').split(b'\0') if x), 'index')
    return stamps


def unalias(path):
    if path.startswith(str(ALIAS) + '/'):
        return str(WORK) + path[len(str(ALIAS)):]
    return path


def inside(path, root):
    return path == root or path.startswith(root + '/')


def references(personal, mutating=False):
    """Snapshot all namespaces' mounts, open files, CWD and mmap references."""
    paths, inodes, namespaces = set(), set(), set()
    if personal:
        containers = subprocess.check_output(['docker', 'ps', '-aq'], timeout=10).split()
        if containers:
            raw = subprocess.check_output(['docker', 'inspect', '--format',
                                           '{{json .Mounts}}', *containers], timeout=12)
            for line in raw.splitlines():
                for mount in json.loads(line) or []:
                    paths.add(unalias(mount.get('Source', '')))
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            ns = os.readlink(proc/'ns/mnt')
            if ns not in namespaces:
                for line in (proc/'mountinfo').read_bytes().splitlines():
                    for p in line.split()[3:5]:
                        paths.add(unalias(os.fsdecode(re.sub(rb'\\([0-7]{3})',
                                                          lambda m: bytes([int(m[1], 8)]), p))))
                namespaces.add(ns)
            if personal:
                cmd = (proc/'cmdline').read_bytes().split(b'\0')
                if mutating and any(re.fullmatch(
                        rb'(?:.*/)?(?:deploy-v5(?:-selfhost)?|build-image)\.sh', a) for a in cmd):
                    print('[SAFE-SKIP] release active')
                    raise ReleaseBusy(75)
                for arg in cmd:
                    if arg.startswith(b'/'):
                        paths.add(unalias(os.fsdecode(arg)))
            for f in [proc/'cwd', proc/'exe', *(proc/'fd').iterdir()]:
                try:
                    path = os.readlink(f)
                    if path.startswith('/'):
                        paths.add(unalias(path))
                        st = f.stat()
                        inodes.add((st.st_dev, st.st_ino))
                except FileNotFoundError:
                    continue
            for line in (proc/'maps').read_bytes().splitlines():
                cols = line.split(None, 5)
                if len(cols) == 6 and cols[5].startswith(b'/'):
                    paths.add(unalias(os.fsdecode(cols[5])))
                    dev = os.makedev(*(int(n, 16) for n in cols[3].split(b':')))
                    inodes.add((dev, int(cols[4])))
        except (FileNotFoundError, ProcessLookupError):
            continue
        except PermissionError:
            if personal and proc.exists():
                raise
    return paths, inodes


def incoming(roots):
    # Inspect sibling checkout symlinks, not user sessions. Do not follow
    # directory links while walking. Keep both raw and resolved destinations.
    targets = collections.defaultdict(set)
    for w in roots:
        if 'sessions' in w.parts:
            continue
        if w.is_symlink():
            targets[w].add(unalias(str(w.resolve())))
            continue
        if not w.is_dir():
            continue
        out = subprocess.check_output(['find', '-P', w, '-xdev', '(', '-name', '.git', '-o', '-name', 'sessions', ')', '-prune',
                                       '-o', '-type', 'l', '-print0'], timeout=90)
        for raw in out.split(b'\0'):
            if not raw:
                continue
            link = os.fsdecode(raw)
            val = unalias(os.readlink(link))
            dest = os.path.normpath(os.path.join(os.path.dirname(link), val))
            for p in {dest, unalias(os.path.realpath(dest))}:
                if not inside(p, str(w)):
                    targets[w].add(p)
    return {p for paths in targets.values() for p in paths}


def dependency_fence(roots):
    # Detect a new dependency link added since reverse-link discovery. Track
    # directory entries, not file access times; skip after any competing install.
    fence = {}
    for root in roots:
        if not root.is_dir() or 'sessions' in root.parts or root.is_symlink():
            continue
        deps = [root] if root.name == 'node_modules' else [
            root/'node_modules', *root.glob('packages/*/node_modules'),
            *root.glob('packages/channels/*/node_modules')]
        for p in deps:
            if p.is_symlink():
                nodes = [p]
            elif p.is_dir():
                nodes = [p, *p.glob('@*')]
            else:
                continue
            for node in nodes:
                st = node.lstat()
                links = ()
                if stat.S_ISDIR(st.st_mode):
                    with os.scandir(node) as entries:
                        links = tuple(sorted((e.name, e.inode(), os.readlink(e.path))
                                             for e in entries if e.is_symlink()))
                fence[node] = st.st_dev, st.st_ino, st.st_ctime_ns, links
    return fence


def direct_donors(fence):
    # Cheap veto only: dependency_fence already read these links. Missing
    # aliases, link chains and deeper links still go through full incoming().
    donors = set()
    for node, (_, _, _, links) in fence.items():
        for _, _, raw in links:
            path = Path(os.path.normpath(os.path.join(node, unalias(raw))))
            if path.is_relative_to(WORK) and path != WORK:
                target = WORK / path.relative_to(WORK).parts[0]
                if not node.is_relative_to(target):
                    donors.add(target)
    return donors


def digest_tree(wt, open_inodes, cutoff):
    """Fingerprint without following any link. Recent nested writes veto GC."""
    fingerprint, size = hashlib.sha256(), 0
    stack = [str(wt)]
    while stack:
        parent = stack.pop()
        with os.scandir(parent) as entries:
            for entry in sorted(entries, key=lambda e: e.name):
                st = entry.stat(follow_symlinks=False)
                key = st.st_dev, st.st_ino
                check(key not in open_inodes, 'open')
                check(st.st_mtime <= cutoff, 'nested-recent')
                if stat.S_ISDIR(st.st_mode):
                    stack.append(entry.path)
                else:
                    check(stat.S_ISLNK(st.st_mode) or stat.S_ISREG(st.st_mode), 'special')
                    if st.st_nlink == 1:
                        size += st.st_blocks * 512
                fingerprint.update(os.fsencode(entry.path) + b'\0')
                fingerprint.update(f'{key}:{st.st_mode}:{st.st_ctime_ns}:{st.st_size}'.encode())
    return fingerprint.hexdigest(), size


def free():
    fs = os.statvfs('/')
    return fs.f_bavail * fs.f_frsize


def disk():
    return int(subprocess.check_output(['df', '-P', '/']).splitlines()[1].split()[-2][:-1])


@contextlib.contextmanager
def release_guard(personal):
    # Never queue behind (or hold an exclusive lock during discovery for) a release.
    with contextlib.ExitStack() as stack:
        if personal:
            for name in ('deploy.lock', 'prepare.lock', 'deploy.lock.prewarm'):
                f = stack.enter_context((RUN/name).open('rb'))
                try:
                    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    print('[SAFE-SKIP] busy:', name)
                    raise ReleaseBusy(75)
            state = RUN/'cutover-survivor.state'
            if state.exists() and [x for x in state.read_text().splitlines()
                                   if x.startswith('phase=')] != ['phase=committed']:
                raise SystemExit(75)
        yield


def worktree_heads(repo):
    heads = {d.get('HEAD') for d in dict(worktrees(repo)).values()}
    for extra in extra_work_repos(repo == CANON):
        try:
            heads.update(d.get('HEAD') for d in dict(worktrees(extra)).values())
        except (OSError, subprocess.SubprocessError):
            continue
    return heads


def sweep_cache(repo, apply, now, refs):
    paths, inodes = refs
    count = size = 0
    # Fixed, root-owned locations, no glob crossing a symlink, no shared inode.
    def disposable(p):
        st = p.lstat()
        return (stat.S_ISREG(st.st_mode) and st.st_uid == CACHE_OWNER and st.st_nlink == 1
                and (st.st_dev, st.st_ino) not in inodes and str(p) not in paths
                and max(st.st_mtime, st.st_atime) < now - 48 * HOUR)

    def safe_dir(p):
        return (p.is_dir() and p.resolve() == p and p.stat().st_uid == CACHE_OWNER
                and not p.stat().st_mode & 0o022)

    if safe_dir(TSX):
        for p in TSX.iterdir():
            if re.fullmatch(r'[0-9]+-[a-f0-9]{40}', p.name) and disposable(p):
                allocated = p.lstat().st_blocks * 512
                if apply:
                    p.unlink()
                count += 1
                size += allocated
    if safe_dir(SEEDS):
        protected = worktree_heads(repo)
        for p in SEEDS.iterdir():
            if not OID.fullmatch(p.name) or p.name in protected or not safe_dir(p):
                continue
            if any(inside(path, str(p)) for path in paths):
                continue
            if p.stat().st_mtime >= now - 7 * 24 * HOUR:
                continue
            files = []
            for leaf in p.rglob('*'):
                if safe_dir(leaf):
                    continue
                if not (re.fullmatch(r'packages/(?:channels/)?[\w.-]+/dist-types/(?:[\w.-]+/)*(?:[\w.-]+\.d\.[cm]?ts(?:\.map)?|\.tsbuildinfo)',
                                     str(leaf.relative_to(p))) and disposable(leaf)):
                    break
                files.append(leaf)
            else:
                if not files or p.name in worktree_heads(repo):
                    continue
                # Never recursively delete a directory: only inspected leaf files.
                for f in files:
                    if disposable(f):
                        allocated = f.lstat().st_blocks * 512
                        if apply:
                            f.unlink()
                        count += 1
                        size += allocated
    print(f'[cache] files={count} allocated={size} apply={apply}')
    return size


def notify_pressure(msg):
    syslog.syslog(syslog.LOG_WARNING, msg)
    print('[ALERT]', msg)
    # Use the installed watch spool; the existing watch handles delivery.
    try:
        subprocess.run(['/opt/openclaude/v5-selfhost-watch/alert.sh', '--event', 'worktree_gc_pressure',
                        '--severity', 'warning', '--message', msg],
                       timeout=10, check=True, stdout=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        print('[WARN] watch spool unavailable; retained journal warning')


def note_pressure(state, pct, reclaimed):
    streak = int(state.read_text()) if state.exists() else 0
    streak = streak + 1 if pct >= 88 and reclaimed <= 0 else 0
    tmp = state.with_suffix('.new')
    tmp.write_text(str(streak))
    os.replace(tmp, state)
    if streak >= 2 and (streak - 2) % 6 == 0:
        notify_pressure(f'个人版根盘 {pct}%，已连续 {streak} 轮工作树回收无净收益。请核对 '
                        'openclaude-v5-worktree-gc.service 的跳过原因、在用依赖和任务验收状态。')
    return streak


def check_ignored_and_submodules(wt):
    # Unknown ignored roots have already been rejected. Also guard credentials
    # and nested repositories hidden inside otherwise disposable build outputs.
    for name in git(wt, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z').split(b'\0'):
        if name:
            check(not any(SECRET.fullmatch(part) for part in os.fsdecode(name).split('/')), 'sensitive')
    check(not any(x.startswith(b'160000 ') for x in git(wt, 'ls-files', '--stage', '-z').split(b'\0')), 'submodule')


def eligible_details(wt, head, cutoff, personal, refs, links):
    paths, inodes = refs
    check(not any(inside(path, str(wt)) for path in paths), 'busy')
    check(not any(inside(path, str(wt)) for path in links), 'referenced')
    stamps = verify(wt, head, cutoff, personal)
    check_ignored_and_submodules(wt)
    return (*digest_tree(wt, inodes, cutoff if personal else float('inf')), stamps)


def early_cache(args, repo, personal, pct, now):
    # The GitHub + worktree discovery phase may take longer than the free
    # window. Only the existing scheduled, high-pressure cache policy is
    # independent of task acceptance. Do not hold release locks over GitHub.
    if not (personal and args.scheduled and args.apply and not args.reviewed and pct >= 88):
        return None
    with release_guard(True):
        current = references(True, True)
        before = free()
        allocated = sweep_cache(repo, True, now, current)
        delta = free() - before
        print(f'[gc-worktrees] guarded-cache allocated={allocated} delta={delta}', flush=True)
        return allocated, delta


def collect(args, repo, personal):
    now = time.time()
    pct = disk() if personal else int(os.getenv('OC_GC_ROOT_DISK_USE_PCT') or disk())
    if args.scheduled and pct < 85 and time.gmtime(now).tm_hour % 6:
        print('[gc-worktrees] normal water level: keep six-hour cadence')
        return
    hours = args.min_age_hours if args.min_age_hours is not None else (6 if pct >= 85 else 24)
    cutoff = now - hours * HOUR
    ref, tip = target_ref(repo, args.target_branch)
    if personal and ref != 'origin/' + TRUNK:
        raise ValueError('selfhost GC requires the remote trunk')
    print(f'[gc-worktrees] mode={"apply" if args.apply else "dry-run"} repo={repo} target={ref} minAgeHours={hours} rootDiskPct={pct}')
    early = early_cache(args, repo, personal, pct, now)
    started = time.monotonic()
    common = Path(lines(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')[0])
    trees = {}
    owners = {}
    for wt, meta in dict(worktrees(repo)).items():
        trees[wt] = meta
        owners[wt] = (repo, common)
    for extra in extra_work_repos(personal):
        try:
            extra_common = Path(lines(extra, 'rev-parse', '--path-format=absolute', '--git-common-dir')[0])
            extra_trees = dict(worktrees(extra))
        except (OSError, subprocess.SubprocessError):
            print(f'[WARN] extra worktree repo skipped: {extra}')
            continue
        for wt, meta in extra_trees.items():
            # Extra bare repos live inside WORK (container workspace volume), so
            # container ALIAS paths always map to WORK even if a stale host path exists.
            wt = Path(unalias(str(wt)))
            if wt == extra or 'bare' in meta or wt in trees:
                continue
            trees[wt] = meta
            owners[wt] = (extra, extra_common)
    skipped = collections.Counter()
    pending = []
    required = {}
    merged = merged_oids(repo, ref, args.merged_oids_file)
    for wt, meta in trees.items():
        owner_repo, owner_common = owners[wt]
        try:
            check(wt != repo and wt != owner_repo and wt.name not in args.keep and wt.name != 'wt-arch-rot-audit'
                  and wt not in Path.cwd().parents and (Path.cwd() == Path('/') or Path.cwd() not in wt.parents)
                  and wt != Path.cwd(), 'protected')
            check('sessions' not in wt.parts and wt.parent.name in ('tmp', 'workspace')
                  and re.fullmatch(r'(?:wt|ocv5)-[a-zA-Z0-9_.-]+', wt.name)
                  and not wt.name.endswith(('-live', '-releases')), 'nonWt')
            check(wt.parent == WORK if personal else not wt.is_relative_to(WORK), 'protected')
            is_detached = 'branch' not in meta
            check(wt.is_dir() and 'locked' not in meta and 'bare' not in meta
                  and ('branch' in meta or 'detached' in meta), 'locked')
            if not is_detached:
                check(meta['branch'] not in ('refs/heads/' + TRUNK, 'refs/heads/master', 'refs/heads/main'), 'locked')
            head = meta['HEAD']
            if args.reviewed:
                check(any(x.startswith(f'{wt.name}:{head}:') for x in args.reviewed), 'unreviewed')
            check(wt.resolve() == wt and not (wt/'.git').is_symlink(), 'alias')
            gd = Path(lines(wt, 'rev-parse', '--absolute-git-dir')[0])
            check(gd.parent == owner_common/'worktrees' and gd.resolve() == gd and
                  gitdir_backlink(gd) == translate_ws(str(wt/'.git')), 'alias')
            lease(wt)
            if personal:
                active = activity(wt, gd, head)
                check(active <= cutoff, 'recent')
                required[wt] = ticket_ids(owner_repo, wt, meta)
            else:
                clean(wt)
            reason = proof_for_owner(repo, owner_repo, tip, head, merged, is_detached)
            active = activity(wt, gd, head)
            check(active <= cutoff, 'recent')
            pending.append((wt, head, reason))
        except subprocess.CalledProcessError:
            skipped['git-error'] += 1
            print(f'[SKIP:git-error] {wt}')
        except Skip as e:
            skipped[str(e)] += 1
            extra = ''
            if personal and not args.apply:
                if str(e) == 'not-accepted':
                    extra = ' ticket=unidentified'
                elif str(e) == 'recent':
                    try:
                        after = datetime.datetime.fromtimestamp(int(active) + hours * HOUR + 1,
                                                                 datetime.timezone.utc)
                        extra = ' recheckUTC=' + after.strftime('%Y-%m-%dT%H:%M:%SZ')
                    except (ValueError, OSError, OverflowError):
                        extra = ' recheckUTC=unknown'
            print(f'[SKIP:{e}] {wt}{extra}')
    proven = len(pending)
    if personal and pending:
        wanted = set().union(*(required[wt] for wt, _, _ in pending))
        done = accepted_tickets(wanted) if wanted else set()
        eligible = []
        for item in pending:
            if not required[item[0]] or required[item[0]] <= done:
                eligible.append(item)
            else:
                skipped['not-accepted'] += 1
                extra = '' if args.apply else ' missingDone=' + ','.join(sorted(required[item[0]] - done))
                print(f'[SKIP:not-accepted] {item[0]}{extra}')
        pending = eligible
    admitted = len(pending)
    discovered = time.monotonic()
    if personal:
        # Reject obvious non-candidates before any sibling walks. No positive
        # result is cached: eligible_details and the locked checks run afresh.
        screened = []
        for candidate in pending:
            wt = candidate[0]
            try:
                clean(wt)
                check_ignored_and_submodules(wt)
                screened.append(candidate)
            except subprocess.CalledProcessError:
                skipped['git-error'] += 1
                print(f'[SKIP:git-error] {wt}')
            except Skip as e:
                skipped[str(e)] += 1
                print(f'[SKIP:{e}] {wt}')
        pending = screened
    # Snapshot before admission; never hold a release lock across GitHub or
    # repository-wide discovery. Skip all sessions, even registered ones.
    roots = [w for w in trees if 'sessions' not in w.parts]
    if personal and pending:
        # Include dependency links of non-Git siblings without scanning sessions.
        for child in WORK.iterdir():
            if child.name == 'sessions' or child in trees or not child.is_dir() or child.is_symlink():
                continue
            for deps in [child/'node_modules', *child.glob('packages/*/node_modules')]:
                if deps.is_symlink():
                    roots.append(deps)
                elif deps.is_dir() and deps.resolve() == deps:
                    roots.append(deps)
    fence = dependency_fence(roots) if pending and personal else {}
    if personal and pending:
        donors = direct_donors(fence)
        for wt, _, _ in pending:
            if wt in donors:
                skipped['referenced'] += 1
                print(f'[SKIP:referenced] {wt}')
        pending = [item for item in pending if item[0] not in donors]
    scanned = time.monotonic()
    # Never narrow roots: even an ineligible or dirty sibling can pin a donor.
    links = incoming(roots) if pending else set()
    if personal:
        print(f'[gc-worktrees] stages: merged={proven} accepted={admitted} candidates={len(pending)} '
              f'reverseRoots={len(roots) if pending else 0} discoveryMs={int((discovered-started)*1000)} '
              f'screenMs={int((scanned-discovered)*1000)} reverseMs={int((time.monotonic()-scanned)*1000)}',
              flush=True)
    refs = references(personal, args.apply)
    plans = []
    for wt, head, reason in pending:
        try:
            digest, size, _ = eligible_details(wt, head, cutoff, personal, refs, links)
            plans.append((size, wt, head, reason, digest))
        except subprocess.CalledProcessError:
            skipped['git-error'] += 1
            print(f'[SKIP:git-error] {wt}')
        except Skip as e:
            skipped[str(e)] += 1
            print(f'[SKIP:{e}] {wt}')
    if personal and args.apply and plans:
        wanted = set().union(*(required[wt] for _, wt, *_ in plans))
        done = accepted_tickets(wanted) if wanted else set()
    removed = total = 0
    cache, cache_delta = early if early is not None else (0, 0)
    before = free()
    if personal and not args.reviewed and early is None:
        with release_guard(args.apply):
            cache = sweep_cache(repo, args.apply, now, references(True, True) if args.apply else refs)
    for size, wt, head, reason, digest in sorted(plans, reverse=True):
        token = f'{wt.name}:{head}:{digest}'
        desc = f'{wt} merged=YES:{reason} bytes={size} review={token}'
        if not args.apply:
            print('[DRY-RUN]', desc)
            continue
        if args.reviewed and token not in args.reviewed:
            print('[SKIP:unreviewed]', wt)
            continue
        try:
            owner_repo, _ = owners[wt]
            with release_guard(personal):
                current = dict(worktrees(owner_repo))
                check(current.get(wt) == trees[wt], 'drift')
                check(not personal or accepted(owner_repo, wt, trees[wt], done), 'not-accepted')
                new_digest, _, stamps = eligible_details(wt, head, cutoff, personal,
                                                        references(personal, True), links)
                check(new_digest == digest, 'drift')
                # Preserve the source via its original local branch (or direct trunk
                # ancestry for detached checkouts). Never force removal on race/lock.
                check(verify(wt, head, cutoff, personal) == stamps, 'drift')
                if personal:
                    check(wt not in direct_donors(dependency_fence(roots)), 'referenced')
                    paths, _ = references(True, True)
                    check(not any(inside(p, str(wt)) for p in paths), 'busy')
                    lease(wt)
                gd = Path(lines(wt, 'rev-parse', '--absolute-git-dir')[0])
                align_worktree_gitdir_for_remove(wt, gd)
                print('[BEGIN]', desc, 'branch=' + trees[wt].get('branch', '(detached)'), flush=True)
                # Only ignore the verified stamp names in this Git invocation.
                # Do not pre-delete stamps if removal is refused.
                if stamps:
                    with tempfile.NamedTemporaryFile('w') as ignore:
                        ignore.writelines('/' + name + '\n' for name in stamps)
                        ignore.flush()
                        git(owner_repo, '-c', 'core.excludesFile=' + ignore.name, 'worktree', 'remove', str(wt))
                else:
                    git(owner_repo, 'worktree', 'remove', str(wt))
                print('[REMOVE]', wt, head, flush=True)
                fence = {p: key for p, key in fence.items() if wt not in p.parents}
                total += size
                removed += 1
        except subprocess.CalledProcessError:
            skipped['git-error'] += 1
            print(f'[SKIP:git-error] {wt}')
        except Skip as e:
            skipped[str(e)] += 1
            print(f'[SKIP:{e}] {wt}')
    net = free() - before + cache_delta
    print(f'[gc-worktrees] summary: total={len(trees)} eligible={len(plans)} removed={removed} '
          f'reclaimable={sum(p[0] for p in plans)//1048576}MB removedBytes={total} '
          f'cacheBytes={cache} netAvailableDelta={net} skipped={dict(skipped)}')
    if args.apply and args.scheduled:
        # A handful of expired TSX entries must not mask a stuck worktree sweep.
        note_pressure(RUN/'worktree-gc.streak', disk(), net if removed else 0)


def apply_personal(args, repo):
    retry = args.scheduled and not args.reviewed and disk() >= 88
    for attempt in range(2):
        with (RUN/'worktree-gc.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return 75
            try:
                with release_guard(True):
                    pass
                if retry:
                    references(True, True)
            except ReleaseBusy:
                if attempt or not retry:
                    return 75
            else:
                # Never retry discovery, a cache sweep or a partial batch.
                return collect(args, repo, True)
        # No plan or snapshot exists yet; release even the GC lock before waiting.
        print('[gc-worktrees] pressure: retry admission once in 90s', flush=True)
        time.sleep(90)
        if disk() < 88:
            return 75


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--apply', action='store_true')
    modes.add_argument('--dry-run', action='store_true')
    parser.add_argument('--repo', type=Path, default=CANON if CANON.exists() else Path.cwd())
    parser.add_argument('--target-branch', help='default: origin/feat/v5-aurora-rewrite, fallback feat/v5-aurora-rewrite')
    parser.add_argument('--keep', action='append', default=[])
    parser.add_argument('--min-age-hours', type=int)
    parser.add_argument('--merged-oids-file', default=os.getenv('OC_GC_MERGED_OIDS_FILE'))
    parser.add_argument('--scheduled', action='store_true', help='hourly timer; full scan every 6h below 85%%')
    parser.add_argument('--reviewed', action='append', help='only remove a matching dry-run token; skip global caches')
    args = parser.parse_args()
    repo = args.repo.resolve(strict=True)
    personal = repo == CANON
    if args.min_age_hours is not None and args.min_age_hours < 0:
        parser.error('non-negative age required')
    if args.scheduled and not personal:
        parser.error('scheduled mode requires selfhost')
    if personal:
        if socket.gethostname() != 'v3-dev-sg' or args.merged_oids_file or (
                args.min_age_hours is not None and args.min_age_hours < 6):
            parser.error('unsafe selfhost overrides')
        if args.apply:
            if args.scheduled:
                sys.path.insert(0, str(Path(__file__).resolve().parent))
                from v5_space_budget import sample
                sample()
            return apply_personal(args, repo)
    collect(args, repo, personal)


if __name__ == '__main__':
    sys.exit(main())
