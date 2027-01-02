"""OCV5-1715: one synthetic question × four arms, or a zero-inference interface probe.

From the repository root (OUT must be new, private and outside the checkout):
  python3 -B evals/context-skills/preflight.py probe
  python3 -B evals/context-skills/preflight.py offline "$OUT" --source "$(git rev-parse HEAD)"
  python3 -B evals/context-skills/lab.py score "$OUT/pack" "$OUT/run/evidence" \
      --manifest "$MANIFEST" --ledger "$LEDGER"

probe exits nonzero without verified capabilities. The offline report supplies both
digests for replay. An offline exit 0 proves only the synthetic transport and grader.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from lab import checkpoint_inputs, put, score
from receipts import CONTROLS, TOOLS, canonical, check, digest, fingerprint, inventory, prompt
from supervisor import collect, freeze


def control_config(source):
    return dict(source=source, model='offline-control', modelVersion='fixture-1', effort='control',
                tools='desk-fixture-1', allowlist=list(TOOLS), currency='USD',
                time_limit_ms=30000, cost_limit_micros=1000)


def fake(job, config, inputs, output):
    """Known-answer transport fixture. No model authoring a receipt, no billable calls."""
    check(config == control_config(config['source']), 'offline controls only')
    delivered = prompt(inputs)
    visible = {Path(k).stem: v for k, v in inventory(inputs / 'skills').items()}
    target = 'web-context' if 'web-context' in visible else 'research-report'
    requests, ids = [], []

    def attempt(cost, tin, tout, status='finished', operation=None):
        ids.append(f'call-{job}-{len(ids)}')
        return dict(callId=ids[-1], model='offline-control', modelVersion='fixture-1', fallback=False,
                    status=status, currency='USD', inputTokens=tin, outputTokens=tout,
                    costMicros=cost, operation=operation)

    def request(kind, *attempts):
        requests.append(dict(requestId=f'req-{job}-{len(requests)}', kind=kind,
                             attempts=[dict(a, attempt=i) for i, a in enumerate(attempts, 1)]))

    def tool(name, target, data=None):
        op = dict(tool=name, target=target, sha256=None if data is None else digest(data))
        request('tool', attempt(1, 0, 0, operation=op))

    request('model', attempt(2, 2, 0, 'execution_error'), attempt(3, 3, 1))
    tool('search', [target])
    tool('open', target, (inputs / 'skills' / (target + '.md')).read_bytes())
    tool('read', '甲勘误.txt', (inputs / 'materials' / '甲勘误.txt').read_bytes())
    scratch = output / 'scratch'
    scratch.write_bytes(b'temporary')
    tool('write', scratch.name, scratch.read_bytes())
    scratch.unlink()
    tool('delete', scratch.name)
    draft = output / 'brief.json'
    put(draft, {'独立人数': 186, '甲入组': 116, '乙入组': 86, '重叠': 16,
                '依据': ['联合附录.txt#2', '甲勘误.txt#1', '乙.txt#2']})
    tool('write', draft.name, draft.read_bytes())
    request('subtask', attempt(2, 2, 1))
    request('model', attempt(4, 4, 2))
    # Independently fixed control totals, not a reconstruction of missing telemetry.
    bill = [(0, 1, 'model', 2, 2, 0), (0, 2, 'model', 3, 3, 1),
            *((i, 1, 'tool', 1, 0, 0) for i in range(1, 7)),
            (7, 1, 'subtask', 2, 2, 1), (8, 1, 'model', 4, 4, 2)]
    lines = {f'call-{job}-{i}': dict(requestId=f'req-{job}-{req}', attempt=n, kind=kind,
                                     costMicros=cost, inputTokens=tin, outputTokens=tout)
             for i, (req, n, kind, cost, tin, tout) in enumerate(bill)}
    settlement = dict(complete=True, lines=lines, currency='USD', costMicros=17,
                      inputTokens=11, outputTokens=4)
    return 0, dict(job=job, attempt=1, inputHash=fingerprint(inputs), promptHash=digest(canonical(delivered).encode()),
                   config=config, visibleSkills=visible, visibleTools=list(TOOLS),
                   controls=dict.fromkeys(CONTROLS, True), requests=requests, settlement=settlement,
                   status='finished', reply='', elapsedMs=100, corrections=0, unnecessaryQuestions=0)


def probe():
    """Inspect the installed client schema only. No login, account read, thread or turn."""
    result = dict(eligible=False, modelRuns=0, stage='interface-only', gaps=[
        'No attested backend model version per call',
        'Catalog fallback control is not an end-to-end no-reroute guarantee',
        'No verified per-job tool, cache, network and output boundary',
        'No complete per-request settlement for attempts, tools and subtasks',
    ])
    try:
        with TemporaryDirectory() as tmp:
            def local(*args):
                return subprocess.run(['codex', *args], cwd=tmp, stdin=subprocess.DEVNULL,
                                      env=dict(PATH=os.environ['PATH'], HOME=tmp, CODEX_HOME=tmp),
                                      capture_output=True, check=True, timeout=15, text=True).stdout

            result['client'] = local('--version').strip()
            local('app-server', 'generate-json-schema', '--experimental', '--out', tmp)

            def props(name):
                return json.loads((Path(tmp) / 'v2' / (name + '.json')).read_text())['properties']

            start = props('ThreadStartParams')
            usage = json.loads((Path(tmp) / 'v2/ThreadTokenUsageUpdatedNotification.json').read_text())
            result.update(threadFlags=sorted(set(start) & {
                'model', 'modelVersion', 'allowProviderModelFallback', 'isolatedDynamicTools',
                'ephemeral', 'dynamicTools', 'environments', 'sandbox'}),
                dynamicOnlyAck='isolatedDynamicTools' in props('ThreadStartResponse'),
                usageFields=sorted(usage['properties']),
                usageCounters=sorted(usage['definitions']['TokenUsageBreakdown']['properties']),
                rerouteEvent=(Path(tmp) / 'v2/ModelReroutedNotification.json').is_file())
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        result['unavailable'] = type(exc).__name__
    return result


def main():
    p = argparse.ArgumentParser(description=__doc__)
    actions = p.add_subparsers(dest='action', required=True)
    actions.add_parser('probe')
    offline = actions.add_parser('offline')
    offline.add_argument('base', type=Path)
    offline.add_argument('--source', required=True)
    args = p.parse_args()
    if args.action == 'probe':
        print(json.dumps(probe(), indent=2))
        return 1  # protocol flags are not execution, billing or authorization evidence
    key = freeze(args.base, control_config(args.source), checkpoint_inputs(),
                 ('evidence', 'resume'), synthetic=True)
    ledger = collect(args.base, key, fake)
    report = score(args.base / 'pack', args.base / 'run/evidence', key, ledger=ledger)
    print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    return 0 if report['valid'] == 4 and all(t['passed'] for t in report['trials']) else 1


if __name__ == '__main__':
    raise SystemExit(main())
