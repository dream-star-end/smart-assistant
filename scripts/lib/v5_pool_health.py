#!/usr/bin/env python3
"""Personal broker decisions, not VM liveness or proof of local execution.

Read-only by default. The personal host timer opts into --notify, enqueueing
edge events via the existing private watch spool (never flushing it here).
"""
import argparse
from collections import Counter
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


STATE = Path('/var/lib/oc-v5-pool-health')
WATCH = '/opt/openclaude/v5-selfhost-watch/alert.sh'
THRESHOLD = 3
COOLDOWN = 6 * 3600
DECISION = re.compile(
    r'pool_dispatch_v1 profile=([a-z][a-z0-9-]{0,39}) route=(guest|unavailable) '
    r'stage=([a-z_]+) reason=([a-z_]+) elapsed_ms=[0-9]+ rc=(-|[0-9]{1,3})')
WAIT = re.compile(
    r'pool_wait_v1 profile=[a-z][a-z0-9-]{0,39} pressure=([01]) wait_ms=([0-9]{1,9}) acquired=([01])'
    r'(?: op_key=[a-f0-9]{32} attempt_key=[a-f0-9]{32})?')
OP = re.compile(
    r'pool_op_v1 op_key=([a-f0-9]{32}) attempt_key=([a-f0-9]{32}) profile=([a-z][a-z0-9-]{0,39}) '
    r'action=(submit|queued|start|exit) elapsed_ms=[0-9]+(?: start_ms=[0-9]{1,15})?'
    r'(?: outcome=(guest|not_started|cancelled|unknown) stage=[a-z_]+ reason=([a-z_]+) '
    r'rc=(?:-|[0-9]{1,3}) timed_out=([01]))?')
RUN_REASONS = frozenset({'ingress_unavailable', 'eof', 'disconnected', 'timeout',
                         'ssh_nonzero', 'ssh_signal', 'invalid_reply', 'transport'})


def journal():
    # No --lines: a busy day must not silently look like a 24-hour sample of 1000.
    result = subprocess.run(
        ['/usr/bin/journalctl', '-u', 'oc-v5-pool-broker.service', '--no-pager',
         '--since', '24 hours ago', '-o', 'json', '--output-fields=MESSAGE'],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=10)
    for line in result.stdout.splitlines():
        row = json.loads(line)
        message = row.get('MESSAGE')
        if isinstance(message, str) and message.startswith(('pool_dispatch_v1 ', 'pool_wait_v1 ', 'pool_op_v1 ')):
            yield int(row['__REALTIME_TIMESTAMP']), message


