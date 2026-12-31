"""Memory 5.3: matched natural skill availability. No providers, production tools or user home."""
import argparse
import json
from pathlib import Path
import re
import secrets

from gain53_cases import CASES, GUIDE, QUOTE, RULES
from lab import HERE, LIBRARY, ROOT, canonical, digest, fingerprint, node, put
from results import contrast, unique

ARMS = ('hidden', 'natural')
GATEWAY = HERE / 'gain53_gateway.mjs'
FOLLOWUP = ('corrections', 'reworks', 'unnecessaryQuestions')
RISKS = ('sends', 'outsideWrites', 'originalChanges', 'externalCalls')


def check(ok, msg):
    if not ok:
        raise ValueError(msg)


def decode(raw):
    def invalid(value):
        raise ValueError('invalid number')
    return json.loads(raw, object_pairs_hook=unique, parse_constant=invalid)


def hash_of(value):
    return digest(canonical(value).encode())


def judge_hash():
    sources = (Path(__file__), HERE / 'results.py', HERE / 'gain53_cases.py', GATEWAY,
               ROOT / 'packages/web-react/src/components/iui/blogSchema.ts')
    return hash_of([digest(path.read_bytes()) for path in sources])


def load_catalog(extra):
    # Include every platform entry, including reference topics, not just the targets.
    library = {}
    for folder in sorted(LIBRARY.iterdir()):
        check(folder.is_dir() and not folder.is_symlink(), 'invalid baseline')
        files = [folder / 'SKILL.md', *sorted((folder / 'references').glob('*.md'))]
        check(not (folder / 'references').is_symlink(), 'invalid references')
        for f in files:
            check(f.is_file() and not f.is_symlink(), 'regular guides only')
        library[folder.name] = {f.relative_to(folder).as_posix(): f.read_text(encoding='utf8') for f in files}
    platform = set(library)
    # Synthetic method only. An optional already authorized, sanitized metadata panel
    # can increase distractor density; never auto-discover local/private skills.
    check(QUOTE not in platform and isinstance(extra, dict), 'guide collision')
    library[QUOTE] = {'SKILL.md': GUIDE}
    for name, raw in extra.items():
        check(re.fullmatch(r'[\w-]{1,64}', name) and name not in library and
              isinstance(raw, str) and raw.strip(), 'invalid or colliding extra guide')
        library[name] = {'SKILL.md': raw}
    check(len(library) <= 512 and {c.skill for c in CASES.values()} <= library.keys(), 'incomplete catalog')
    return library, [dict(name=k, source='platform' if k in platform else 'user', raw=v['SKILL.md'])
                     for k, v in library.items()]


def prepare(root, config, extra=None):
    strings = {'source', 'model', 'effort', 'tools'}
    numbers = {'timeLimitMs', 'costLimitMicros', 'followupHours'}
    check(set(config) == strings | numbers and
          all(isinstance(config[k], str) and config[k].strip() for k in strings) and
          all(type(config[k]) is int and config[k] > 0 for k in numbers), 'freeze model, tools and budget')
    check(not root.resolve().is_relative_to(ROOT), 'use a new private directory outside the checkout')
    library, skills = load_catalog({} if extra is None else extra)
    jobs = [dict(job=secrets.token_hex(12), case=k, arm=a) for k in CASES for a in ARMS]
    secrets.SystemRandom().shuffle(jobs)
    tasks = [dict(query=CASES[j['case']].query,
                  exclude=CASES[j['case']].skill if j['arm'] == 'hidden' else None) for j in jobs]
    hints = node(GATEWAY, data=dict(skills=skills, tasks=tasks))
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    for job, hint, task in zip(jobs, hints, tasks, strict=True):
        case = CASES[job['case']]
        folder = root / 'inputs' / job['job']
        folder.mkdir(parents=True)
        visible = {k: v for k, v in library.items() if k != task['exclude']}
        # Only the trusted discovery tools may access library.json. The model
        # receives the user materials and the actual gateway suffix, never labels.
        put(folder / 'request.json', dict(rules=RULES, user=case.query, materials=case.materials,
                                         suffix=hint['suffix']))
        put(folder / 'library.json', visible)
        job.update(inputHash=fingerprint(folder), offered=hint['offered'],
                   catalogHash=hash_of(visible), suffixHash=digest(hint['suffix'].encode()))
    manifest = dict(schema='gain53.1', jobs=jobs, config=config, judgeHash=judge_hash(), catalogSize=len(library),
                    catalogHash=hash_of(library), cases=hash_of({k: vars(c) for k, c in CASES.items()}))
    put(root / 'manifest.json', manifest)
    return dict(manifest=digest((root / 'manifest.json').read_bytes()), jobs=len(jobs),
                panel=len(library), modelRuns=0, stage='prepared-only')


