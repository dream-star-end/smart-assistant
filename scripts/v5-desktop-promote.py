#!/usr/bin/env python3
"""Commercial desktop promotion. Run from the reviewed, protected checkout.

python3 -I -B scripts/v5-desktop-promote.py check 0.7.1 --expect 0.7.0 --dir DIR --run-id ID
scripts/with-production-mutation-lease.sh python3 -I -B scripts/v5-desktop-promote.py publish 0.7.1 --expect 0.7.0 --dir DIR --run-id ID
scripts/with-production-mutation-lease.sh python3 -I -B scripts/v5-desktop-promote.py rollback 0.7.0 --expect 0.7.1

The host's application and Caddy route must already be deployed. No production
secrets, service restart, GitHub token forwarding or in-place asset updates.
"""
import argparse
import base64
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

ROOT = Path('/opt/openclaude/openclaude-v5-desktop')
LOCK = '/run/openclaude-v5/production-mutation.lock'
RELEASES = Path('/opt/openclaude/openclaude-v5-releases')
ORIGIN = 'https://claudeai.chat'
REPO = 'dream-star-end/smart-assistant'
PREFIX = 'OC_DESKTOP_'
PLATFORMS = ('win32-x64', 'darwin-arm64', 'darwin-x64')
LEGACY_INDEX = '6556af75af22d26404ae2cac2f6c4d64d2cafca506b2f6e5899db25f36a88ea9'


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def version(value):
    require(re.fullmatch(r'(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}', value, re.ASCII), 'bad stable version')
    return tuple(map(int, value.split('.')))


