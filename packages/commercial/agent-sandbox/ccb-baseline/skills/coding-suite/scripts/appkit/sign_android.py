"""Local Android test signing, for use in a trusted POSIX signer, never a build hook.

The caller supplies trusted SDK roots, an isolated per-app key directory and
a private output parent. Do not mount the key directory in a build worker.
No production key import, installation, upload or signing of existing signatures.
"""
import hashlib
import os
from pathlib import Path
import re
import secrets
import stat
import struct
import subprocess
import tempfile
import zipfile

_ALIAS = 'clarvy-local-test'
_MAX_APK = 512 * 1024 * 1024


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _direct(path):
    path = Path(path).absolute()
    _require(path.resolve() == path, 'Symlinks and non-normalized paths are not allowed')
    return path


def _private(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    _require(kind(info.st_mode) and info.st_uid == os.geteuid()
             and not info.st_mode & 0o077 and (directory or info.st_nlink == 1),
             'Unsafe Android test identity permissions or file type')


def _copy(source, dest):
    digest = hashlib.sha256()
    # Nonblocking open avoids waiting on a FIFO substituted for a regular file.
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as src:
        info = os.fstat(src.fileno())
        _require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= _MAX_APK, 'Invalid APK size/type')
        with dest.open('xb') as dst:
            while chunk := src.read(1024 * 1024):
                _require(dst.tell() + len(chunk) <= info.st_size, 'APK changed during copy')
                digest.update(chunk)
                dst.write(chunk)
            _require(dst.tell() == info.st_size, 'Incomplete APK copy')
    return digest.hexdigest()


def _unsigned(apk):
    # Inspect before opening the ZIP: cap directory size and reject ambiguous
    # trailers / ZIP64 rather than having a signing tool repair an invalid APK.
    size = apk.stat().st_size
    _require(size >= 22, 'Truncated APK')
    with apk.open('rb') as fp:
        fp.seek(-22, os.SEEK_END)
        magic, disk, start, count, total, length, offset, comment = struct.unpack('<4s4H2IH', fp.read(22))
        _require(magic == b'PK\x05\x06' and disk == start == comment == 0 and 0 < count == total < 65535
                 and length <= 16 * 1024 * 1024 and offset >= 16 and offset + length == size - 22,
                 'Unsupported APK ZIP directory')
        fp.seek(offset - 16)
        _require(fp.read(16) != b'APK Sig Block 42', 'APK has a signing block')
    with zipfile.ZipFile(apk) as archive:
        entries = archive.infolist()
        _require(len(entries) == total and min(i.header_offset for i in entries) == 0
                 and sum(i.file_size for i in entries) <= 3 * _MAX_APK, 'Unsafe APK directory')
        seen = set()
        for item in entries:
            name = item.orig_filename
            _require(name == item.filename and name not in seen and '\\' not in name
                     and not any(part in ('', '.', '..') for part in name.removesuffix('/').split('/'))
                     and all(ord(c) >= 32 for c in name) and not item.flag_bits & 1
                     and item.compress_type in (zipfile.ZIP_DEFLATED, zipfile.ZIP_STORED)
                     and not stat.S_ISLNK(item.external_attr >> 16), 'Unsafe APK entry')
            _require(not re.fullmatch(r'META-INF/(?:[^/]+\.(?:RSA|DSA|EC|SF)|SIG-[^/]+)', name, re.I),
                     'APK has a JAR signature')
            seen.add(name)
        _require('AndroidManifest.xml' in seen and archive.testzip() is None, 'Invalid APK manifest or CRC')


def _tools(work):
    java = Path(os.environ.get('JAVA_HOME', ''))
    sdk = Path(os.environ.get('ANDROID_HOME', ''))
    _require(java.is_absolute() and sdk.is_absolute(), 'Set trusted JAVA_HOME and ANDROID_HOME')
    root = sdk / 'build-tools'
    version = os.environ.get('ANDROID_BUILD_TOOLS_VERSION')
    if not version:
        versions = [p.name for p in root.iterdir() if p.is_dir() and re.fullmatch(r'\d+\.\d+\.\d+', p.name)]
        _require(versions, 'No stable Android build-tools installed')
        version = max(versions, key=lambda v: tuple(map(int, v.split('.'))))
    _require(re.fullmatch(r'\d+\.\d+\.\d+', version), 'Invalid Android build-tools version')
    bins = {'keytool': java / 'bin/keytool', 'apksigner': root / version / 'apksigner',
            'zipalign': root / version / 'zipalign'}
    _require(all(p.is_file() and os.access(p, os.X_OK) for p in bins.values()), 'Signing tools unavailable')
    env = {'PATH': str(java / 'bin') + ':/usr/bin:/bin', 'JAVA_HOME': str(java),
           'HOME': str(work), 'TMPDIR': str(work), 'LC_ALL': 'C'}

    def run(tool, *args):
        # No inherited build variables, shell, password values in argv, or raw logs.
        result = subprocess.run([bins[tool], *args], cwd=work, env=env, capture_output=True,
                                stdin=subprocess.DEVNULL, umask=0o077, timeout=120)
        if result.returncode:
            raise RuntimeError(f'{tool} {args[0]} failed (exit {result.returncode})')
        return result.stdout
    return run, version


