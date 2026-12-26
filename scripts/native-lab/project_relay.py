#!/usr/bin/python3 -I
"""Owner-only broker: relay one checked, digest-addressed app, then controls."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import select
import stat
import subprocess
import sys
import time

# Select only by an operator-installed entrypoint, never a caller argument.
HARMONY = Path(__file__) == Path('/usr/local/libexec/clarvy-harmony-project')
PLATFORM = 'harmony' if HARMONY else 'android'
PART = 'hap' if HARMONY else 'apk'
CACHE = Path('/var/lib/clarvy-'+PLATFORM+'-build/artifacts')
NODE = '/usr/local/libexec/clarvy-'+PLATFORM+'-node'
MAX = 32 * 1024**2
APP = re.compile(rb'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+')


def require(ok):
    if not ok:
        raise ValueError('unavailable')


def trusted(path, folder=False):
    st = path.lstat()
    require(path.resolve() == path and st.st_uid == os.geteuid() and not st.st_mode & 0o077)
    require(stat.S_ISDIR(st.st_mode) if folder else stat.S_ISREG(st.st_mode) and st.st_nlink == 1)
    return st


def artifact(digest):
    require(re.fullmatch('[a-f0-9]{64}', digest))
    trusted(CACHE, True)
    with (CACHE/'.lock').open('rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        directory = CACHE/digest
        require(0 <= time.time()-trusted(directory, True).st_mtime < 21600)
        require(0 < trusted(directory/PART).st_size <= MAX and trusted(directory/'app').st_size <= 180)
        app = (directory/'app').read_bytes()
        data = (directory/PART).read_bytes()
        require(APP.fullmatch(app) and hashlib.sha256(data).hexdigest() == digest)
        return app, data


def forward(header, apk, source, output):
    with os.fdopen(output, 'wb') as sink:
        sink.write(header)
        sink.write(apk)
        sink.flush()
        watch = select.poll()
        watch.register(source, select.POLLIN)
        watch.register(output, 0)  # POLLERR on early ssh exit, even with no further input
        while True:
            events = dict(watch.poll())
            if output in events:
                break
            if source in events:
                part = os.read(source, 1024)
                if not part:
                    break
                sink.write(part)
                sink.flush()


def main(mode, *pins):
    require(os.geteuid() == 0 and trusted(Path(NODE)).st_mode & 0o100)
    if HARMONY and mode == 'prewarm' and not pins:
        os.execv(NODE, [NODE, 'prewarm'])
    if HARMONY:
        require(mode in ('probe', 'project-video', 'project-start') and len(pins) == 1)
    if mode == 'probe' and not pins:
        os.execv(NODE, [NODE, 'probe'])
    require(len(pins) == 1 and re.fullmatch('[a-f0-9]{64}', pins[0]))
    digest, = pins
    if mode in ('video', 'start'):
        os.execv(NODE, [NODE, mode, digest])  # pinned operator demo, never a candidate
    require(mode in ('probe', 'project-video', 'project-start'))
    app, apk = artifact(digest)
    if mode == 'probe':
        # A receipt alone is not evidence that the slot is safe or available.
        try:
            reply = subprocess.check_output([NODE, 'probe'], timeout=4.65, stdin=subprocess.DEVNULL)
        except subprocess.CalledProcessError as exc:
            if exc.returncode == 75:  # shared supervisor capacity gate, not an expired APK/HAP
                raise SystemExit(75) from None
            raise
        node = json.loads(reply)
        require(node['protocol'] == 1 and node['platform'] == PLATFORM and type(node['video']) is bool)
        print(json.dumps(dict(protocol=1, platform=PLATFORM, app=app.decode('ascii'),
                              digest=digest, video=node['video'])))
        return
    # No re-parsing of command lines or mixing bytes with control records.
    header = len(apk).to_bytes(4, 'big') + bytes([len(app)]) + app
    read, write = os.pipe()
    if not os.fork():
        os.close(read)
        try:
            forward(header, apk, 0, write)
        finally:
            os._exit(0)
    os.close(write)
    os.dup2(read, 0)
    os.close(read)
    os.execv(NODE, [NODE, mode, digest])


if __name__ == '__main__':
    try:
        main(*sys.argv[1:])
    except Exception:
        sys.exit(5)