def metadata(raw, v, published=True):
    """Parse a closed data format. Never source or shell-expand the artifact."""
    version(v)
    require(len(raw) <= 4096 and raw.endswith('\n'), 'bad descriptor size or terminator')
    fields = {}
    for line in raw[:-1].split('\n'):
        key, sep, value = line.partition('=')
        require(sep and key.startswith(PREFIX) and key not in fields, 'malformed or duplicate key')
        fields[key] = value
    def take(key):
        return fields.pop(PREFIX + key, '')
    require(take('RELEASE_VERSION') == v, 'mixed release version')
    if published:
        published_at = take('RELEASE_PUBLISHED_AT')
        require(re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ', published_at), 'bad publish time')
        datetime.fromisoformat(published_at)
    flags = (take('WIN_SIGNED'), take('MAC_SIGNED'))
    require(flags in [('0', '0'), ('1', '1')], 'mixed or missing signing state')
    sha512 = take('WIN_SHA512')
    require(len(base64.b64decode(sha512, validate=True)) == 64, 'missing Windows SHA512')
    files = {}
    for key, name in [('WIN', f'Clarvy-Setup-{v}-x64.exe'), ('MAC_ARM64', f'Clarvy-{v}-arm64.dmg'),
                      ('MAC_X64', f'Clarvy-{v}-x64.dmg')]:
        url = take(key + ('_DOWNLOAD_URL' if key == 'WIN' else '_URL'))
        size, digest = take(key + '_SIZE'), take(key + '_SHA256')
        require(url == f'{ORIGIN}/desktop-downloads/{v}/{name}', 'not a first-party installer')
        require(re.fullmatch('[1-9][0-9]{0,9}', size) and int(size) <= 2**31, 'invalid size')
        require(re.fullmatch('[0-9a-f]{64}', digest), 'invalid checksum')
        files[name] = [int(size), digest]
    require(not fields, 'unexpected descriptor field')
    return flags == ('1', '1'), files, sha512


def sha(data):
    return hashlib.sha256(data).hexdigest()


def digest(path, algo='sha256'):
    require(not path.is_symlink() and path.is_file(), 'expected regular artifact')
    with path.open('rb') as f:
        return hashlib.file_digest(f, algo).digest()


def validate_files(directory, files, win_hash):
    require(not directory.is_symlink() and set(p.name for p in directory.iterdir()) == set(files),
            'installer set mismatch')
    for name, (size, checksum) in files.items():
        p = directory / name
        require(p.stat().st_size == size and digest(p).hex() == checksum, f'bad asset: {name}')
        if name.endswith('.exe'):
            require(base64.b64encode(digest(p, 'sha512')).decode() == win_hash, 'Windows SHA512 mismatch')


def capture(*args):
    return subprocess.check_output(args, text=True, timeout=45).strip()


def github(path):
    return json.loads(capture('gh', 'api', '--hostname', 'github.com', f'repos/{REPO}/{path}'))


def candidate(directory, v, run_id):
    tag = 'desktop-v' + v
    commit = capture('git', 'rev-parse', '--verify', f'refs/tags/{tag}^{{commit}}')
    subprocess.run(['git', 'merge-base', '--is-ancestor', commit, 'origin/feat/v5-aurora-rewrite'], check=True)
    run = github(f'actions/runs/{run_id}')
    require((run['id'], run['path'], run['event'], run['head_branch'], run['head_sha'], run['conclusion']) ==
            (run_id, '.github/workflows/v5-desktop.yml', 'push', tag, commit, 'success'), 'unverified tag run')
    release = github('releases/tags/' + tag)
    require(release['tag_name'] == tag and not release['draft'] and not release['prerelease'], 'not commercial')
    assets = {a['name']: a for a in release['assets'] if a['state'] == 'uploaded'}
    env_path = directory / 'desktop-release.env'
    require(not env_path.is_symlink() and env_path.is_file() and env_path.stat().st_size < 8192, 'bad env file')
    raw = env_path.read_bytes()
    signed, files, win_hash = metadata(raw.decode('ascii'), v, False)
    public = directory / 'desktop-downloads' / v
    index = public / 'index.html'
    require(0 < index.stat().st_size <= 65536, 'bad index size')
    html_hash = digest(index).hex()
    sums = f'{sha(raw)}  desktop-release.env\n{html_hash}  desktop-downloads/{v}/index.html\n'
    for name, (size, checksum) in files.items():
        require(assets[name]['size'] == size and assets[name]['digest'] == 'sha256:' + checksum, 'release digest mismatch')
        sums += f'{checksum}  desktop-downloads/{v}/{name}\n'
    if v == '0.7.0':
        # The original tag predates desktop-promotion-sha256.txt. No other exception.
        require(run_id == 52485515638 and commit == '4a6db2c1003b9bed64d140b0c1f289ad9d482ba7' and
                not signed and html_hash == LEGACY_INDEX, 'unrecognized original release')
    else:
        require(assets['desktop-promotion-sha256.txt']['digest'] == 'sha256:' + sha(sums.encode()),
                'promotion data differs from commercial CI')
    files['index.html'] = [index.stat().st_size, html_hash]
    validate_files(public, files, win_hash)
    env = raw.decode() + PREFIX + 'RELEASE_PUBLISHED_AT=' + release['published_at'] + '\n'
    metadata(env, v)
    return env, files


def fence(nonce):
    require(re.fullmatch('[a-f0-9]{32}', nonce), 'missing lease')
    for suffix in ['.manual-holder', '.admission-nonce']:
        require(Path(LOCK + suffix).read_text().strip() == nonce, 'lease proof mismatch')
    with open(LOCK, 'rb') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise ValueError('no exclusive mutation lease')
    require(not any((RELEASES / m).exists() for m in ['.mutation-lane-inflight', '.manual-recovery-required']),
            'unresolved deployment marker')


def sync_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def safe_dir(path):
    if not path.exists():
        path.mkdir(mode=0o755)
        path.chmod(0o755)
    info = path.lstat()
    require(not path.is_symlink() and path.is_dir() and info.st_uid == os.geteuid() and not info.st_mode & 0o022,
            'unsafe distribution directory')


def atomic_env(path, data, guard):
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        source = Path(tmp) / 'env'
        with source.open('xb') as out:
            os.fchmod(out.fileno(), 0o600)
            out.write(data.encode('ascii'))
            out.flush()
            os.fsync(out.fileno())
        guard()
        os.replace(source, path)
        sync_dir(path.parent)


def stage(root, v, files, win_hash, stream, guard):
    public = root / 'desktop-downloads'
    safe_dir(public)
    target = public / v
    if target.exists():
        # Consume the bounded upload even on a retry: the controller does not
        # infer readiness from a second SSH session or a previous attempt.
        remaining = sum(size for size, _ in files.values())
        while remaining:
            chunk = stream.read(min(1024 * 1024, remaining))
            require(chunk, 'interrupted retry')
            remaining -= len(chunk)
        validate_files(target, files, win_hash)
        return
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        staging = Path(tmp) / 'files'
        staging.mkdir()
        for name, (size, _) in files.items():
            with (staging / name).open('xb') as dest:
                os.fchmod(dest.fileno(), 0o644)
                while size:
                    chunk = stream.read(min(1024 * 1024, size))
                    require(chunk, 'interrupted upload')
                    dest.write(chunk)
                    size -= len(chunk)
                dest.flush()
                os.fsync(dest.fileno())
        validate_files(staging, files, win_hash)
        staging.chmod(0o755)
        sync_dir(staging)
        guard()
        staging.rename(target)
        sync_dir(public)


def receive(root, req, stream, guard):
    """Two foreground RPCs; immutable public bytes first, private pointer only after website probes."""
    guard()
    v, old = req['version'], req['expect']
    version(v)
    version(old)
    safe_dir(root)
    current = root / 'current.env'
    require(not current.is_symlink(), 'unsafe active pointer')
    prior = current.read_text('ascii') if current.exists() else ''
    old_signed = (metadata(prior, old)[0] if prior else False) or req['old_signed']
    history = root / 'history'
    require(req['action'] in ['rollback', 'publish'], 'invalid operation')
    if req['action'] == 'rollback':
        require(prior and version(v) < version(old), 'rollback requires an earlier promoted release')
        env = (history / (v + '.env')).read_text('ascii')
    else:
        require(version(v) >= version(old), 'use rollback to restore an earlier release')
        env = req['env']
        if prior and old == v:
            require(env == prior, 'cannot replace an existing version')
    signed, files, win_hash = metadata(env, v)
    require(not old_signed or signed, 'refusing signing downgrade')
    if req['phase'] == 'stage':
        if req['action'] == 'publish':
            size, checksum = req['index']
            require(0 < size <= 65536 and re.fullmatch('[0-9a-f]{64}', checksum), 'bad index')
            files['index.html'] = [size, checksum]
            stage(root, v, files, win_hash, stream, guard)
        index = root / 'desktop-downloads' / v / 'index.html'
        return {'previous': sha(prior.encode()), 'env': env, 'index_hash': digest(index).hex()}
    require(req['phase'] == 'activate' and req['previous'] == sha(prior.encode()) and req['env'] == env,
            'pointer changed during verification')
    if prior and prior != env:
        safe_dir(history)
        archived = history / (old + '.env')
        if archived.exists():
            require(archived.read_text('ascii') == prior, 'history conflict')
        else:
            atomic_env(archived, prior, guard)
    atomic_env(current, env, guard)
    return {'active': sha(current.read_bytes())}


def remote(req, paths=()):
    # Use only source from the trusted checkout. Never concatenate caller input into a remote command.
    command = shlex.join(['python3', '-I', '-B', '-c', Path(__file__).read_text(), '__receive'])
    ssh = ['ssh', '-T', '-o', 'StrictHostKeyChecking=yes', '-o', 'ServerAliveInterval=10',
           '-o', 'ServerAliveCountMax=3', 'kl-mirror', command]
    with subprocess.Popen(ssh, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as client:
        client.stdin.write(json.dumps(req).encode() + b'\n')
        for path in paths:
            with path.open('rb') as source:
                shutil.copyfileobj(source, client.stdin)
        client.stdin.close()
        answer = client.stdout.read()
        require(client.wait() == 0, 'remote operation failed; inspect before retry')
        return json.loads(answer)


def live_check(live, expected, v, env):
    require(live['version'] == expected and live['edition'] == 'commercial' and live['installOrigin'] == ORIGIN,
            'official predecessor mismatch')
    entries = [live['platforms'][key] for key in PLATFORMS]
    flags = [item['signed'] for item in entries]
    require(all(flag is True for flag in flags) or all(flag is False for flag in flags), 'mixed live signing flags')
    if env:
        signed, files, _ = metadata(env, v)
        require(not flags[0] or signed, 'refusing signing downgrade')
        if expected == v:
            for entry, (name, (size, checksum)) in zip(entries, files.items()):
                require((entry['fileName'], entry['size'], entry['sha256'], entry['signed']) ==
                        (name, size, checksum, signed), 'same version differs from live bytes')
    return flags[0]


def confirm_live(v, env):
    # The old feed can be cached for 120s. Never treat pointer readback as rollout evidence.
    def get(suffix):
        return capture('curl', '-fsSL', '--max-redirs', '0', '--max-time', '20', '--proto', '=https',
                       '-H', 'Cache-Control: no-cache', ORIGIN + '/api/desktop/releases/latest' + suffix +
                       '?promotion=' + sha(env.encode()))
    live = json.loads(get(''))
    live_check(live, v, v, env)
    base = f'{ORIGIN}/desktop-downloads/{v}/'
    require(live['configured'] is True and live['releasePageUrl'] == base, 'unexpected fallback')
    for key in PLATFORMS:
        item = live['platforms'][key]
        require(item['url'] == base + item['fileName'], 'installer still points off-site')
    yml = get('.yml')
    win = live['platforms']['win32-x64']
    win_hash = metadata(env, v)[2]
    require(all(f"'{x}'" in yml for x in [v, win['url'], win['sha256'], win_hash]), 'Windows feed mismatch')


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('action', choices=['check', 'publish', 'rollback'])
    cli.add_argument('version')
    cli.add_argument('--expect', required=True)
    cli.add_argument('--dir', type=Path)
    cli.add_argument('--run-id', type=int)
    opts = cli.parse_args()
    v, old = opts.version, opts.expect
    version(v)
    version(old)
    nonce = os.environ.get('OC_V5_MANUAL_LEASE_NONCE', '')
    if opts.action != 'check':
        require(re.fullmatch('[0-9a-f]{32}', nonce) and os.environ.get('OC_V5_MUTATION_ADMISSION_NONCE') == nonce
                and os.environ.get('OC_V5_MANUAL_LEASE_PROOF') == LOCK + '.manual-holder'
                and os.environ.get('KL_HOST', 'kl-mirror') == 'kl-mirror'
                and os.environ.get('OC_V5_SKIP_MUTATION_LEASE', '0') == '0', 'use the production lease wrapper')
    req = dict(version=v, expect=old, nonce=nonce, phase='stage', action=opts.action)
    paths = []
    if opts.action != 'rollback':
        require(opts.dir and opts.run_id and version(v) >= version(old), 'candidate, CI run and nondecreasing version required')
        req['env'], files = candidate(opts.dir, v, opts.run_id)
        req['index'] = files['index.html']
        paths = [opts.dir / 'desktop-downloads' / v / name for name in files]
    live = json.loads(capture('curl', '-fsS', '--max-time', '20', '--proto', '=https', ORIGIN + '/api/desktop/releases/latest'))
    req['old_signed'] = live_check(live, old, v, req.get('env'))
    if opts.action == 'check':
        print('Verified candidate and live predecessor; no production writes.')
        return
    scripts = Path(__file__).resolve().parent
    state = """source "$1"; KL_HOST=kl-mirror; V5_ENV=/etc/openclaude/commercial-v5.env; DS_MODE=remote
ds_exec <<< "SELECT 1 FROM deploy_state WHERE singleton AND phase='stable' AND candidate_slot IS NULL AND candidate_release IS NULL" """
    def stable():
        require(capture('bash', '-c', state, 'desktop', scripts / 'v5-deploy-state-lib.sh') == '1', 'production not stable')
    stable()
    staged = remote(req, paths)
    page = subprocess.check_output(['curl', '-fsSL', '--max-redirs', '0', '--max-filesize', '65536',
                                    '--max-time', '20', '--proto', '=https', f'{ORIGIN}/desktop-downloads/{v}/'])
    require(sha(page) == staged['index_hash'], 'public index mismatch')
    with tempfile.TemporaryDirectory() as tmp:
        Path(tmp, 'desktop-release.env').write_text(staged['env'], encoding='ascii')
        subprocess.run(['node', scripts.parent / 'apps/desktop/scripts/stage-commercial.mjs', '--verify', tmp], check=True)
    stable()
    result = remote(dict(req, phase='activate', **staged))
    require(result['active'] == sha(staged['env'].encode()), 'pointer readback mismatch')
    print('Pointer switched to', v, '— confirming public feeds; inspect state before any retry.', flush=True)
    confirm_live(v, staged['env'])
    print('Public feeds verified; installation still requires client acceptance.')


if __name__ == '__main__':
    if sys.argv[1:] == ['__receive']:
        params = json.loads(sys.stdin.buffer.readline(32768))
        print(json.dumps(receive(ROOT, params, sys.stdin.buffer, lambda: fence(params['nonce']))))
    else:
        main()