def _identity(key_dir, run):
    import fcntl
    key_dir.mkdir(mode=0o700, exist_ok=True)
    _private(key_dir, True)
    dest = key_dir / 'identity'
    lock = os.open(key_dir, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not os.path.lexists(dest):
            _require(not any(key_dir.iterdir()), 'Expected a dedicated Android test identity directory')
            with tempfile.TemporaryDirectory(dir=key_dir) as tmp:
                stage = Path(tmp)
                pw = stage / 'password'
                pw.write_text(secrets.token_hex(32) + '\n', encoding='ascii')
                pw.chmod(0o600)
                run('keytool', '-genkeypair', '-alias', _ALIAS, '-keyalg', 'RSA', '-keysize', '3072',
                    '-validity', '3650', '-dname', 'CN=Clarvy Local Test Only', '-storetype', 'PKCS12',
                    '-keystore', stage / 'test.p12', '-storepass:file', pw, '-noprompt')
                stage.rename(dest)
        _private(dest, True)
        key, password = dest / 'test.p12', dest / 'password'
        _private(key)
        _private(password)
        der = run('keytool', '-exportcert', '-keystore', key, '-alias', _ALIAS, '-storepass:file', password)
        return key, password, hashlib.sha256(der).hexdigest()
    finally:
        os.close(lock)


def sign(source: Path, output: Path, key_dir: Path) -> dict:
    """Sign a zipaligned, unsigned APK. Publish only after verifying the exact test certificate."""
    _require(os.name == 'posix', 'Run Android test signing on an isolated POSIX worker')
    source, output, key_dir = map(_direct, (source, output, key_dir))
    _require(source.suffix.lower() == output.suffix.lower() == '.apk' and source.is_file()
             and not os.path.lexists(output) and key_dir not in source.parents
             and key_dir not in output.parents, 'Expected an APK and an unused output outside key storage')
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        work = Path(temp)
        before, after = work / 'input.apk', work / 'signed.apk'
        original = _copy(source, before)
        _unsigned(before)
        run, version = _tools(work)
        align = ['-c', '-P', '16', '4'] if int(version.split('.')[0]) >= 35 else ['-c', '4']
        run('zipalign', *align, before)
        key, password, certificate = _identity(key_dir, run)
        run('apksigner', 'sign', '--ks', key, '--ks-key-alias', _ALIAS, '--ks-pass', f'file:{password}',
            '--v2-signing-enabled', 'true', '--v3-signing-enabled', 'true', '--v4-signing-enabled',
            'false', '--out', after, before)
        proof = run('apksigner', 'verify', '--verbose', '--print-certs', after).decode('utf-8', 'replace')
        fingerprints = re.findall(r'^(?:Signer #\d+|V[\d.]+ Signer:) certificate SHA-256 digest: ([\da-fA-F]+)$', proof, re.M)
        schemes = re.findall(r'^Verified using (v[\d.]+) .*?: true$', proof, re.M)
        _require(re.search(r'^Number of signers: 1$', proof, re.M) and {f.lower() for f in fingerprints} == {certificate}
                 and 'v2' in schemes and 'v3' in schemes,
                 'Unexpected Android signer or signature scheme')
        run('zipalign', *align, after)
        digest = hashlib.sha256()
        with after.open('rb') as fp:
            while chunk := fp.read(1024 * 1024):
                digest.update(chunk)
        record = {'identity': 'local-test', 'sourceSha256': original, 'sha256': digest.hexdigest(),
                  'bytes': after.stat().st_size, 'certificateSha256': certificate, 'schemes': schemes,
                  'verified': True, 'zipaligned': True, 'buildTools': version}
        after.chmod(0o600)
        os.link(after, output)  # atomic no-clobber publication on the same filesystem
        return record
