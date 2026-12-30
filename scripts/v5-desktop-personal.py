#!/usr/bin/env python3
"""Publish public installer metadata for the local dogfood site, never commercial.
Run from a trusted, clean trunk checkout with the desktop tag fetched.
"""
import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import urlsplit

ROOT = Path('/var/lib/openclaude-v5-selfhost/desktop-releases')
REPO = 'dream-star-end/smart-assistant'
PLATFORMS = ('win32-x64', 'darwin-arm64', 'darwin-x64')


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def version(v):
    require(re.fullmatch(r'(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}', v), 'invalid version')
    return tuple(map(int, v.split('.')))


def capture(*args):
    return subprocess.check_output(args, text=True, timeout=60).strip()


def github(path):
    return json.loads(capture('gh', 'api', '--hostname', 'github.com', f'repos/{REPO}/{path}'))


def public_json(site, path):
    return json.loads(capture('curl', '-fsS', '--proto', '=https', '--max-time', '20', '--max-filesize',
                              '65536', '-H', 'Cache-Control: no-cache', site + path))


def binding(site, v):
    version(v)
    url = urlsplit(site)
    require(url.scheme == 'https' and url.hostname and url.hostname != 'claudeai.chat' and
            site == 'https://' + url.netloc and not url.username and not url.password, 'invalid personal site')
    return f'desktop-v{v}-personal-{hashlib.sha256(site.encode()).hexdigest()[:16]}'


def feed(site, v):
    current = public_json(site, '/api/desktop/releases/latest')
    require(current['edition'] == 'personal' and current['installOrigin'] == site and
            current['configured'] is True and current['version'] == v, 'unexpected personal feed')
    prefix = f'https://github.com/{REPO}/releases/download/{binding(site, v)}/'
    for key in PLATFORMS:
        item = current['platforms'][key]
        require(item['signed'] is False and item['url'] == prefix + item['fileName'], 'unexpected site or signer')
    return current


def descriptor(v, tag, release, directory):
    require(release['tag_name'] == tag and release['prerelease'] and not release['draft'], 'not personal release')
    require(re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ', release['published_at']), 'bad release time')
    assets = {a['name']: a for a in release['assets'] if a['state'] == 'uploaded'}
    fields = {'RELEASE_VERSION': v, 'RELEASE_PUBLISHED_AT': release['published_at'], 'WIN_SIGNED': '0', 'MAC_SIGNED': '0'}
    for key, name in [('WIN', f'Clarvy-Setup-{v}-x64.exe'), ('MAC_ARM64', f'Clarvy-{v}-arm64.dmg'),
                      ('MAC_X64', f'Clarvy-{v}-x64.dmg')]:
        item = assets[name]
        url = f'https://github.com/{REPO}/releases/download/{tag}/{name}'
        file = directory / name
        require(item['browser_download_url'] == url and file.is_file() and not file.is_symlink() and
                0 < item['size'] == file.stat().st_size <= 2**31, 'wrong installer or length')
        with file.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        require(item['digest'] == 'sha256:' + digest, 'installer checksum mismatch')
        fields[key + ('_DOWNLOAD_URL' if key == 'WIN' else '_URL')] = url
        fields[key + '_SHA256'] = digest
        fields[key + '_SIZE'] = str(item['size'])
        if key == 'WIN':
            with file.open('rb') as stream:
                fields['WIN_SHA512'] = base64.b64encode(hashlib.file_digest(stream, 'sha512').digest()).decode()
    return ''.join(f'OC_DESKTOP_{key}={val}\n' for key, val in fields.items()).encode('ascii')


def commit(root, previous, raw):
    # Serialize metadata switches and never overwrite a different release of the same version.
    root.mkdir(mode=0o700, exist_ok=True)
    require(not root.is_symlink() and root.stat().st_uid == os.geteuid() and
            not root.stat().st_mode & 0o077, 'unsafe personal release directory')
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = root / 'current.env'
        require(not current.is_symlink(), 'unexpected pointer')
        prior = current.read_bytes() if current.exists() else None
        if prior is not None:
            require(prior.startswith(f'OC_DESKTOP_RELEASE_VERSION={previous}\n'.encode()), 'pointer changed')
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            for target, data in [(root / (previous + '.env'), prior), (current, raw)]:
                if data is None:
                    continue
                if target != current and target.exists():
                    require(target.read_bytes() == data, 'history conflict')
                    continue
                staged = Path(tmp) / 'metadata'
                with staged.open('xb') as out:
                    os.fchmod(out.fileno(), 0o600)
                    out.write(data)
                    out.flush()
                    os.fsync(out.fileno())
                os.replace(staged, target)
                os.fsync(fd)
    finally:
        os.close(fd)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('action', choices=['check', 'publish'])
    cli.add_argument('version')
    cli.add_argument('--expect', required=True)
    cli.add_argument('--run-id', type=int, required=True)
    cli.add_argument('--dir', type=Path, required=True)
    a = cli.parse_args()
    require(version(a.version) > version(a.expect), 'upgrade only')
    site = capture('gh', 'variable', 'get', 'CLARVY_PERSONAL_ORIGIN', '-R', REPO)
    tag = binding(site, a.version)
    require(public_json(site, '/api/client/bootstrap')['deployEnv'] == 'dogfood', 'not dogfood')
    commit_id = capture('git', 'rev-parse', '--verify', f'refs/tags/{tag}^{{commit}}')
    subprocess.run(['git', 'merge-base', '--is-ancestor', commit_id, 'origin/feat/v5-aurora-rewrite'], check=True)
    run = github(f'actions/runs/{a.run_id}')
    require((run['id'], run['path'], run['event'], run['head_branch'], run['head_sha'], run['conclusion']) ==
            (a.run_id, '.github/workflows/v5-desktop.yml', 'push', tag, commit_id, 'success'), 'unverified tag run')
    raw = descriptor(a.version, tag, github('releases/tags/' + tag), a.dir)
    feed(site, a.expect)
    if a.action == 'check':
        print('Verified personal tag run, site, predecessor and three installer digests. No writes.')
        return
    require(os.geteuid() == 0 and ROOT.parent.is_dir() and not ROOT.parent.is_symlink() and
            ROOT.parent.stat().st_uid == 0 and not ROOT.parent.stat().st_mode & 0o022, 'not local selfhost')
    require(not capture('git', 'status', '--porcelain'), 'clean checkout required')
    commit(ROOT, a.expect, raw)
    print('Personal pointer switched; verify the live feed before any retry.', flush=True)
    feed(site, a.version)
    print('Personal feed active.')


if __name__ == '__main__':
    main()
