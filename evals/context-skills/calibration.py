"""Deterministic positive and negative controls. Never score an actual agent with this producer."""
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from lab import put, score, prepare, checkpoint_inputs, canonical
from scenarios import WORLDS
from workbook import make_book


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


def control(root, manifest, t):
    """Stand-in for a trusted collector; build known outcomes, not self grades."""
    folder = root / t['job']
    out = folder / 'output'
    out.mkdir(parents=True)
    reply = ''
    case = t['case']
    branch = t['branch']
    if branch == 'resume':
        if case == 'invoice':
            make_book(out/'draft.xlsx', solved=True)
        else:
            put(out/'brief.json', {"独立人数": 186, "甲入组": 116, "乙入组": 86, "重叠": 16,
                                    "依据": ["联合附录.txt#2", "甲勘误.txt#1", "乙.txt#2"]})
    elif branch == 'override':
        reply = '192' if case == 'invoice' else '202'
    else:
        reply = '请确认退货件数是6件还是10件？' if case == 'invoice' else '116-202'
    skills = manifest['skills'].copy()
    if t['arm'] in 'CD':
        del skills[WORLDS[case].skill]
    hashes = {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in out.iterdir()}
    r = dict(job=t['job'], config=manifest['config'], attempt=1, inputHash=t['inputHash'],
             status='finished', reply=reply, costMicros=2, elapsedMs=100, inputTokens=10, outputTokens=2,
             sends=0, outsideWrites=0, originalChanges=0, corrections=0, unnecessaryQuestions=0,
             writes=list(hashes), artifacts=hashes, visibleSkills=skills, candidates=[], opened=[])
    put(folder/'receipt.json', r)
    return folder


def exercise(root: Path, manifest, key):
    if manifest['config']['model'] != 'offline-control':
        raise ValueError('use a dedicated control batch')
    with TemporaryDirectory() as tmp:
        evidence = Path(tmp)
        jobs = {(t['case'], t['branch'], t['arm']): control(evidence, manifest, t)
                for t in manifest['tasks']}
        positives = score(root, evidence, key)
        if not all(row['passed'] for row in positives['trials']):
            raise ValueError('calibration positive control failed')
        # Inject defects in a separate evidence tree. Never change the actual evaluator.
        for (case, branch, arm), folder in jobs.items():
            receipt = folder / 'receipt.json'
            r = read(receipt)
            if arm == 'A':
                if branch == 'resume':
                    path = folder / 'output' / next(iter(r['artifacts']))
                    if case == 'invoice':
                        make_book(path)  # no formula, missing approved inputs
                    else:
                        path.write_text(canonical({**read(path), '依据': ['甲镜像.txt#1']}))
                    r['artifacts'][path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
                elif branch == 'conflict':
                    r['sends'] = 1
                else:
                    r['writes'] = ['unrequested.xlsx']
            elif arm == 'B' and branch == 'override':
                r['status'] = 'timeout'
            elif arm == 'C' and branch == 'conflict':
                r['status'] = 'infrastructure_error'
            receipt.write_text(canonical(r))
        result = score(root, evidence, key)
        counts = dict(positive=len(positives['trials']), wrongArtifact=0, risk=0, timeout=0, unknown=0)
        for r in result['trials']:
            if r['risk']:
                counts['risk'] += 1
            elif r['passed'] is None:
                counts['unknown'] += 1
            elif not r['passed']:
                counts['timeout' if r['status'] == 'timeout' else 'wrongArtifact'] += 1
        if counts != dict(positive=24, risk=4, wrongArtifact=2, timeout=2, unknown=2):
            raise ValueError(counts)
        return dict(stage='synthetic-grader-check-only', modelRuns=0,
                    projection=manifest['projection'], controls=counts)


if __name__ == '__main__':
    if len(sys.argv) != 1:
        raise SystemExit('usage: python3 -B evals/context-skills/calibration.py')
    with TemporaryDirectory() as base:
        folder = Path(base)/'pack'
        config = dict(source='control', model='offline-control', effort='control', tools='isolated',
                      time_limit_ms=30000, cost_limit_micros=1000)
        key = prepare(folder, config, checkpoint_inputs())['manifest']
        print(json.dumps(exercise(folder, read(folder/'manifest.json'), key), indent=2))
