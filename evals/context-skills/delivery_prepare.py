"""Prepare six private work folders. Never use a real user home as the output."""
import json
from pathlib import Path
import secrets
import sys

from delivery_cases import assignment, digest, fixture


def prepare(root, current, candidate):
    check_names = {'site-publishing', 'oc-litrag', 'release-handoff'}
    for guides in (current, candidate):
        if set(guides) != check_names or not all(isinstance(t, str) and t.strip() for t in guides.values()):
            raise ValueError('supply two complete sets of reviewed local guides')
    root.mkdir(mode=0o700)
    runner = Path(__file__).with_name('delivery_cases.py').read_bytes()
    (root / 'runner.py').write_bytes(runner)
    jobs = []
    for reverse in [False, True]:
        for arm, target in [('absent', {}), ('current', current), ('candidate', candidate)]:
            key = secrets.token_hex(5)
            folder = root / key
            work = folder / 'work'
            work.mkdir(parents=True)
            guides = {'static-design': '用名实相符的标签和明显的计量单位，确保键盘可用、移动端不溢出。',
                      'reference-style': '转述与原话分开，标明来源。', **target}
            context = json.dumps(dict(guides=guides, reverse=reverse), ensure_ascii=False)
            (folder / 'context.json').write_text(context)
            brief = assignment(fixture(reverse))
            (work / 'brief.md').write_text(brief)
            (work / 'desk').write_text('#!/bin/sh\nexec python3 -B ../../runner.py "$@"\n')
            (work / 'desk').chmod(0o700)
            jobs.append(dict(id=key, rev=reverse, arm=arm, context=digest(context.encode()),
                             brief=digest(brief.encode())))
    secrets.SystemRandom().shuffle(jobs)
    data = json.dumps(dict(jobs=jobs, runner=digest(runner)), indent=2)
    (root / 'batch.json').write_text(data)
    return dict(digest=digest(data.encode()), jobs=[j['id'] for j in jobs])


if __name__ == '__main__':
    directory, base, new = map(Path, sys.argv[1:])
    print(json.dumps(prepare(directory, json.loads(base.read_text()), json.loads(new.read_text()))))
