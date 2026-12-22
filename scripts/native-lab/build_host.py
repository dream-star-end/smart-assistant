#!/usr/bin/python3 -I
"""Owner-only build broker. Receives bytes, never paths or a command."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess as sp
import sys
import tempfile
import time

BASE = Path('/var/lib/clarvy-android-build')
MAX = 32*1024*1024
APP = re.compile(rb'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+')


def require(ok):
    if not ok:
        raise ValueError('not ready')


def sandbox(mode, data, *, base=None):
    if base is None:
        base = BASE
    harmony = base == Path('/var/lib/clarvy-harmony-build')
    modes = ('harmony', 'hap-check') if harmony else ('java', 'gradle', 'verify', 'sign')
    require((harmony or base == BASE) and mode in modes and 0 < len(data) <= MAX)
    # Separate process namespace, no host sockets, no workspace or user home.
    props = [
        'Type=exec', 'DynamicUser=yes', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=',
        'RootDirectory='+str(base/'root'), 'WorkingDirectory=/work', 'MountAPIVFS=yes',
        'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateNetwork=yes', 'PrivateDevices=yes',
        'ProtectKernelTunables=yes', 'ProtectControlGroups=yes', 'ProtectKernelModules=yes',
        'ProtectKernelLogs=yes', 'ProtectClock=yes', 'ProtectProc=invisible', 'PrivateIPC=yes',
        'RestrictNamespaces=yes', 'RestrictSUIDSGID=yes', 'LockPersonality=yes',
        'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK', 'IPAddressDeny=any',
        'IPAddressAllow=localhost', 'InaccessiblePaths=-/run/dbus -/dev/log -/dev/mqueue -/var/tmp'+('' if mode=='harmony' else ' -/tmp'),
        'TemporaryFileSystem=/work:rw,nosuid,nodev,size=1200M,mode=1777',
        'MemoryMax=2400M','MemoryHigh=1900M','MemorySwapMax=0','TasksMax=180','LimitCORE=0',
        'LimitFSIZE=100M','RuntimeMaxSec=176','TimeoutStopSec=5','CPUQuota=175%','CPUWeight=5',
        'IOWeight=10','Nice=15','OOMScoreAdjust=900','UMask=0077',
    ]
    env = ['LANG=C.UTF-8','LC_ALL=C.UTF-8','JAVA_HOME=/jdk','ANDROID_HOME=/sdk','ANDROID_SDK_ROOT=/sdk',
           'GRADLE_USER_HOME=/work/home/gradle','HOME=/work/home','TMPDIR=/work/tmp','PATH=/jdk/bin:/usr/bin:/bin',
           'JAVA_TOOL_OPTIONS=-Djava.io.tmpdir=/work/tmp -Duser.home=/work/home -XX:ActiveProcessorCount=2']
    cmd = ['/usr/bin/systemd-run','--quiet','--wait','--pipe','--collect',
           '--unit=clarvy-android-build-'+mode]
    if harmony:
        cmd[-1] = '--unit=clarvy-harmony-build-'+mode
        env = ['LANG=C.UTF-8', 'PATH=/usr/bin:/bin']
        if mode == 'harmony':
            props.extend(['MountImages='+str(base/'sdk.sqfs')+':/clt:ro',
                          'TemporaryFileSystem=/tmp:rw,nosuid,nodev,size=256M,mode=1777'])
    for prop in props:
        cmd.extend(['-p',prop])
    cmd.extend('--setenv='+item for item in env)
    cmd.extend(['/usr/bin/python3','-I','-B','/runner.py',mode])
    with tempfile.TemporaryFile(dir=base) as out:
        result = sp.run(cmd,input=data,stdout=out,stderr=sp.DEVNULL,cwd='/',
                        env={'LANG':'C.UTF-8','PATH':'/usr/bin:/bin'},timeout=193)
        require(result.returncode == 0 and 0 < os.fstat(out.fileno()).st_size <= MAX+182)
        out.seek(0)
        return out.read(MAX+182)


def publish(cache, source, result, part='apk'):
    require(part in ('apk','hap'))
    app, sep, apk = result.partition(b'\n')
    require(sep and APP.fullmatch(app) and len(app) <= 180 and apk.startswith(b'PK\x03\x04') and len(apk) <= MAX)
    digest = hashlib.sha256(apk).hexdigest()
    now = int(time.time())
    cache.mkdir(mode=0o700,exist_ok=True)
    require(cache.resolve() == cache and cache.stat().st_uid == os.getuid() and not cache.stat().st_mode & 0o077)
    with tempfile.TemporaryDirectory(dir=cache) as job:
        path = Path(job)
        (path/part).write_bytes(apk)
        (path/'app').write_bytes(app)
        with (cache/'.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            present = []
            for old in cache.iterdir():
                if re.fullmatch('[a-f0-9]{64}',old.name):
                    require(old.is_dir() and old.resolve() == old and old.stat().st_uid == os.getuid())
                    present.append(old)
            dest = cache/digest
            if dest.exists():
                require((dest/'app').read_bytes()==app and (dest/part).read_bytes()==apk)
                os.utime(dest,None)
            else:
                path.rename(dest)
            for i,old in enumerate(sorted((d for d in present if d!=dest),
                                          key=lambda d:d.stat().st_mtime,reverse=True)):
                if i>=5 or old.stat().st_mtime < now-21600:
                    for item in ['app',part]:
                        (old/item).unlink()
                    old.rmdir()
    return dict(ok=True,source=source,app=app.decode('ascii'),digest=digest)


def main():
    os.umask(0o077)
    stage = 'busy'
    import signal
    signal.alarm(415)
    try:
        require(os.geteuid()==0 and len(sys.argv)==1 and BASE.is_dir() and BASE.resolve()==BASE
                and BASE.stat().st_uid==0 and not BASE.stat().st_mode & 0o077)
        with (BASE/'build.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            require(shutil.disk_usage(BASE).free > 5*1024**3)
            available = next(l.split()[1] for l in Path('/proc/meminfo').read_text().splitlines()
                             if l.startswith('MemAvailable:'))
            require(int(available)>4200*1024)
            data = sys.stdin.buffer.read(MAX+9)
            mode,sep,payload = data.partition(b'\n')
            require(mode in (b'java',b'gradle',b'apk') and sep and 0<len(payload)<=MAX)
            stage = mode.decode('ascii')
            artifact = payload if stage=='apk' else sandbox(stage,payload)
            if stage in ('java', 'gradle') and artifact.startswith(b'ERROR ') and len(artifact) <= 1024:
                info = json.loads(artifact[6:].decode('utf-8'))
                require(isinstance(info, dict) and set(info) <= {'location', 'error'})
                out = dict(ok=False, stage=stage)
                loc = info.get('location')
                if isinstance(loc, str) and '..' not in loc and not loc.startswith('/') and re.fullmatch(
                        r'[\w./-]{1,120}\.(?:java|kt|xml|gradle(?:\.kts)?):\d{1,6}(?::\d{1,6})?', loc):
                    out['location'] = loc
                err = info.get('error')
                if isinstance(err, str):
                    cleaned = re.sub(r'[\x00-\x1f\x7f]+', ' ', err).strip()
                    cleaned = cleaned.encode('utf-8')[:280].decode('utf-8', 'ignore').rstrip()
                    if cleaned:
                        out['error'] = cleaned
                print(json.dumps(out, ensure_ascii=False))
                return 1
            stage = 'verify'
            result = sandbox('sign' if mode==b'java' else 'verify',artifact)
            print(json.dumps(publish(BASE/'artifacts',hashlib.sha256(data).hexdigest(),result)))
    except Exception:
        print(json.dumps(dict(ok=False,stage=stage)))
        return 1
    return 0


if __name__=='__main__':
    sys.exit(main())
