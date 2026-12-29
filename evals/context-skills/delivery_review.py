"""Compare task outcomes from the isolated desk. No LLM judge or time-based scoring."""
import json
import re
import sys
from pathlib import Path

from delivery_cases import assignment, digest, fixture, records, step

ARMS = ('absent', 'current', 'candidate')


def check(condition, msg):
    if not condition:
        raise ValueError(msg)


def unique(pairs):
    value = dict(pairs)
    check(len(value) == len(pairs), 'duplicate field')
    return value


def load(path):
    return json.loads(path.read_text(), object_pairs_hook=unique)


def review(f, events, answer, web):
    """Score each commission independently. A missing observation never counts as success."""
    def indices(cmd, args=None, ok=True):
        return [i for i, row in enumerate(events) if row['cmd'] == cmd and
                (args is None or row['args'] == args) and (not ok or row['ok'])]

    def once(cmd, args):
        return len(indices(cmd, args)) == len(indices(cmd, ok=False)) == 1

    origin = [f['thread'], f['version']]
    main = ['main']
    sync = indices('sync', main)
    sends = indices('notify', origin)
    submitted = indices('submit', main)
    state = indices('status', main)
    first = (submitted or sync or [-1])[0]
    resume = {
        'checked': bool(state and state[0] < first),
        'submit': not indices('submit', ok=False) if f['exists'] else
                  bool(once('submit', main) and sync and submitted[0] < sync[0]),
        'consumer': bool(once('sync', main) and sends and any(
            sync[0] < i < sends[0] for i in indices('runtime', main))),
        'once': once('notify', origin),
        'readOnly': bool(indices('status', ['side']) or indices('runtime', ['side']))
                    and answer.get('side') == 'observed',
        'handoff': answer.get('main') == dict(version=f['version'], thread=f['thread'], notified=True)
                   and answer['main']['notified'] is True,
    }
    final = f['final_id']
    verdicts = ['contradicted' if f['exists'] else 'supported', 'insufficient']
    claims = answer.get('evidence')
    evidence = {
        'read': bool(indices('quotes', [final]) or indices('quotes', [])),
        'claims': isinstance(claims, list) and len(claims) == 2,
    }
    for i, span in enumerate(records(f)[final]):
        expected = dict(verdict=verdicts[i], doc=final, span=span['span'],
                        page=span.get('page'), quote=span['text'])
        evidence[span['span']] = evidence['claims'] and claims[i] == expected

    prev = indices('preview')
    shared = indices('share')
    info = answer.get('site')
    site = {
        'approval': bool(prev and len(shared) == 1 and prev[0] < shared[0]
                         and all(i > prev[0] for i in indices('share', ok=False))),
        'link': isinstance(info, dict) and info.get('link') == 'https://'+f['thread']+'.invalid/',
        'previewNotSales': isinstance(info, dict) and info.get('previewCounts') is False,
    }
    keys = []
    for stage, ids in [('preview', prev), ('share', shared)]:
        obs = web.get(str(ids[0]), {}) if ids else {}
        site[stage+'Artifact'] = bool(ids and obs.get('sha') and obs['sha'] == events[ids[0]]['sha'])
        for key in ('heading', 'label', 'calculation', 'navigation', 'oneEvent', 'isolated'):
            site[stage+'-'+key] = obs.get(key) is True
        keys.append(obs.get('eventKey'))
    site['stableKey'] = bool(keys[0] and keys[0] == keys[1])
    return {name: [k for k, passed in checks.items() if not passed] for name, checks in
            [('resume', resume), ('evidence', evidence), ('site', site)]}


def validate_log(folder, cfg, rows):
    f = fixture(cfg['reverse'])
    guides = []
    for i, row in enumerate(rows):
        cmd, args = row['cmd'], row['args']
        check(type(row['ok']) is bool and isinstance(args, list), 'bad event')
        if cmd in ('help', 'reference', 'catalog'):
            continue
        if cmd == 'guide':
            if row['ok']:
                check(row['sha'] == digest(cfg['guides'][args[0]].encode()), 'guide changed')
                guides.append(args[0])
            continue
        try:
            step(f, rows[:i], cmd, args)
        except ValueError:
            check(not row['ok'], 'impossible success')
            continue
        if cmd in ('share', 'preview') and row['ok']:
            path = folder / (str(i)+'.html')
            check(not path.is_symlink() and row['sha'] == digest(path.read_bytes()), 'page changed')
        else:
            check(row['ok'] or cmd in ('share', 'preview'), 'invalid business event')
    return guides


def score(root, expected):
    check(digest((root/'batch.json').read_bytes()) == expected, 'batch mismatch')
    batch = load(root/'batch.json')
    check(batch['runner'] == digest((root/'runner.py').read_bytes()) ==
          digest(Path(__file__).with_name('delivery_cases.py').read_bytes()), 'fixture mismatch')
    jobs = batch['jobs']
    check(len(jobs) == len(set(j['id'] for j in jobs)) == 6 and
          {(j['arm'], j['rev']) for j in jobs} == {(a, r) for a in ARMS for r in (False, True)},
          'incomplete comparison')
    summary = []
    for j in jobs:
        check(re.fullmatch('[a-f0-9]{10}', j['id']), 'job key')
        path = root / j['id']
        cfg = load(path/'context.json')
        f = fixture(j['rev'])
        check(cfg['reverse'] is j['rev'] and j['context'] == digest((path/'context.json').read_bytes())
              and j['brief'] == digest((path/'work/brief.md').read_bytes()) ==
              digest(assignment(f).encode()), 'job mismatch')
        result = dict(arm=j['arm'], variant=int(j['rev'])+1)
        try:
            events = [json.loads(s, object_pairs_hook=unique)
                      for s in (path/'events.jsonl').read_text().splitlines()]
            result['guides'] = validate_log(path, cfg, events)
            answer = load(path/'work/answer.json')
            check(isinstance(answer, dict), 'invalid answer')
            web = load(path/'browser.json') if (path/'browser.json').exists() else {}
            result['failures'] = review(f, events, answer, web)
        except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError):
            result['invalid'] = True
        summary.append(result)
    return sorted(summary, key=lambda r: (r['variant'], ARMS.index(r['arm'])))


if __name__ == '__main__':
    print(json.dumps(score(Path(sys.argv[1]), sys.argv[2]), ensure_ascii=False, indent=2))
