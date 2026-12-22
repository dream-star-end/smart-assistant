"""Fresh non-root job. The compiler & the verifier never share a writable directory."""
import io
import json
import tempfile
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import zipfile

sys.path.insert(0, '/')
from project_hap import inspect_hap, MAX

ROOT = Path('/work/project')
_ANSI_RE = re.compile(rb'\x1b\[[0-9;]*[A-Za-z]')
_LOC_RE = re.compile(rb'/work/project/([\w./-]{1,120}\.(?:ets|ts|json5?)):(\d{1,6}):(\d{1,6})')
_ABS_PATH_RE = re.compile(r'/(?:work|clt|home|var|root|tmp|etc|opt|usr|run|dev|sdk|jdk)/[^\s\'",;:\])\}]+')
_SECRET_RE = re.compile(
    r'(?i)(?:-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?|bearer\s+[A-Za-z0-9._~+/=-]{8,}|'
    r'(?:password|passwd|secret|token|apikey|api_key|private_key|storePassword|keyPassword)\s*[:=]\s*[^\s,;\"\'`]+)'
)
_GENERIC_HVIGOR_RE = re.compile(r'(?i)^(?:BUILD FAILED\b|Failed :|ArkTS Compiler Error\s*$|\d+\s+ERROR:)')


def _truncate_utf8(text, max_bytes=280):
    raw = text.encode('utf-8')
    if len(raw) <= max_bytes:
        return text
    return raw[:max_bytes].decode('utf-8', 'ignore').rstrip()


def _sanitize_error(text, strip_at_file=False):
    cleaned = text.replace('/work/project/', '')
    if strip_at_file:
        cleaned = re.sub(r'\s*At File:\s*[\w./-]+\.(?:ets|ts|json5?):\d+:\d+\s*$', '', cleaned)
    cleaned = _SECRET_RE.sub('[REDACTED]', cleaned)
    cleaned = _ABS_PATH_RE.sub('[PATH]', cleaned)
    cleaned = re.sub(r'[\x00-\x1f\x7f]+', ' ', cleaned).strip()
    return _truncate_utf8(cleaned, 280)


def extract_error(diagnostics, root=ROOT):
    cleaned = _ANSI_RE.sub(b'', diagnostics)
    location = None
    first_msg = None
    specific_err = None
    generic_err = None
    for raw_line in cleaned.splitlines():
        if location is None and (b'Error Message:' in raw_line or b'location:' in raw_line
                                 or b'At File:' in raw_line or b'ERROR:' in raw_line):
            loc = _LOC_RE.search(raw_line)
            if loc:
                rel = loc[1].decode('ascii', 'ignore')
                if '..' not in rel and not rel.startswith('/') and (root / rel).is_file():
                    location = f'{rel}:{loc[2].decode("ascii")}:{loc[3].decode("ascii")}'
        line = raw_line.decode('utf-8', 'replace').strip()
        if not line:
            continue
        if first_msg is None:
            m_msg = re.search(r'Error Message:\s*(.+)$', line)
            if m_msg:
                first_msg = m_msg.group(1).strip()
        if specific_err is None:
            m_err = re.search(r'(?:^|\s)ERROR:\s*(.+)$', line)
            if m_err:
                body = m_err.group(1).strip()
                if generic_err is None:
                    generic_err = body
                if not _GENERIC_HVIGOR_RE.search(body):
                    specific_err = body
    raw_msg = first_msg or specific_err or generic_err
    result = {}
    if location:
        result['location'] = location
    if raw_msg:
        msg = _sanitize_error(raw_msg, strip_at_file=bool(location))
        if msg:
            result['error'] = msg
    return result


def require(condition):
    if not condition:
        raise ValueError('unsupported project')


def unpack(payload, root):
    root.mkdir(mode=0o700)
    with zipfile.ZipFile(io.BytesIO(payload)) as z:
        require(0 < len(z.infolist()) <= 4096)
        total = 0
        for info in z.infolist():
            name = info.filename
            total += info.file_size
            require(name == info.orig_filename and 0 < len(name.encode()) <= 300 and
                    all(part and not part.startswith('.') for part in name.split('/')) and
                    not re.search(r'[\x00-\x1f\\:]', name) and stat.S_IFMT(info.external_attr >> 16) in (0, stat.S_IFREG)
                    and info.compress_type == zipfile.ZIP_STORED and total <= MAX)
            dest = root/name
            dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with dest.open('xb') as out:
                out.write(z.read(info))


def build(payload):
    unpack(payload, ROOT)
    conf = Path('/work/home/.hvigor')
    conf.mkdir()
    (conf/'hvigor-config.json5').write_text('{"properties":{"hvigor.dependency.useNpm":true}}')
    sdk = '/clt/command-line-tools'
    node = sdk+'/tool/node'
    jre = sdk+'/tool/jre'
    env = dict(DEVECO_CLI_CLT_PATH=sdk, DEVECO_SDK_HOME=sdk+'/sdk', JAVA_HOME=jre, NODE_HOME=node,
               PATH=f'{sdk}/bin:{jre}/bin:{node}/bin:/usr/bin:/bin', HOME='/work/home',
               USER='builder', LANG='C.UTF-8', LC_ALL='C.UTF-8', TZ='UTC', CI='1',
               TMPDIR='/work/tmp', NODE_OPTIONS='--max-old-space-size=1800', npm_config_offline='true',
               npm_config_fetch_retries='0', DEVECO_CLI_DISABLE_UPDATE='all', DEVECO_CLI_DISABLE_TELEMETRY='1',
               JAVA_TOOL_OPTIONS='-Duser.home=/work/home -Djava.io.tmpdir=/work/tmp -XX:ActiveProcessorCount=2')
    cmd = [sdk+'/bin/hvigorw', '--mode', 'module', '-p', 'product=default', '-p', 'module=entry@default',
           '-p', 'buildMode=release', 'assembleHap', '--no-daemon']
    # Diagnostics never cross the boundary verbatim. Only the stage and
    # numeric positions are useful; project logs may contain secrets/instructions.
    with tempfile.TemporaryFile(dir='/work') as log:
        proc = subprocess.run(cmd, env=env, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log,
                              stderr=subprocess.STDOUT, timeout=170)
        if proc.returncode:
            log.seek(0)
            diag = extract_error(log.read(2**20), ROOT)
            if diag:
                return b'ERROR ' + json.dumps(diag, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            raise ValueError('build failed')
    hap, = (ROOT/'entry/build').rglob('*-unsigned.hap')
    require(hap.resolve() == hap and hap.is_file() and hap.stat().st_nlink == 1 and 0 < hap.stat().st_size <= MAX)
    return hap.read_bytes()


def main(mode):
    require(os.geteuid() != 0 and os.getcwd() == '/work' and not os.access('/', os.W_OK)
            and sorted(os.listdir('/sys/class/net')) == ['lo'] and mode in ('harmony', 'hap-check'))
    for name in ('home', 'tmp'):
        Path(name).mkdir(mode=0o700)
    data = sys.stdin.buffer.read(MAX+1)
    require(0 < len(data) <= MAX)
    if mode == 'harmony':
        require(not os.access('/clt', os.W_OK))
        sys.stdout.buffer.write(build(data))
    else:
        app, _ = inspect_hap(data)
        sys.stdout.buffer.write(app.encode('ascii')+b'\n'+data)


if __name__ == '__main__':
    main(sys.argv[1])
