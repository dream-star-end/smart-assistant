#!/usr/bin/python3 -I
"""Private HarmonyOS build broker. No imports of arbitrary precompiled HAPs."""
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import signal
import subprocess
import sys

BASE = Path('/var/lib/clarvy-harmony-build')
PREWARM = Path('/usr/local/libexec/clarvy-harmony-project')
sys.path.insert(0, str(BASE))
from isolated_build import MAX, publish, require, sandbox


def _trigger_prewarm():
    try:
        st = PREWARM.lstat()
        if PREWARM.resolve() == PREWARM and st.st_uid == 0 and not (st.st_mode & 0o022) and (st.st_mode & 0o111):
            subprocess.Popen([str(PREWARM), 'prewarm'], cwd='/', stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, close_fds=True)
    except Exception:
        pass


def main():
    os.umask(0o077)
    signal.alarm(300)
    stage = 'busy'
    try:
        require(os.geteuid() == 0 and len(sys.argv) == 1 and BASE.resolve() == BASE and
                BASE.stat().st_uid == 0 and not BASE.stat().st_mode & 0o077)
        with (BASE/'build.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(shutil.disk_usage(BASE).free > 5*1024**3)
            available = next(l.split()[1] for l in Path('/proc/meminfo').read_text().splitlines()
                             if l.startswith('MemAvailable:'))
            require(int(available) > 4200*1024)
            source = sys.stdin.buffer.read(MAX+1)
            stage = 'build'
            hap = sandbox('harmony', source, base=BASE)
            if hap.startswith(b'ERROR ') and len(hap) <= 1024:
                info = json.loads(hap[6:].decode('utf-8'))
                require(isinstance(info, dict) and set(info) <= {'location', 'error'})
                out = dict(ok=False, stage=stage)
                loc = info.get('location')
                if isinstance(loc, str) and '..' not in loc and not loc.startswith('/') and re.fullmatch(
                        r'[\w./-]{1,120}\.(?:ets|ts|json5?):\d{1,6}:\d{1,6}', loc):
                    out['location'] = loc
                err = info.get('error')
                if isinstance(err, str):
                    cleaned = re.sub(r'[\x00-\x1f\x7f]+', ' ', err).strip()
                    cleaned = cleaned.encode('utf-8')[:280].decode('utf-8', 'ignore').rstrip()
                    if cleaned:
                        out['error'] = cleaned
                print(json.dumps(out, ensure_ascii=False))
                return 1
            location = re.fullmatch(rb'LOCATION ([\w./-]{1,120}\.(?:ets|ts|json5?):\d{1,6}:\d{1,6})', hap)
            if location and b'..' not in hap and not location[1].startswith(b'/'):
                print(json.dumps(dict(ok=False, stage=stage, location=location[1].decode('ascii'))))
                return 1
            stage = 'verify'
            result = sandbox('hap-check', hap, base=BASE)
            require(result.partition(b'\n')[2] == hap)
            print(json.dumps(publish(BASE/'artifacts', hashlib.sha256(source).hexdigest(), result, 'hap')))
            _trigger_prewarm()
    except Exception:
        print(json.dumps(dict(ok=False, stage=stage)))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
