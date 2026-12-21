"""Fresh non-root job. The compiler & the verifier never share a writable directory."""
import io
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
            diagnostics = re.sub(rb'\x1b\[[0-9;]*m', b'', log.read(2**20))
            for line in diagnostics.splitlines():
                if b'Error Message:' not in line and b'location:' not in line:
                    continue
                loc = re.search(rb'/work/project/([\w./-]{1,120}\.(?:ets|ts|json5?)):(\d{1,6}):(\d{1,6})', line)
                if loc and (ROOT/loc[1].decode('ascii')).is_file():
                    return b'LOCATION '+b':'.join(loc.groups())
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
