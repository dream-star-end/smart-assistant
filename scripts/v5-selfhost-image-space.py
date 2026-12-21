"""Personal host, read-only. Never print untrusted image history or Docker errors.

python3 -IB scripts/v5-selfhost-image-space.py [--check-rebuild | --candidate sha256:...]
No args: report only. --check-rebuild: advisory 75 for insufficient staging space.
--candidate: compare an already-local image; 1 if not leaner or CLI archives
persist. No build, pull, prune, service change or authority to activate an image.
"""
import json
import os
import re
import socket
import subprocess
import sys

IMAGE = re.compile(r'sha256:[a-f0-9]{64}')
ARCHIVE = re.compile(r'^COPY\s+.*(?:cursor|antigravity).*?\.(?:tar(?:\.gz)?|tgz)\b', re.I)
RESERVE = 8 * 1024**3


def docker(*args):
    # No context selection from user profiles, no remote host, no stderr relay.
    return subprocess.run(
        ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', *args],
        env={'PATH': '/usr/bin:/bin'}, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=30,
    ).stdout.decode('utf-8').strip()


def active():
    value = docker('inspect', '--type=container', '--format',
                   '{{if .State.Running}}{{.Image}}{{end}}', 'oc-v5-u3')
    if not IMAGE.fullmatch(value):
        raise ValueError
    return value


def measure(image):
    if not IMAGE.fullmatch(image):
        raise ValueError
    metadata = docker('image', 'inspect', '--format',
                      '{{.Id}} {{len .RootFS.Layers}} {{.Size}}', image)
    identity, count, reported = metadata.split()
    if identity != image or not count.isdigit() or not reported.isdigit() or not int(reported):
        raise ValueError
    # --human=false yields exact byte counts, not rounded MB strings.
    lines = docker('image', 'history', '--human=false', '--no-trunc',
                   '--format', '{{json .}}', image)
    total = layers = copies = archive_bytes = 0
    for line in lines.splitlines():
        record = json.loads(line)
        size = str(record['Size'])
        if not re.fullmatch(r'[0-9]+', size) or not isinstance(record['CreatedBy'], str):
            raise ValueError
        size = int(size)
        if not size:
            continue
        layers += 1
        total += size
        if ARCHIVE.search(record['CreatedBy']):
            copies += 1
            archive_bytes += size
    if not layers or layers != int(count):
        raise ValueError
    # History and inspect.Size describe different views of the same image.
    # Neither counts exclusive physical blocks or proves removable bytes.
    return dict(image=image[7:19], layers=layers, layer_bytes=total,
                inspect_size_bytes=int(reported), cli_archive_layers=copies,
                cli_archive_layer_bytes=archive_bytes)


def main(argv):
    if socket.gethostname() != 'v3-dev-sg':
        raise ValueError
    compare = len(argv) == 2 and argv[0] == '--candidate' and IMAGE.fullmatch(argv[1])
    if argv and not compare and argv != ['--check-rebuild']:
        raise ValueError
    current = active()
    base = measure(current)
    fs = os.statvfs('/')
    free = fs.f_bavail * fs.f_frsize
    # Conservative proxy: one expanded predecessor plus the release floor.
    # BuildKit, distribution and layer sharing can all change the real peak.
    gap = max(0, base['layer_bytes'] + RESERVE - free)
    out = dict(runtime=base, available_bytes=free, reserve_bytes=RESERVE,
               estimated_staging_gap_bytes=gap, advisory=True)
    rc = 75 if argv == ['--check-rebuild'] and gap else 0
    if compare:
        candidate = measure(argv[1])
        delta = base['layer_bytes'] - candidate['layer_bytes']
        out.update(candidate=candidate, layer_reduction_bytes=delta)
        rc = int(delta <= 0 or candidate['cli_archive_layers'] != 0)
    if active() != current:
        raise ValueError
    print(json.dumps(out, sort_keys=True))
    return rc


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (ValueError, TypeError, KeyError, OSError, subprocess.SubprocessError):
        sys.exit('selfhost image metadata unavailable or invalid; no action taken')
