"""OCV5-1710: offline preparation and independent scoring. No automatic model calls."""
import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile

from inventory import inventories
from scenarios import WORLDS, REPEAT, history, materials, request
from results import compare, evaluate, unique
from receipts import ARMS, PANEL, SCHEMA, audit, canonical, digest, fingerprint


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
LIBRARY = ROOT / 'packages/commercial/agent-sandbox/ccb-baseline/skills'


def put(path, value):
    with path.open('x', encoding='utf-8') as f:
        f.write(canonical(value) + '\n')


def node(script, *args, data=None, allow_failure=False):
    with tempfile.TemporaryDirectory() as tmp:
        env = dict(PATH=os.environ['PATH'], HOME=tmp, OPENCLAUDE_HOME=tmp,
                   TMPDIR=tmp, TZ='UTC', OPENCLAUDE_LOG_LEVEL='warn')
        # Synchronous Node readers can hit EAGAIN on a pipe mid-checkpoint.
        # Provide the complete payload on a private, seekable descriptor.
        with tempfile.TemporaryFile(dir=tmp) as payload:
            payload.write(canonical(data).encode())
            payload.seek(0)
            proc = subprocess.run(['node', '--import', 'tsx', script, *args], cwd=ROOT,
                                  text=True, stdin=payload, env=env,
                                  stdout=subprocess.PIPE, timeout=240)
        if proc.returncode not in ((0, 1) if allow_failure else (0,)):
            proc.check_returncode()
        result = json.loads(proc.stdout)
        if allow_failure and result.get('overallPassed', result.get('pass')) is not (proc.returncode == 0):
            raise ValueError('inconsistent outcome for ' + str(script))
        return result


def baseline(folder, expected):
    folder.mkdir(mode=0o700, parents=True, exist_ok=False)
    args = ['--expect-sha256', expected] if expected else []
    catalog = node(HERE / 'catalog.mjs', *args)
    put(folder / 'catalog.json', catalog)
    slots = node('scripts/check-context-static.ts', '--json', '--skip-sub-evals', allow_failure=True)
    slots.pop('baselinePath', None)
    put(folder / 'slots.json', slots)
    replay = node('scripts/context-replay-eval.ts', '--json', '--compare-legacy', allow_failure=True)
    put(folder / 'replay.json', replay)
    inventories(folder)
    # Expose the original failures; never let a successful capture turn them green.
    return dict(catalog=catalog['dataset'], fingerprint=catalog['fingerprint'],
                routes=catalog['routes'], slotsOK=slots['pass'], subEvals='skipped',
                replayOK=replay['overallPassed'], cases=replay['totalCases'],
                failures=[c['id'] for b in 'ABCD' for c in replay['bucket'+b]['cases']
                          if not c['passed']])


def checkpoint_inputs():
    raw = node(HERE / 'checkpoint.mjs', data=[history(w) for w in WORLDS.values()])
    if len(raw) != len(WORLDS):
        raise ValueError('missing checkpoint')
    return dict(zip(WORLDS, raw))


def plan(inputs, checkpoints, config, focus=None):
    library = {name: (LIBRARY / name / 'SKILL.md').read_bytes() for name in PANEL}
    schedule = []
    projection = {}
    for case, world in WORLDS.items():
        cp = checkpoints[case]
        if not cp['summary'] or cp['beforeBytes'] <= cp['afterBytes']:
            raise ValueError('not a compressed checkpoint')
        projection[case] = dict(beforeBytes=cp['beforeBytes'], afterBytes=cp['afterBytes'],
            removedBytes=len(REPEAT.encode()), checkpoint=digest(cp['summary'].encode()),
            decisionPresent=all(v in cp['summary'] for v in world.decision.split('。') if v),
            legacyDecisionPresent=all(v in cp['legacy'] for v in world.decision.split('。') if v))
        for branch in world.requests:
            if focus is not None and (case, branch) != focus:
                continue
            for arm in ARMS:
                task = request(world, branch, cp['summary'], arm in 'BD')
                enabled = arm in 'AB'
                job = secrets.token_hex(12)
                folder = inputs / job
                (folder / 'materials').mkdir(parents=True)
                (folder / 'skills').mkdir()
                put(folder / 'request.json', task)
                materials(folder / 'materials', case, branch)
                for name, body in library.items():
                    if name != world.skill or enabled:
                        (folder / 'skills' / (name+'.md')).write_bytes(body)
                schedule.append(dict(job=job, case=case, branch=branch, arm=arm,
                                     inputHash=fingerprint(folder), promptBytes=len(canonical(task).encode())))
    secrets.SystemRandom().shuffle(schedule)
    return dict(schema=1, config=config, tasks=schedule, projection=projection,
                skills={name: digest(body) for name, body in library.items()})