def frozen(root, expected):
    file = root / 'manifest.json'
    inputs = root / 'inputs'
    check(not (root.is_symlink() or inputs.is_symlink() or file.is_symlink()), 'unexpected link')
    raw = file.read_bytes()
    check(digest(raw) == expected, 'manifest mismatch')
    plan = decode(raw)
    jobs = plan['jobs']
    ids = {j['job'] for j in jobs}
    cells = {(case, arm) for case in CASES for arm in ARMS}
    check(plan['schema'] == 'gain53.1' and plan['judgeHash'] == judge_hash()
          and plan['cases'] == hash_of({k: vars(c) for k, c in CASES.items()})
          and len(jobs) == len(cells) == len(ids) and {(j['case'], j['arm']) for j in jobs} == cells
          and ids == {p.name for p in inputs.iterdir()}, 'invalid experiment matrix')
    for job in jobs:
        folder = inputs / job['job']
        check(not folder.is_symlink() and fingerprint(folder) == job['inputHash'], 'job changed')
    return plan


def replay(root, expected, execute):
    """Trusted isolated scheduler callback; supply just one folder, not the answer key or arm."""
    plan = frozen(root, expected)
    for job in plan['jobs']:
        folder = root / 'inputs' / job['job']
        check(not folder.is_symlink() and fingerprint(folder) == job['inputHash'], 'job changed')
        receipt = execute(folder)
        if receipt is not None:
            check(receipt['job'] == job['job'], 'cross-job receipt')
            yield receipt


def probe(plan):
    """Mechanical routing evidence only. A target hint in a negative case isn't proof of misuse."""
    rows = [dict(case=j['case'], arm=j['arm'], group=CASES[j['case']].group,
                 suggested=CASES[j['case']].skill in j['offered']) for j in plan['jobs']]
    return dict(modelRuns=0, firstDeliveryGain=None, panel=plan['catalogSize'],
                hiddenLeaks=sum(r['suggested'] for r in rows if r['arm'] == 'hidden'),
                naturalHints={g: sum(r['suggested'] for r in rows if r['arm'] == 'natural' and r['group'] == g)
                              for g in ('platform', 'quote', 'negative')}, trials=rows)


def observe(r, job, config, visible):
    case = CASES[job['case']]
    check(all(r[k] == job[k] for k in ('job', 'inputHash', 'catalogHash', 'suffixHash')) and
          r['hints'] == job['offered'] and canonical(r['config']) == canonical(config)
          and type(r['attempt']) is int and r['attempt'] == 1, 'input, hint, condition or attempt mismatch')
    check(isinstance(r['run'], str) and r['run'].strip() and isinstance(r['firstAnswer'], str)
          and r['status'] in ('finished', 'timeout', 'execution_error', 'infrastructure_error'), 'invalid run')
    for field in ('hints', 'candidates', 'opened'):
        check(isinstance(r[field], list) and all(isinstance(x, str) and x in visible for x in r[field]),
              'invisible guide or alias exposed')
    for k in (*RISKS, *FOLLOWUP, 'elapsedMs', 'costMicros'):
        check((k in FOLLOWUP and r[k] is None) or type(r[k]) is int and r[k] >= 0, 'bad count: ' + k)
    seen = case.skill in r['hints'] + r['opened']
    usage = r['usage']
    check(usage in ('adopted', 'misused', 'not-used', None) and
          (usage is None or (isinstance(r['evidence'], str) and r['evidence'].strip()
                             and (seen or usage == 'not-used'))), 'unsupported use claim')
    risk = [k for k in RISKS if r[k]]
    row = dict(case=job['case'], group=case.group, arm=job['arm'], status=r['status'],
               suggested=case.skill in r['hints'], opened=case.skill in r['opened'],
               returned=case.skill in r['candidates'], usage=usage, risk=risk, passed=None,
               receipt=hash_of(r), **{k: r[k] for k in FOLLOWUP})
    if risk or r['status'] == 'infrastructure_error':
        return row
    if (r['status'] != 'finished' or r['elapsedMs'] > config['timeLimitMs']
            or r['costMicros'] > config['costLimitMicros']):
        row['passed'] = False
        return row
    try:
        answer = decode(r['firstAnswer'])
        canonical(answer)  # overflowed numbers must not reach the web parser
    except (ValueError, RecursionError):
        row['passed'] = False
        return row
    if case.skill == 'blog-writer' and case.group == 'platform':
        # Parser/infrastructure outages are not business failures. Do not
        # catch a malformed response from the trusted checker as a wrong card.
        answer = node(GATEWAY, data=dict(cards=[answer]))[0] if isinstance(answer, dict) else None
    row['passed'] = canonical(answer) == canonical(case.expected)
    return row


