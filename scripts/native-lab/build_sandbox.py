"""Run only inside the dedicated, empty, offline Android build root."""
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import socket
import stat
import subprocess
import sys
import zipfile
from xml.etree import ElementTree as ET

MAX = 32 * 1024**2
SDK = Path('/sdk')
JAR = SDK/'platforms/android-36/android.jar'
BIN = SDK/'build-tools/37.0.0'
APP = re.compile(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+')
BASE = Path('/work')
_ANSI_RE = re.compile(rb'\x1b\[[0-9;]*[A-Za-z]')
_ABS_PATH_RE = re.compile(r'/(?:sdk|jdk|gradle|home|var|root|tmp|etc|opt|usr|run|work|dev)/[^\s\'",;:\])\}]+')
_SECRET_RE = re.compile(
    r'(?i)(?:-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?|bearer\s+[A-Za-z0-9._~+/=-]{8,}|'
    r'(?:password|passwd|secret|token|apikey|api_key|private_key|storePassword|keyPassword)\s*[:=]\s*[^\s,;\"\'`]+)'
)
_ANDROID_LOC_RE = re.compile(r'(?:/work/(?:source|gen)/)?([\w./-]{1,120}\.(?:java|kt|xml|gradle(?:\.kts)?)):(\d{1,6})(?::(\d{1,6}))?')
_ANDROID_ERR_RE = re.compile(r'(?i)(?:\berror:|^\s*e:\s|Execution failed for task|Compilation failed|FAILURE:|Exception in thread)')


class BuildDiagnosticError(Exception):
    def __init__(self, diag):
        super().__init__('build failed')
        self.diag = diag


def _truncate_utf8(text, max_bytes=280):
    raw = text.encode('utf-8')
    if len(raw) <= max_bytes:
        return text
    return raw[:max_bytes].decode('utf-8', 'ignore').rstrip()


def _sanitize_error(text):
    cleaned = text.replace('/work/source/', '').replace('/work/gen/', '').replace('/work/', '')
    cleaned = _SECRET_RE.sub('[REDACTED]', cleaned)
    cleaned = _ABS_PATH_RE.sub('[PATH]', cleaned)
    cleaned = re.sub(r'[\x00-\x1f\x7f]+', ' ', cleaned).strip()
    return _truncate_utf8(cleaned, 280)


def extract_error(output, root=None):
    raw = output if isinstance(output, bytes) else str(output).encode('utf-8', 'replace')
    lines = [l.decode('utf-8', 'replace').strip() for l in _ANSI_RE.sub(b'', raw).splitlines()]
    lines = [l for l in lines if l]
    location = None
    best = None
    what_went_wrong = False
    for line in lines:
        if location is None:
            m_loc = _ANDROID_LOC_RE.search(line)
            if m_loc:
                rel = m_loc.group(1)
                if '..' not in rel and not rel.startswith('/'):
                    loc = f'{rel}:{m_loc.group(2)}' + (f':{m_loc.group(3)}' if m_loc.group(3) else '')
                    location = loc
        if line.startswith('* What went wrong:'):
            what_went_wrong = True
            continue
        if what_went_wrong and line.startswith('>'):
            best = line.lstrip('> ').strip()
            break
        if best is None and _ANDROID_ERR_RE.search(line):
            best = line
    if best is None and lines:
        best = lines[0]
    result = {}
    if location:
        result['location'] = location
    if best:
        msg = _sanitize_error(best)
        if msg:
            result['error'] = msg
    return result


def require(ok):
    if not ok:
        raise ValueError('invalid build')


def run(*args, text=False, env=None):
    cmd = list(map(str, args))
    tool = Path(cmd[0]).name if cmd else ''
    capture_diag = (env is None and tool in ('aapt2', 'javac', 'java', 'gradle')
                    and not (tool == 'aapt2' and len(cmd) >= 2 and cmd[1] == 'dump'))
    if capture_diag:
        merge = tool == 'gradle'
        p = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, timeout=150, check=False,
            stdout=subprocess.PIPE if (text or merge) else subprocess.DEVNULL,
            stderr=subprocess.STDOUT if merge else subprocess.PIPE,
            cwd=BASE, env=env,
        )
        if p.returncode != 0:
            raw_err = (p.stdout or b'') if merge else (p.stderr or b'')
            diag = extract_error(raw_err[:2**20], BASE/'source')
            if diag:
                raise BuildDiagnosticError(diag)
            raise subprocess.CalledProcessError(p.returncode, cmd)
        return p.stdout.decode('utf-8', 'replace') if text else ''
    p = subprocess.run(cmd, stdin=subprocess.DEVNULL, timeout=150, check=True,
                       stdout=subprocess.PIPE if text else subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       cwd=BASE, env=env)
    return p.stdout.decode('utf-8', 'replace') if text else ''


