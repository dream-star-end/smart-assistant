"""Write two diagnostic inventories. No scores here imply a user-facing quality gain."""
from pathlib import Path
import json


def inventories(folder: Path):
    def read(name):
        return json.loads((folder / (name + '.json')).read_text(encoding='utf-8'))

    slots, replay, catalog = (read(name) for name in ('slots', 'replay', 'catalog'))
    fixtures = slots['guards']['slotLedgerRatchet']['fixtures']
    rows = ['# 上下文 · 离线诊断', '', '仅合成场景，字节不等于实际计费；不同场景不是续轮开销对照。',
            '静态检查只跑提示与契约。下游诊断分开列示。', '',
            '|场景|总字节|估计 token|静态前缀字节|', '|---|---:|---:|---:|']
    for name, f in fixtures.items():
        rows.append(f"|{name}|{f['totalBytes']}|{f['tokensEstimate']}|{f['staticPrefixBytes'] or '—'}|")
    rows += ['', '## 逐段字节（— 表示本场景没有该段）', '',
             '|提示槽|'+'|'.join(fixtures)+'|','|---|'+'---:|'*len(fixtures)]
    for key in sorted({s for f in fixtures.values() for s in f['slots']}):
        rows.append('|'+key+'|'+'|'.join(str(f['slots'].get(key,'—')) for f in fixtures.values())+'|')
    rows += ['', '## 压缩与回放', '']
    b = replay['bucketB']
    rows.append(f"文本锚点 {b['anchorHits']}/{b['anchorTotal']}；否定约束 {b['polarityHits']}/{b['polarityTotal']}。")
    for bucket in 'ABCD':
        cases = replay['bucket'+bucket]['cases']
        rows.append(f"- {bucket}：{sum(c['passed'] for c in cases)}/{len(cases)}")
        for c in cases:
            if not c['passed']:
                rows.append('  - 未过：'+c['id'])
                rows.extend('    - '+q['id']+'：'+q['detail'] for q in c.get('queryResults',[]) if not q['passed'])
    (folder/'context.md').write_text('\n'.join(rows)+'\n', encoding='utf-8')

    names = list(catalog['routes'])
    lines = ['# 技能 · 逐项诊断', '', ' '.join(catalog['limitations']), '',
             '数字为目录标签进入前三的题数；空白覆盖不是零收益。分歧指各路是否命中的判断不同。',
             '', '|技能|题数|'+'|'.join(names)+'|分歧题数|','|---|'+'---:|'*(len(names)+2)]
    for sk in catalog['skills']:
        qs = [q for q in catalog['cases'] if q['skill']==sk['name']]
        counts = [sum(q['hits'][k] for q in qs) for k in names] + [sum(q['disagreement'] for q in qs)]
        lines.append(f"|{sk['name']}|{len(qs)}|" + '|'.join(str(n) if qs else '—' for n in counts)+'|')
    lines += ['', '## 值得查阅的分歧（详见 catalog.json）', '']
    for q in catalog['cases']:
        if q['disagreement']:
            lines.append('- '+q['id']+'：未命中 '+', '.join(k for k in names if not q['hits'][k]))
    (folder/'skills.md').write_text('\n'.join(lines)+'\n', encoding='utf-8')
