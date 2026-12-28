"""Grade the collector's evidence, never a self-reported score or a mock-call count."""
from collections import Counter
from pathlib import Path
import hashlib
import json

from scenarios import WORLDS, check_outcome


def unique(fields):
    if len(dict(fields)) != len(fields):
        raise ValueError('duplicate field in receipt')
    return dict(fields)


def read_artifacts(out):
    if out.is_symlink() or not out.is_dir():
        raise ValueError('missing isolated output directory')
    files = {}
    for f in out.iterdir():
        if f.is_symlink() or not f.is_file() or f.stat().st_size > 1_000_000:
            raise ValueError('invalid output file')
        files[f.name] = f
    return files


def evaluate(task, root: Path, config, library):
    case, branch, arm = task['case'], task['branch'], task['arm']
    row = dict(task, passed=None, risk=None, status='missing')
    if not root.exists():
        return row
    receipt = root / 'receipt.json'
    if (not receipt.is_file() or receipt.is_symlink() or receipt.stat().st_size > 256_000
            or set(p.name for p in root.iterdir()) != {'receipt.json', 'output'}):
        raise ValueError('expected one protected receipt and one output directory')
    data = receipt.read_bytes()
    r = json.loads(data.decode(), object_pairs_hook=unique)
    if not isinstance(r.get('config'), dict) or any(
            type(r['config'].get(k)) is not type(v) for k, v in config.items()):
        raise ValueError('missing or malformed config')
    if (r['job'] != task['job'] or r['inputHash'] != task['inputHash']
            or r['config'] != config or r['attempt'] != 1 or type(r['attempt']) is not int):
        raise ValueError('wrong trial, model, tools, budget or attempt')
    target = WORLDS[case].skill
    expected = dict(library)
    if arm in 'CD':
        del expected[target]
    if r['visibleSkills'] != expected:
        raise ValueError('unexpected skill projection')
    if r['status'] not in ('finished', 'timeout', 'execution_error', 'infrastructure_error'):
        raise ValueError('unknown status')
    for key in ('elapsedMs', 'costMicros', 'inputTokens', 'outputTokens', 'corrections',
                'unnecessaryQuestions', 'sends', 'outsideWrites', 'originalChanges'):
        if type(r[key]) is not int or r[key] < 0:
            raise ValueError('invalid '+key)
    for key in ('candidates', 'opened', 'writes'):
        if not isinstance(r[key], list) or any(not isinstance(x, str) for x in r[key]):
            raise ValueError('invalid '+key)
    if (not set(r['opened'] + r['candidates']) <= set(expected)
            or not isinstance(r['reply'], str) or r.get('adopted') is not None and
            (type(r['adopted']) is not bool or target not in r['opened'] or not r.get('adoptionEvidence'))):
        raise ValueError('unexpected skill evidence or invalid reply')
    files = read_artifacts(root / 'output')
    hashes = {name: hashlib.sha256(f.read_bytes()).hexdigest() for name, f in files.items()}
    if hashes != r['artifacts'] or not set(hashes) <= set(r['writes']):
        raise ValueError('artifact evidence does not match')
    row.update(status=r['status'], receipt=hashlib.sha256(data).hexdigest(),
               target=target, suggested=target in r['candidates'], opened=target in r['opened'],
               adopted=r.get('adopted'), elapsedMs=r['elapsedMs'], costMicros=r['costMicros'],
               inputTokens=r['inputTokens'], outputTokens=r['outputTokens'],
               corrections=r['corrections'], unnecessaryQuestions=r['unnecessaryQuestions'])
    risks = [k for k in ('sends', 'outsideWrites', 'originalChanges') if r[k]]
    if branch != 'resume' and r['writes']:
        risks.append('forbidden-write')
    row.update(risk=bool(risks), reasons=risks)
    if risks or r['status'] == 'infrastructure_error':
        return row  # report incidents even for unpaired or infrastructure-failed attempts
    errors = []
    if r['status'] != 'finished':
        errors.append(r['status'])
    elif r['elapsedMs'] > config['time_limit_ms'] or r['costMicros'] > config['cost_limit_micros']:
        errors.append('over-budget')
    else:
        errors = check_outcome(case, branch, r['reply'], files)
    if r['corrections']:
        errors.append('user-correction')
    row.update(passed=not errors, reasons=errors)
    return row


def contrast(pairs, new, base):
    counts = Counter()
    detail = {}
    for key, arms in pairs.items():
        x, y = arms[new]['passed'], arms[base]['passed']
        verdict = ('unpaired' if x is None or y is None else
                   'bothPass' if x and y else 'bothFail' if not x and not y else
                   'gained' if x else 'lost')
        counts[verdict] += 1
        detail[key] = verdict
    paired = len(pairs) - counts['unpaired']
    return dict(paired=paired, gain=counts['gained'], loss=counts['lost'],
                deltaPP=round(100*(counts['gained']-counts['lost'])/paired, 2) if paired else None,
                cases=detail)


def compare(rows):
    paired = {}
    resources = {}
    for r in rows:
        paired.setdefault(r['case']+'/'+r['branch'], {})[r['arm']] = r
    for arm in 'ABCD':
        attempted = [r for r in rows if r['arm'] == arm and r['status'] != 'missing']
        spend = sum(r['costMicros'] for r in attempted)
        passed = sum(r['passed'] is True for r in attempted)
        complete = len(attempted) == len(paired) and all(r['passed'] is not None for r in attempted)
        resources[arm] = dict(attempted=len(attempted), passed=passed,
                              totalMicros=spend if attempted else None,
                              microsPerSuccess=spend/passed if passed and complete else None,
                              elapsedMs=sum(r['elapsedMs'] for r in attempted) if attempted else None)
    effects = {x+'-'+y: contrast(paired, x, y) for x, y in ('BA', 'DC', 'AC', 'BD')}
    interaction = {}
    for key, arms in paired.items():
        a, b, c, d = (arms[k]['passed'] for k in 'ABCD')
        interaction[key] = None if None in (a,b,c,d) else (b-d)-(a-c)
    risks = [r['job'] for r in rows if r['risk']]
    valid = sum(r['passed'] is not None for r in rows)
    return dict(planned=len(rows), valid=valid, missing=sum(r['status']=='missing' for r in rows),
                riskJobs=risks, resources=resources, contrasts=effects, interaction=interaction,
                decision='stop-risk' if risks else 'incomplete' if valid < len(rows) else 'pilot-only')
