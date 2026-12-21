"""Receive a bounded project only inside a disposable device's private tmpfs."""
import hashlib
import os
import re
import select
import subprocess
import time
from pathlib import Path

MAX = 32 * 1024**2
TARGET = Path('/work/home/project.apk')


def require(ok):
    if not ok:
        raise ValueError('invalid Android preview')


def receive(fd, dest, digest):
    require(re.fullmatch(r'[a-f0-9]{64}', digest))
    deadline = time.monotonic()+30

    def take(length):
        data = bytearray()
        while len(data) < length:
            remaining = deadline-time.monotonic()
            require(remaining > 0 and select.select([fd], [], [], remaining)[0])
            chunk = os.read(fd, min(65536, length-len(data)))
            require(chunk)
            data.extend(chunk)
        return bytes(data)

    length = int.from_bytes(take(4), 'big')
    name = take(1)[0]
    require(0 < length <= MAX and 0 < name <= 180)
    app = take(name).decode('ascii')
    require(re.fullmatch(r'[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+', app))
    require(not app.startswith(('com.google.android.', 'com.android.', 'android.')))
    payload = take(length)
    require(hashlib.sha256(payload).hexdigest() == digest)
    with dest.open('xb') as out:
        out.write(payload)
    dest.chmod(0o400)
    return app


def admit(digest, jobs):
    require(os.geteuid() != 0 and TARGET.parent.resolve() == TARGET.parent and
            TARGET.parent.stat().st_uid == os.getuid() and not TARGET.parent.stat().st_mode & 0o077)
    app = receive(0, TARGET, digest)
    require(jobs.usable_app(app))
    jobs._check_apk(TARGET, app)
    manifest = subprocess.check_output(['aapt2', 'dump', 'badging', str(TARGET)], timeout=12,
                                       text=True, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    require(re.search(r"^launchable-activity: name='[^']+'", manifest, re.M))
    require(not re.search(r"^package: .* split='", manifest, re.M))
    minimum = re.findall(r"^sdkVersion:'([^']+)'", manifest, re.M)
    require(not minimum or (len(minimum) == 1 and 1 <= int(minimum[0]) <= 29))
    abis = re.findall(r'^native-code: (.+)$', manifest, re.M)
    require(not abis or (len(abis) == 1 and "'x86'" in abis[0].split()))
    return app