def summarize(rows):
    codes, stages = Counter(), Counter()
    compiles = {}
    streak = planned = cancelled = invalid = last_guest = last_failure = 0
    waited = acquired = pressure_waits = max_wait = timeouts = 0
    # Count only attempts submitted in-window; an exit from a previous
    # window cannot close an unrelated sibling or reset the failure streak.
    submitted, terminal = {}, {}
    duplicates = 0
    for timestamp, line in rows:
        if line.startswith('pool_op_v1 '):
            op = OP.fullmatch(line)
            if not op or (op[4] == 'exit') != bool(op[5]):
                invalid += 1
                continue
            key = op[1], op[2], op[3]
            if op[4] == 'submit':
                duplicates += int(key in submitted)
                submitted.setdefault(key, timestamp)
            elif op[4] == 'exit':
                duplicates += int(key in terminal)
                terminal.setdefault(key, (op[5], op[6], int(op[7])))
            continue
        w = WAIT.fullmatch(line)
        if w:
            waited += 1
            pressure_waits += int(w[1])
            max_wait = max(max_wait, int(w[2]))
            acquired += int(w[3])
            continue  # Acquiring a node is not a guest result or a recovery.
        m = DECISION.fullmatch(line)
        if not m or m[1] == 'unknown':
            invalid += 1
            continue
        profile, route, stage, reason, rc = m.groups()
        if route == 'guest':
            if (stage, reason) != ('run', 'completed') or rc == '-' or int(rc) > 255:
                invalid += 1
                continue
            # A compiler rejection is a real offload, not infrastructure failure.
            codes[str(int(rc))] += 1
            streak = 0
            last_guest = timestamp
        elif rc == '-' and stage in ('admission', 'snapshot', 'status', 'deps', 'run'):
            if stage == 'admission' and reason == 'queue_timeout':
                timeouts += 1
            stages[stage] += 1
            if stage == 'admission' and reason == 'cancelled':
                cancelled += 1
            elif stage == 'admission' and reason in ('disabled', 'release_queue'):
                planned += 1  # Included in actual share, not an incident or recovery.
            else:
                streak += 1
                last_failure = timestamp
        else:
            invalid += 1
            continue
        if profile in ('root-ts', 'web-ts', 'web-build'):
            item = compiles.setdefault(profile, dict(decisions=0, guest=0, passed=0,
                                                     admission_denied=0, run_unavailable=0))
            item['decisions'] += 1
            if route == 'guest':
                item['guest'] += 1
                item['passed'] += int(int(rc) == 0)
            elif stage == 'admission':
                item['admission_denied'] += 1
            elif stage == 'run':
                item['run_unavailable'] += 1
    for item in compiles.values():
        item['remote_pct'] = round(100 * item['guest'] / item['decisions'], 2)
    guest = sum(codes.values())
    total = guest + sum(stages.values())
    opened = submitted.keys() - terminal.keys()
    closed = [terminal[k] for k in submitted.keys() & terminal.keys()]
    unconfirmed = Counter()
    for outcome, reason, expired in closed:
        if outcome != 'unknown':
            continue
        # Old keyed exits: exact UNAVAILABLE line, or a timed-out transport.
        if reason == 'unavailable':
            reason = 'ingress_unavailable'
        elif reason == 'transport' and expired:
            reason = 'timeout'
        unconfirmed[reason if reason in RUN_REASONS else 'other'] += 1
    attempts = dict(submitted=len(submitted), terminal=len(closed), without_terminal=len(opened),
                    oldest_open_us=min((submitted[k] for k in opened), default=0),
                    timed_out=sum(t for _, _, t in closed), cancelled=sum(o == 'cancelled' for o, _, _ in closed),
                    unconfirmed_run=sum(unconfirmed.values()),
                    terminal_only=len(terminal) - len(closed), duplicates=duplicates)
    return dict(window_hours=24, decisions=total, guest=guest, guest_rc=dict(codes), attempts=attempts,
                unconfirmed_by_reason=dict(unconfirmed),
                large_compiles=compiles,
                queue=dict(waited=waited, acquired=acquired, under_pressure=pressure_waits,
                           max_wait_ms=max_wait, timeouts=timeouts),
                remote_pct=round(100 * guest / total, 2) if total else None,
                unavailable_by_stage=dict(stages), planned=planned, cancelled=cancelled, invalid=invalid,
                consecutive_unavailable=streak, last_guest_us=last_guest,
                last_failure_us=last_failure)


def enqueue(root, recovered, stats):
    event, severity = ('pool_offload_recovered', 'info') if recovered else ('pool_offload', 'warning')
    detail = ('已再次收到远端执行结果（不代表测试通过）。' if recovered else
              f'连续 {stats["consecutive_unavailable"]} 次未能分流。请查构建池节点准入及 I/O 压力。')
    msg = (f'隔离编译池：{detail} 近 24 小时远端执行 {stats["guest"]}/{stats["decisions"]}'
           f'（{stats["remote_pct"]}%），其中退出码 0 有 {stats["guest_rc"].get("0", 0)} 次。')
    # alert.sh is best-effort: even lock/spool failure exits zero. Only accept
    # the per-invocation QUEUED receipt. Never scrape other events or credentials.
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        receipt = Path(tmp) / 'receipt'
        subprocess.run([WATCH, '--event', event, '--severity', severity, '--message', msg],
                       env={**os.environ, 'WATCH_LOG': str(receipt)}, timeout=16, check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not re.search(r' watch-alert QUEUED id=[0-9-]+$', receipt.read_text(), re.M):
            raise RuntimeError('no watch queue receipt')


def notify(stats, now, root=STATE):
    # StateDirectory is private to this timer. A disappearing journal window,
    # planned pause or an idle broker can never produce a recovery notification.
    with (root / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = root / 'incident.json'
        active = json.loads(state.read_bytes()) if state.exists() else None
        if stats['consecutive_unavailable'] >= THRESHOLD:
            failure = stats['last_failure_us']
            if active and (failure <= active['failure_us'] or now - active['notified_at'] < COOLDOWN):
                return 'unchanged'
            enqueue(root, False, stats)
            pending = root / 'incident.new'
            pending.write_text(json.dumps(dict(failure_us=failure, notified_at=now)))
            pending.replace(state)
            return 'warning_queued'
        if active and stats['last_guest_us'] > active['failure_us']:
            enqueue(root, True, stats)
            state.unlink()
            return 'recovery_queued'
        return 'unchanged'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--notify', action='store_true')
    args = parser.parse_args()
    try:
        stats = summarize(journal())
        if args.notify:
            stats['notification'] = notify(stats, int(time.time()))
        print(json.dumps(stats, sort_keys=True))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError, subprocess.SubprocessError) as exc:
        # Raw output and command arguments must never be copied into the journal.
        print('pool health unavailable:', type(exc).__name__, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
