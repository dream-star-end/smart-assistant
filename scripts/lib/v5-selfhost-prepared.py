#!/usr/bin/env python3
"""Root-owned prepare receipts. Caller holds the selfhost artifact flock.

Only this helper publishes/consumes receipts; JSON is data, never shell input.
The master seal and runtime/platform manifests are reverified by the deploy lane.
"""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile


def trusted(path, directory=False):
    path = Path(path)
    if not path.is_absolute() or '..' in path.parts:
        raise ValueError('non-canonical prepared path')
    # Include every parent: a root-owned leaf below a writable/symlink parent is unsafe.
    for item in reversed([path, *path.parents]):
        mode = item.lstat()
        if stat.S_ISLNK(mode.st_mode) or mode.st_uid != 0 or mode.st_mode & 0o022:
            raise ValueError('untrusted prepared path: ' + str(item))
        if item != path or directory:
            if not stat.S_ISDIR(mode.st_mode):
                raise ValueError('expected directory: ' + str(item))
        elif not stat.S_ISREG(mode.st_mode):
            raise ValueError('expected regular file: ' + str(item))
    return path


def digest(path):
    return hashlib.sha256(trusted(path).read_bytes()).hexdigest()


def artifact(path, root, marker, pattern):
    root = trusted(root, True)
    path = trusted(path, True)
    if path.parent != root or not re.fullmatch(pattern, path.name):
        raise ValueError('artifact outside expected root')
    data = json.loads(trusted(path / marker).read_text())
    return {'path': str(path), 'markerSha256': digest(path / marker)}, data


def seal_id(path):
    # A manual re-seal of the same JSON must not inherit a train's evidence.
    st = trusted(path).stat()
    key = [st.st_dev, st.st_ino, st.st_mtime_ns, digest(path)]
    return hashlib.sha256(json.dumps(key).encode()).hexdigest()