def prepare(root, config, checkpoints):
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    manifest = plan(root / 'inputs', checkpoints, config)
    put(root / 'manifest.json', manifest)
    return dict(jobs=len(manifest['tasks']), manifest=digest((root/'manifest.json').read_bytes()),
                projection=manifest['projection'], stage='prepared-not-executed')


def score(root, evidence, expected, *, ledger=None):
    manifest = root / 'manifest.json'
    if root.is_symlink() or manifest.is_symlink() or not manifest.is_file():
        raise ValueError('missing or linked manifest')
    raw = manifest.read_bytes()
    if digest(raw) != expected:
        raise ValueError('manifest does not match pre-registered digest')
    m = json.loads(raw, object_pairs_hook=unique)
    if m['schema'] == SCHEMA:
        return audit(root, evidence, expected, ledger)
    if ledger is not None:
        raise ValueError('cannot use a supervisor ledger with a legacy manifest')
    tasks = m['tasks']
    ids = {r['job'] for r in tasks}
    cells = {(case, b, a) for case, w in WORLDS.items() for b in w.requests for a in ARMS}
    if (m['schema'] != 1 or len(ids) != len(tasks) or len(tasks) != len(cells)
            or {(r['case'], r['branch'], r['arm']) for r in tasks} != cells):
        raise ValueError('invalid trial matrix')
    if root.is_symlink() or (root/'inputs').is_symlink():
        raise ValueError('trial root must be an isolated directory')
    if evidence.is_symlink() or any(d.name not in ids or d.is_symlink() or not d.is_dir()
                                    for d in evidence.iterdir()):
        raise ValueError('unexpected evidence directory')
    rows = []
    for t in tasks:
        folder = root / 'inputs' / t['job']
        if folder.is_symlink() or fingerprint(folder) != t['inputHash']:
            raise ValueError('immutable job inputs changed')
        rows.append(evaluate(t, evidence / t['job'], m['config'], m['skills']))
    return dict(manifest=expected, config=m['config'], projection=m['projection'],
                **compare(rows), trials=rows)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    cmds = p.add_subparsers(dest='action', required=True)
    base = cmds.add_parser('baseline')
    base.add_argument('folder', type=Path)
    base.add_argument('--expect-catalog')
    prep = cmds.add_parser('prepare')
    prep.add_argument('folder', type=Path)
    for k in ['source', 'model', 'effort', 'tools']:
        prep.add_argument('--'+k, required=True)
    prep.add_argument('--cost-limit-micros', type=int, required=True)
    prep.add_argument('--time-limit-ms', type=int, required=True)
    judge = cmds.add_parser('score')
    judge.add_argument('folder', type=Path)
    judge.add_argument('evidence', type=Path)
    judge.add_argument('--manifest', required=True)
    judge.add_argument('--ledger', help='independently retained supervisor digest (PR-E only)')
    args = p.parse_args()
    if args.action == 'baseline':
        report = baseline(args.folder, args.expect_catalog)
        ok = report['slotsOK'] and report['replayOK']
    elif args.action == 'prepare':
        config = {k: v for k, v in vars(args).items() if k not in ('folder', 'action')}
        if not all(str(v).strip() for v in config.values()) or min(args.cost_limit_micros, args.time_limit_ms) <= 0:
            p.error('specify model, source, effort, tool version and positive per-trial budgets')
        report = prepare(args.folder, config, checkpoint_inputs())
        ok = True
    else:
        report = score(args.folder, args.evidence, args.manifest, ledger=args.ledger)
        ok = report['valid'] == report['planned'] and not report['riskJobs']
    print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    return 0 if ok else 1


if __name__ == '__main__':
    raise SystemExit(main())