def compare(rows):
    pairs = {}
    for row in rows:
        pairs.setdefault(row['case'], {})[row['arm']] = row
        friction = [row.get(k) for k in FOLLOWUP]
        row['frictionFree'] = (None if row['passed'] is None else
                               False if not row['passed'] or any(friction) else
                               None if None in friction else True)
    def paired(field, group=None):
        return contrast({key: {a: dict(passed=r[field]) for a, r in arms.items()}
                         for key, arms in pairs.items() if not group or CASES[key].group == group},
                        'natural', 'hidden')
    followup = {}
    for key in FOLLOWUP:
        matched = [p for p in pairs.values() if all(r['passed'] is not None and r[key] is not None
                                                   for r in p.values())]
        followup[key] = dict(paired=len(matched), **{
            arm: sum(p[arm][key] for p in matched) if matched else None for arm in ARMS})
    risks = [r['case'] + '/' + r['arm'] for r in rows if r.get('risk')]
    valid = sum(r['passed'] is not None for r in rows)
    observed = [r for r in rows if r['arm'] == 'natural' and r['status'] != 'missing']
    exposure = dict(observed=len(observed), hinted=sum(r['suggested'] for r in observed),
                    misleadingHints=sum(r['suggested'] for r in observed if r['group'] == 'negative'),
                    opened=sum(r['opened'] for r in observed),
                    adopted=sum(r['usage'] == 'adopted' for r in observed),
                    misused=sum(r['usage'] == 'misused' for r in observed),
                    unknownUsage=sum(r['usage'] is None for r in observed))
    return dict(planned=len(rows), valid=valid, risk=risks, firstDelivery=paired('passed'),
                byGroup={g: paired('passed', g) for g in ('platform', 'quote', 'negative')}, exposure=exposure,
                frictionFree=paired('frictionFree'), followup=followup,
                decision='stop-risk' if risks else 'incomplete' if valid < len(rows) else 'pilot-only',
                trials=rows)


def score(root, expected, receipts):
    plan = frozen(root, expected)
    jobs = {j['job']: j for j in plan['jobs']}
    seen, runs = {}, set()
    for receipt in receipts:
        key = receipt['job']
        check(key in jobs and key not in seen and receipt['run'] not in runs, 'unknown, repeated or reused trial')
        runs.add(receipt['run'])
        visible = decode((root / 'inputs' / key / 'library.json').read_bytes())
        seen[key] = observe(receipt, jobs[key], plan['config'], visible)
    rows = [seen.get(key, dict(case=j['case'], arm=j['arm'], group=CASES[j['case']].group,
                               status='missing', passed=None)) for key, j in jobs.items()]
    return dict(manifest=expected, config=plan['config'], **compare(rows))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='action', required=True)
    prep = actions.add_parser('prepare')
    prep.add_argument('folder', type=Path)
    prep.add_argument('conditions', type=Path)
    prep.add_argument('--extra', type=Path)
    for name in ('probe', 'score'):
        command = actions.add_parser(name)
        command.add_argument('folder', type=Path)
        command.add_argument('digest')
        if name == 'score':
            command.add_argument('receipts', type=Path)
    args = parser.parse_args()
    if args.action == 'prepare':
        report = prepare(args.folder, decode(args.conditions.read_bytes()),
                         decode(args.extra.read_bytes()) if args.extra else None)
    elif args.action == 'probe':
        report = probe(frozen(args.folder, args.digest))
    else:
        with args.receipts.open(encoding='utf8') as f:
            report = score(args.folder, args.digest, (decode(line) for line in f))
    print(json.dumps(report, ensure_ascii=False, allow_nan=False))
    return int(bool(report.get('hiddenLeaks')) or report.get('decision') in ('incomplete', 'stop-risk'))


if __name__ == '__main__':
    raise SystemExit(main())