def unpack(raw, root):
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        entries = z.infolist()
        require(0 < len(entries) <= 4096 and sum(f.file_size for f in entries) <= MAX)
        for f in entries:
            path = PurePosixPath(f.filename)
            require(not path.is_absolute() and path.parts and str(path) == f.orig_filename and
                    all(not s.startswith('.') for s in path.parts) and len(f.filename.encode()) <= 300 and
                    not re.search(r'[\x00-\x1f\\:]', f.filename) and f.compress_type == zipfile.ZIP_STORED and
                    not stat.S_ISLNK(f.external_attr >> 16) and not f.flag_bits & 1)
            require('build' not in path.parts and path.suffix.lower() not in ('.apk', '.aab', '.apks'))
            dest = root/path
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open('xb') as out:
                out.write(z.read(f))


def java(root):
    manifest = root/'AndroidManifest.xml'
    body = manifest.read_bytes()
    require(len(body) < 256 * 1024 and b'<!DOCTYPE' not in body.upper())
    doc = ET.fromstring(body)
    require(APP.fullmatch(doc.attrib['package']))
    source = sorted(root.rglob('*.java'))
    require(source and not list(root.rglob('*.kt')))
    args = [BIN/'aapt2', 'link', '-I', JAR, '--manifest', manifest, '--java', 'gen', '-o', 'app.apk']
    if (root/'res').is_dir():
        run(BIN/'aapt2', 'compile', '--dir', root/'res', '-o', 'resources.zip')
        args.append('resources.zip')
    if (root/'assets').is_dir():
        args.extend(['-A', root/'assets'])
    run(*args)
    for folder in ['classes', 'dex']:
        (BASE/folder).mkdir()
    # Do not load annotation processors, classpaths or dependency hooks.
    run('/jdk/bin/javac', '-proc:none', '-encoding', 'UTF-8', '-source', '8', '-target', '8',
        '-bootclasspath', JAR, '-d', 'classes', *source, *sorted((BASE/'gen').rglob('*.java')))
    sdk = doc.find('uses-sdk')
    minimum = int(sdk.get('{http://schemas.android.com/apk/res/android}minSdkVersion', '21')) if sdk is not None else 21
    require(1 <= minimum <= 29)
    run('/jdk/bin/java', '-Xmx480m', '-cp', BIN/'lib/d8.jar', 'com.android.tools.r8.D8',
        '--min-api', minimum, '--lib', JAR, '--output', 'dex', *sorted((BASE/'classes').rglob('*.class')))
    with zipfile.ZipFile('app.apk', 'a') as apk:
        for dex in sorted((BASE/'dex').glob('classes*.dex')):
            apk.write(dex, dex.name)
    run(BIN/'zipalign', '4', 'app.apk', 'unsigned.apk')
    return BASE/'unsigned.apk'


def gradle(root):
    require(any((root/name).is_file() for name in ('settings.gradle','settings.gradle.kts')))
    # Trusted distribution only. The project itself may run code, so this
    # process has no keys, source mounts, network or writable shared cache.
    run('/gradle/bin/gradle', '-p', root, '--offline', '--no-daemon', '--max-workers=2',
        '--no-build-cache', '--no-configuration-cache', '-Dorg.gradle.jvmargs=-Xmx700m -Djava.io.tmpdir=/work/tmp',
        ':app:assembleDebug')
    outputs = list((root/'app/build/outputs/apk/debug').glob('*.apk'))
    require(len(outputs) == 1)
    return outputs[0]


