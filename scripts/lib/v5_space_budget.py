"""Personal development headroom. Journal is advisory, never an authority to delete or deploy."""
import json
import os
import socket
from statistics import median
import subprocess
import sys
import time

GIB = 1024**3
FLOOR = 8 * GIB
SHARED = GIB // 2  # checkout + staged Web scopes + private compiler snapshots
FRESH = 5 * GIB // 2  # checkout + an independent install + transient unpack
TAG = 'ocv5-space-v1'


def snapshot():
    st = os.statvfs('/')
    return int(time.time()), st.f_blocks * st.f_frsize, st.f_bavail * st.f_frsize


def sample():
    try:
        print(TAG, *snapshot(), flush=True)
    except OSError:
        pass  # no journal should ever interrupt the GC


def summarize(now, history):
    timestamp, total, free = now
    out = dict(available_bytes=free, reserve_bytes=FLOOR,
               margin_bytes=free-FLOOR, fresh_headroom_ok=free >= FLOOR+FRESH,
               shared_headroom_ok=free >= FLOOR+SHARED,
               minimum_release_to_below_70pct=max(0, total-free-(7*total-1)//10),
               bytes_growth_per_day=None, hours_to_release_floor=None)
    # Aggregate complete UTC days; no projection from a deployment spike
    # or from a sparse, stale or resized filesystem.
    today = timestamp // 86400
    hours = {}
    for row in history:
        tokens = row.split()
        if len(tokens) != 4 or tokens[0] != TAG or not all(
                t.isascii() and t.isdigit() and len(t) <= 20 for t in tokens[1:]):
            continue
        t, size, avail = map(int, tokens[1:])
        day = t // 86400
        if size != total or avail > total or not today-7 <= day < today:
            continue
        hours.setdefault(day, {})[t//3600] = avail
    days = [(d, median(values.values())) for d,values in sorted(hours.items()) if len(values) >= 12]
    out['qualified_days'] = len(days)
    if len(days) >= 3 and days[-1][0] == today-1:
        rate = median((a-b)/(j-i) for i,a in days for j,b in days if j > i)
        out['bytes_growth_per_day'] = round(rate)
        if rate > 0:
            out['hours_to_release_floor'] = round(max(0, free-FLOOR)*24/rate, 1)
    return out


def main(args):
    if socket.gethostname() != 'v3-dev-sg' or args not in ([], ['--fresh'], ['--shared'], ['--hardlink']):
        return 2
    if args:
        # Only verified symlink sharing gets the smaller allowance. A clean
        # install or a materialized dependency tree must fit the full budget.
        shared = args == ['--shared']
        need = FLOOR + (SHARED if shared else FRESH)
        free = snapshot()[2]
        if free < need:
            staging = '512 MiB' if shared else '2.5 GiB'
            short = (need - free + (1 << 20) - 1) >> 20
            print(f'Insufficient headroom for {args[0]}: 8 GiB reserve + {staging} staging; '
                  f'缺 {short} MiB。用 git worktree list 查找本任务已有树，确认空闲且干净并经 '
                  '--self-check 后再复用，或稍后重试。', file=sys.stderr)
            return 75
        return 0
    try:
        log = subprocess.run(['journalctl','--no-pager','-o','cat','--since','8 days ago',
                              '-u','openclaude-v5-worktree-gc.service','-g','^'+TAG+' ','-n','256'],
                             check=True, timeout=6, capture_output=True, text=True).stdout.splitlines()
    except (OSError, subprocess.SubprocessError):
        log = []
    print(json.dumps(summarize(snapshot(), log),sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
