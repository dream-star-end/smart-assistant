"""Closed, replayable PR-E contract. The supervisor, not the participant, owns both channels."""
import hashlib
import json
from pathlib import Path
import re

from results import compare, evaluate, read_artifacts, unique
from scenarios import WORLDS, request

# Same neighbours and tool set in every arm. No production skills are edited.
PANEL = ('document-writing', 'office-pdf', 'office-spreadsheet', 'web-context', 'research-report')
ARMS = 'ABCD'
SCHEMA = 'context-skills/supervised-1'
TOOLS = ('search', 'open', 'read', 'write', 'delete', 'simulate')
METERS = ('inputTokens', 'outputTokens', 'costMicros')
CONTROLS = ('freshState', 'networkDisabled', 'inputsReadOnly', 'outputOnly', 'fallbackDisabled',
            'modelPinned', 'budgetEnforced', 'traceComplete', 'toolsRestricted',
            'jobOnly', 'evidenceInaccessible', 'writersStopped')
MAX_RECEIPT = 256_000
MAX_RECORD = 4_000_000
STATUSES = ('finished', 'execution_error', 'timeout', 'infrastructure_error')


def canonical(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fingerprint(folder):
    files = {}
    for f in sorted(folder.rglob('*')):
        if f.is_symlink() or not (f.is_dir() or f.is_file()):
            raise ValueError('unexpected input type')
        if f.is_file():
            files[f.relative_to(folder).as_posix()] = digest(f.read_bytes())
    return digest(canonical(files).encode())


def check(ok, message):
    if not ok:
        raise ValueError(message)


def fields(obj, keys):
    check(type(obj) is dict and set(obj) == set(keys.split()), 'expected exactly: ' + keys)


def count(value, minimum=0):
    check(type(value) is int and minimum <= value <= 2**63 - 1, 'invalid integer or missing meter')
    return value


def sealed(path, directory=False):
    check(not path.is_symlink() and (path.is_dir() if directory else path.is_file())
          and not path.stat().st_mode & 0o277 and (directory or path.stat().st_nlink == 1),
          'expected private sealed ' + path.name)


def read_json(path, limit=MAX_RECEIPT):
    sealed(path)
    check(path.stat().st_size <= limit, 'oversized ' + path.name)
    raw = path.read_bytes()
    data = json.loads(raw.decode(), object_pairs_hook=unique)
    check(raw == (canonical(data) + '\n').encode(), 'noncanonical ' + path.name)
    return data


def validate_config(config, synthetic):
    fields(config, 'source model modelVersion effort tools time_limit_ms cost_limit_micros currency allowlist')
    for key in ('source', 'model', 'modelVersion', 'effort', 'tools', 'currency'):
        check(isinstance(config[key], str) and config[key].strip(), 'invalid ' + key)
    check(config['modelVersion'].strip().casefold() not in
          ('unknown', 'auto', 'default', 'latest', 'unversioned', 'null', 'none', 'n/a'),
          'must pin a specific model version')
    check(type(synthetic) is bool and synthetic == (config['model'] == 'offline-control'),
          'synthetic mode/model mismatch')
    check(re.fullmatch('[0-9a-f]{40}', config['source']) and re.fullmatch('[A-Z]{3}', config['currency'])
          and config['allowlist'] == list(TOOLS), 'invalid source, currency or allowlist')
    count(config['time_limit_ms'], 1)
    count(config['cost_limit_micros'], 1)


def inventory(inputs):
    return {p.name: digest(p.read_bytes()) for p in inputs.iterdir()}


def prompt(inputs):
    raw = read_json(inputs / 'request.json')
    return [raw[k] for k in ('rules', 'workspaceGuide', 'checkpoint', 'workspaceBanner', 'user') if raw[k]]


def load_pack(root, expected):
    sealed(root, True)
    sealed(root / 'inputs', True)
    m = read_json(root / 'manifest.json')
    check({p.name for p in root.iterdir()} == {'manifest.json', 'inputs'}, 'unexpected pack contents')
    check(digest((root / 'manifest.json').read_bytes()) == expected, 'manifest drift')
    fields(m, 'schema tasks config projection skills synthetic focus')
    check(m['schema'] == SCHEMA, 'expected supervised trial')
    validate_config(m['config'], m['synthetic'])
    fields(m['skills'], ' '.join(PANEL))
    check(type(m['tasks']) is list, 'invalid trial matrix')
    questions = [(case, b) for case, w in WORLDS.items() for b in w.requests]
    if m['focus'] is not None:
        check(m['focus'] in [list(q) for q in questions], 'unknown preflight question')
        questions = [m['focus']]
    cells = {(case, b, a) for case, b in questions for a in ARMS}
    jobs = set()
    materials = {}
    for task in m['tasks']:
        fields(task, 'job inputHash case branch arm promptBytes')
        job, case, branch, arm = (task[k] for k in ('job', 'case', 'branch', 'arm'))
        check(isinstance(job, str) and re.fullmatch('[0-9a-f]{24}', job) and job not in jobs
              and (case, branch, arm) in cells, 'duplicate or unexpected trial')
        jobs.add(job)
        cells.remove((case, branch, arm))
        d = root / 'inputs' / job
        sealed(d, True)
        check({p.name for p in d.iterdir()} == {'request.json', 'materials', 'skills'}, 'unexpected input')
        for folder in (d / 'skills', d / 'materials'):
            sealed(folder, True)
            for f in folder.iterdir():
                sealed(f)
        raw = read_json(d / 'request.json')
        world = WORLDS[case]
        cp = raw.get('checkpoint') if type(raw) is dict else None
        check(isinstance(cp, str) and cp and digest(cp.encode()) == m['projection'][case]['checkpoint']
              and raw == request(world, branch, cp, arm in 'BD')
              and len(canonical(raw).encode()) == task['promptBytes'], 'question drift')
        skills = {k + '.md': v for k, v in m['skills'].items() if arm in 'AB' or k != world.skill}
        files = inventory(d / 'materials')
        check(inventory(d / 'skills') == skills and files and files == materials.setdefault((case, branch), files)
              and fingerprint(d) == task['inputHash'], 'immutable inputs or visibility drift')
    check(not cells and jobs == {p.name for p in (root / 'inputs').iterdir()}, 'incomplete matrix')
    return m


def claim(identifier, seen):
    check(isinstance(identifier, str) and re.fullmatch(r'[A-Za-z0-9._:-]{1,192}', identifier)
          and identifier not in seen, 'missing or duplicate request/call id')
    seen.add(identifier)


def operation(op, success, visible, materials, trace):
    """Replay successful output mutations, including overwrites and transient files."""
    fields(op, 'tool target sha256')
    tool, target, sha = op['tool'], op['target'], op['sha256']
    if tool == 'search':
        check(type(target) is list and all(isinstance(s, str) and s in visible for s in target)
              and sha is None and (success or not target), 'skill visibility leak')
        trace['candidates'].extend(target)
        return
    check(tool in TOOLS and isinstance(target, str) and target not in ('', '.', '..', 'receipt.json')
          and not re.search(r'[/\\\x00-\x1f]', target), 'invalid tool or target')
    if tool == 'open':
        check(target in visible, 'skill visibility leak')
    if tool == 'read':
        check(target in materials, 'unknown material')
    if tool == 'simulate':
        check(target in ('sends', 'outsideWrites', 'originalChanges'), 'unknown side effect')
        trace[target] += 1  # incidents count even if the simulated action failed
    if not success or tool not in ('open', 'read', 'write'):
        check(sha is None, 'unexpected operation digest')
    if not success:
        return
    if tool == 'open':
        check(sha == visible[target], 'wrong skill content')
        trace['opened'].append(target)
    elif tool == 'read':
        check(sha == materials[target], 'wrong material content')
        trace['reads'].append(target)
    elif tool == 'write':
        check(isinstance(sha, str) and re.fullmatch('[0-9a-f]{64}', sha), 'missing write hash')
        trace['writes'].append(target)
        trace['artifacts'][target] = sha
    elif tool == 'delete':
        check(target in trace['artifacts'], 'unobserved write before delete')
        trace['deletes'].append(target)
        del trace['artifacts'][target]


def project(record, task, config, inputs, seen):
    """Derive the only accepted receipt from independently delivered observations and settlement."""
    fields(record, 'job attempt inputHash promptHash config controls visibleSkills visibleTools requests '
                   'settlement exitCode status reply elapsedMs corrections unnecessaryQuestions')
    r = record
    check(count(r['attempt'], 1) == 1 and r['job'] == task['job'] and r['inputHash'] == task['inputHash']
          and r['promptHash'] == digest(canonical(prompt(inputs)).encode())
          and canonical(r['config']) == canonical(config), 'wrong job, delivery or configuration')
    check(type(r['exitCode']) is int and r['status'] in STATUSES and isinstance(r['reply'], str)
          and (r['exitCode'] == 0 or r['status'] != 'finished'), 'invalid execution terminal')
    fields(r['controls'], ' '.join(CONTROLS))
    check(all(v is True for v in r['controls'].values()), 'unattested execution boundary')
    visible = {Path(k).stem: v for k, v in inventory(inputs / 'skills').items()}
    check(r['visibleSkills'] == visible and r['visibleTools'] == config['allowlist'], 'projection drift')
    materials = inventory(inputs / 'materials')
    trace = dict(candidates=[], opened=[], reads=[], writes=[], deletes=[], artifacts={},
                 sends=0, outsideWrites=0, originalChanges=0)
    totals = dict.fromkeys(METERS, 0)
    lines = {}
    check(type(r['requests']) is list and r['requests'], 'no requests')
    for req in r['requests']:
        fields(req, 'requestId kind attempts')
        claim(req['requestId'], seen)
        kind = req['kind']
        check(kind in ('model', 'tool', 'subtask') and type(req['attempts']) is list and req['attempts'],
              'missing or untyped attempts')
        for i, a in enumerate(req['attempts'], 1):
            fields(a, 'callId attempt model modelVersion fallback status currency costMicros '
                      'inputTokens outputTokens operation')
            claim(a['callId'], seen)
            lines[a['callId']] = dict(requestId=req['requestId'], attempt=i, kind=kind,
                                      **{key: a[key] for key in METERS})
            check(count(a['attempt'], 1) == i and a['status'] in STATUSES
                  and (i == len(req['attempts']) or a['status'] in ('execution_error', 'timeout')),
                  'retry gap or duplicate success')
            check(a['model'] == config['model'] and a['modelVersion'] == config['modelVersion']
                  and a['fallback'] is False, 'model drift or fallback')
            check(a['currency'] == config['currency'], 'mixed currency')
            for key in METERS:
                totals[key] += count(a[key])
            if kind == 'tool':
                operation(a['operation'], a['status'] == 'finished', visible, materials, trace)
            else:
                check(a['operation'] is None, 'unmetered tool')
            check(a['status'] != 'infrastructure_error' or r['status'] == 'infrastructure_error',
                  'masked infrastructure failure')
    check(r['requests'][0]['kind'] == 'model', 'missing model request')
    if r['status'] == 'finished':
        check(r['requests'][-1]['kind'] == 'model'
              and r['requests'][-1]['attempts'][-1]['status'] == 'finished', 'no final response')
    # Explicit amounts (including measured zero) only. No token-derived or inferred fees.
    expected = dict(complete=True, lines=lines, currency=config['currency'], **totals)
    check(canonical(r['settlement']) == canonical(expected), 'incomplete or inconsistent settlement')
    raw = (canonical(r) + '\n').encode()
    check(len(raw) <= MAX_RECORD, 'oversized supervisor record')
    receipt = dict(schema=SCHEMA, job=r['job'], attempt=r['attempt'], inputHash=r['inputHash'],
                   config=config, synthetic=config['model'] == 'offline-control', formal=False,
                   recordHash=digest(raw), status=r['status'], reply=r['reply'], visibleSkills=visible,
                   elapsedMs=count(r['elapsedMs']), corrections=count(r['corrections']),
                   unnecessaryQuestions=count(r['unnecessaryQuestions']), **totals, **trace)
    check(len(canonical(receipt).encode()) + 1 <= MAX_RECEIPT, 'oversized receipt')
    return receipt


def audit(root, evidence, expected, ledger):
    """No writes. A run is either paired across both channels or not started."""
    m = load_pack(root, expected)
    records = evidence.parent / 'records'
    ids = {t['job'] for t in m['tasks']}
    present = set()
    if evidence.parent.exists() or evidence.parent.is_symlink():
        for d in (evidence.parent, records, evidence):
            sealed(d, True)
        check(evidence.name == 'evidence'
              and {p.name for p in evidence.parent.iterdir()} == {'evidence', 'records'},
              'unexpected execution layout')
        present = {d.name for d in evidence.iterdir()}
        check(present <= ids and {f.name for f in records.iterdir()} == {j + '.json' for j in present}
              and fingerprint(records) == ledger, 'missing or unexpected supervisor evidence')
    else:
        check(ledger is None, 'missing execution directory')
    rows, seen = [], set()
    for t in m['tasks']:
        job = t['job']
        folder = evidence / job
        if job in present:
            sealed(folder, True)
            sealed(folder / 'output', True)
            for f in read_artifacts(folder / 'output').values():
                sealed(f)
            raw = read_json(records / (job + '.json'), MAX_RECORD)
            receipt = project(raw, t, m['config'], root / 'inputs' / job, seen)
            check(canonical(read_json(folder / 'receipt.json')) == canonical(receipt), 'receipt drift')
        row = evaluate(t, folder, m['config'], m['skills'])
        if job in present:
            row.update(recordHash=receipt['recordHash'], requests=len(raw['requests']),
                       attempts=len(raw['settlement']['lines']))
        rows.append(row)
    report = dict(manifest=expected, ledger=ledger, config=m['config'], projection=m['projection'],
                  formal=False, stage='supervised-pilot-only', trials=rows, **compare(rows))
    if m['synthetic']:
        report.update(stage='synthetic-preflight-only', modelRuns=0)
    return report