def verify(data, sign):
    path = BASE/'test.apk'
    path.write_bytes(data)
    with zipfile.ZipFile(path) as z:
        entries = z.infolist()
        names = z.namelist()
        require(len(names) == len(set(names)) and len(names) < 15000 and
                sum(f.file_size for f in entries) < 512*1024**2)
        require('AndroidManifest.xml' in names and 'classes.dex' in names and
                z.read('classes.dex').startswith(b'dex\n') and z.testzip() is None)
        abis = {n.split('/')[1] for n in names if n.startswith('lib/') and n.endswith('.so')}
        require(not abis or 'x86' in abis)
    if sign:
        password = secrets.token_hex(24)
        env = dict(os.environ, LAB_PASS=password)
        run('/jdk/bin/keytool', '-genkeypair', '-keystore', 'once.p12', '-alias', 'preview',
            '-storetype', 'PKCS12', '-dname', 'CN=Local Android Preview', '-keyalg', 'RSA',
            '-keysize', '2048', '-validity', '30', '-storepass:env', 'LAB_PASS', '-noprompt', env=env)
        run(BIN/'apksigner', 'sign', '--ks', 'once.p12', '--ks-pass', 'env:LAB_PASS',
            '--out', 'signed.apk', path, env=env)
        path = BASE/'signed.apk'
    text = run(BIN/'apksigner', 'verify', '--verbose', path, text=True)
    require(re.search(r'^Verified using v[23] .*: true$', text, re.M)
            and re.search(r'^Number of signers: 1$', text, re.M))
    text = run(BIN/'aapt2', 'dump', 'badging', path, text=True)
    names = re.findall(r"^package: name='([^']+)'", text, re.M)
    require(len(names) == 1 and len(names[0]) <= 180 and APP.fullmatch(names[0]))
    require(not names[0].startswith(('android.', 'com.android.', 'com.google.android.')))
    require(re.search(r"^launchable-activity: name='[^']+'", text, re.M))
    require(not re.search(r"^package: .* split='", text, re.M))
    minimum = re.findall(r"^sdkVersion:'([^']+)'", text, re.M)
    require(not minimum or (len(minimum) == 1 and 1 <= int(minimum[0]) <= 29))
    require(path.stat().st_size <= MAX)
    return names[0].encode()+b'\n'+path.read_bytes()


def main(mode):
    require(os.geteuid() != 0 and os.getcwd() == '/work' and not os.access('/sdk', os.W_OK))
    require({s for _,s in socket.if_nameindex()} == {'lo'})
    require(not Path('/dev/kvm').exists() and not Path('/run/docker.sock').exists())
    os.umask(0o077)
    for name in ['home','tmp']:
        (BASE/name).mkdir()
    data = sys.stdin.buffer.read(MAX+1)
    require(0 < len(data) <= MAX)
    if mode in ('verify','sign'):
        out = verify(data, mode == 'sign')
    else:
        root = BASE/'source'
        root.mkdir()
        unpack(data, root)
        try:
            path = {'java':java, 'gradle':gradle}[mode](root)
        except BuildDiagnosticError as exc:
            sys.stdout.buffer.write(
                b'ERROR ' + json.dumps(exc.diag, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            )
            return
        require(path.is_relative_to(BASE) and path.resolve() == path and path.is_file()
                and path.stat().st_nlink == 1 and 0 < path.stat().st_size <= MAX)
        with path.open('rb') as f:
            out = f.read(MAX+1)
        require(0 < len(out) <= MAX)
    sys.stdout.buffer.write(out)


if __name__ == '__main__':
    try:
        main(*sys.argv[1:])
    except Exception as e:
        # Do not expose arbitrary compiler output, source or key paths.
        print('build step failed:', type(e).__name__, file=sys.stderr)
        sys.exit(1)