def drain_peer(root, tip, repo, db):
    """Read-only exception to the empty-directory rule. No old artifact is used."""
    entries = list(root.iterdir())
    if len(entries) != 1 or not re.fullmatch(r'[0-9a-f]{40}\.json', entries[0].name):
        raise ValueError('expected one prepared receipt')
    receipt = entries[0]
    sha = receipt.stem
    if sha == tip:
        raise ValueError('already prepared')
    seal = seal_id(receipt)
    # One SQLite snapshot. A time window alone cannot distinguish a manual
    # --prepare during a train. Require that executor's exact publication.
    with closing(sqlite3.connect(trusted(db).as_uri() + '?mode=ro', uri=True, timeout=0.25)) as conn:
        row = conn.execute("""
            SELECT t.id, t.seq FROM train t
            WHERE t.seq=(SELECT MAX(seq) FROM train WHERE resource='deploy:selfhost')
              AND t.target_sha=? AND t.status='failed' AND t.executor_pid>0
              AND t.owner LIKE 'worker:%'
              AND ? BETWEEN unixepoch(t.started_at) AND unixepoch(t.finished_at)
              AND EXISTS (
                  SELECT 1 FROM event s JOIN event f ON f.subject_id=s.subject_id
                  WHERE s.subject_id=t.id AND s.event='prepare-sealed' AND s.detail=?
                    AND s.actor='deploy:'||t.executor_pid
                    AND f.event='train-failed' AND f.actor=s.actor AND f.seq>s.seq)
              AND NOT EXISTS (SELECT 1 FROM train WHERE resource='deploy:selfhost'
                              AND status NOT IN ('committed','failed'))
              AND NOT EXISTS (SELECT 1 FROM lease WHERE resource='deploy:selfhost' AND status='granted')
        """, (sha, receipt.stat().st_mtime_ns // 10**9, seal)).fetchone()
    if not row:
        raise ValueError('unproven failed predecessor')
    git = ['git', '-C', repo]
    subprocess.run(git + ['merge-base', '--is-ancestor', sha, tip], check=True, timeout=3)
    tree = subprocess.check_output(git + ['rev-parse', '--verify', sha + '^{tree}'],
                                   text=True, timeout=3).strip()
    pin = hashlib.sha256(json.dumps([row, sha, tip, seal]).encode()).hexdigest()
    return sha, tree, seal, pin


def main():
    action, root, sha, *args = sys.argv[1:]
    if not re.fullmatch('[0-9a-f]{40}', sha):
        raise ValueError('invalid prepared SHA')
    root = Path(root)
    if action == 'init':
        # Check the existing parent before creating anything.
        trusted(root.parent, True)
        root.mkdir(mode=0o700, exist_ok=True)
    root = trusted(root, True)
    receipt = root / (sha + '.json')
    if action == 'init':
        return
    if action == 'prune':
        for partial in root.glob('.receipt-*'):
            trusted(partial).unlink()  # exclusive artifact lock proves no active publisher
        for old in root.glob('*.json'):
            if re.fullmatch(r'[0-9a-f]{40}\.json', old.name) and old != receipt:
                trusted(old).unlink()
        return
    if action == 'consume':
        if receipt.exists():
            doc = json.loads(trusted(receipt).read_text())
            if doc['master']['path'] == args[0]:
                receipt.unlink()
        return
    if action == 'remove':
        if receipt.exists() or receipt.is_symlink():
            trusted(receipt).unlink()
        return
    if action == 'pending':
        # Unknown/malformed state is conservative: never authorize GC through it.
        sys.exit(0 if any(root.iterdir()) else 1)
    if action == 'drain-peer':
        repo, db, master_root, runtime_root, bundle_root = args
        sha, tree, seal, pin = drain_peer(root, sha, repo, db)
        receipt = root / (sha + '.json')
        args = [tree, master_root, runtime_root, bundle_root]
    if action in ('probe', 'probe-aux', 'drain-peer'):
        # Read-only scheduling hint, never a substitute for 'read'. Bind to
        # the requested tree and check the same trusted markers below.
        tree, master_root, runtime_root, bundle_root = args
        doc = json.loads(trusted(receipt).read_text())
        options, image, image_id = doc['options'], doc['image'], doc['imageId']
        if not re.fullmatch('[0-9a-f]{64}', options) or not isinstance(image, str) or not image:
            raise ValueError('invalid prepared options/image')
    else:
        tree, options, image, image_id, master_root, runtime_root, bundle_root, *paths = args
    identity = {'schema': 1, 'sourceCommit': sha, 'sourceTree': tree,
                'options': options, 'image': image, 'imageId': image_id}
    if not re.fullmatch('[0-9a-f]{40}', tree) or not re.fullmatch('sha256:[0-9a-f]{64}', image_id):
        raise ValueError('invalid tree/image identity')
    if action == 'write':
        master, runtime, bundle = paths
    else:
        if action not in ('probe', 'probe-aux', 'drain-peer'):
            doc = json.loads(trusted(receipt).read_text())
        if any(doc.get(k) != v for k, v in identity.items()):
            raise ValueError('prepared identity/options differ')
        master, runtime, bundle = (doc[k]['path'] for k in ('master', 'runtime', 'bundle'))
    m, meta = artifact(master, master_root, '.complete', r'rel-[A-Za-z0-9-]+')
    r, runtime_meta = artifact(runtime, runtime_root, 'MANIFEST.json', r'rel-[0-9a-f]{12}')
    b, _ = artifact(bundle, bundle_root, 'MANIFEST.json', r'[0-9a-f]{12}')
    if meta.get('sourceCommit') != sha or runtime_meta.get('sourceCommit') != sha:
        raise ValueError('prepared source mismatch')
    # Identical platform bytes can reuse a content-addressed bundle from an older
    # SHA. The root-owned receipt binds its exact manifest to this preparation.
    identity.update(master=m, runtime=r, bundle=b)
    if action == 'write':
        fd, name = tempfile.mkstemp(prefix='.receipt-', dir=root)
        try:
            with os.fdopen(fd, 'w') as out:
                json.dump(identity, out, sort_keys=True)
                out.write('\n')
                out.flush()
                os.fsync(out.fileno())
            os.replace(name, receipt)
            dfd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
        finally:
            if os.path.exists(name):
                os.unlink(name)
        print(seal_id(receipt))
    elif action in ('read', 'probe', 'probe-aux', 'drain-peer'):
        if doc != identity:
            raise ValueError('prepared artifact marker changed')
        if action in ('read', 'probe-aux'):
            print(json.dumps(identity))
        elif action == 'drain-peer':
            if seal_id(receipt) != seal or list(root.iterdir()) != [receipt]:
                raise ValueError('prepared peer changed')
            print(pin)
    else:
        raise ValueError('unknown prepared operation')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error, subprocess.SubprocessError) as error:
        print('prepared receipt rejected: ' + str(error), file=sys.stderr)
        sys.exit(2)
