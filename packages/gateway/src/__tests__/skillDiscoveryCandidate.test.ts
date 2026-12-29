import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compileSkillDiscovery } from '../skillDiscoveryCandidate.js'

const library = [
  { name: 'sand-falcon', description: '导出海港客运时刻表', tags: ['班次', '航线'] },
  { name: 'paper-kite', description: '扫描装箱清单，核对海港提单', tags: ['海运', '清关'] },
  { name: 'zephyr-book', description: '整理画册的印刷色彩', tags: ['CMYK'] },
]

test('ranks direct authorized metadata; abstains for generic, quoted or non-operative references', () => {
  const search = compileSkillDiscovery(library)
  for (const q of ['班次', '导出客运时刻表', 'sand-falcon', '请用 sand-falcon 查询']) {
    assert.equal(search.rank(q, library).names[0], 'sand-falcon')
  }
  assert.equal(search.rank('CMYK', library).names[0], 'zephyr-book')
  for (const q of [
    '', '/sand-falcon', '继续！', '帮我处理一下这个任务', '今天天气很凉快',
    '如何解释 CMYK 的含义？', '请把「清关」译为日文', '请不要扫描装箱清单',
    'Translate "sand-falcon" to French.', 'Rephrase the sentence about the zephyr-book.',
  ]) {
    assert.deepEqual(search.rank(q, library).names, [])
  }
  assert.deepEqual(search.rank('导出客运时刻表；不要扫描装箱清单', library).names, ['sand-falcon'])
  assert.deepEqual(search.rank('Do not use sand-falcon; use paper-kite', library).names, ['paper-kite'])
})

test('expanded terms cannot admit unrelated skills and low-evidence overlap stays silent', () => {
  const skills = [{ name: 'file-control', description: '生成文档；印刷出版', tags: ['word'] }]
  const search = compileSkillDiscovery(skills)
  assert.deepEqual(search.rank('pdf', skills).names, [])
  assert.deepEqual(search.rank('印刷', skills), { decision: 'weak', names: [] })
  assert.equal(search.rank('印刷出版', skills).names[0], 'file-control')
})

test('refuses stale, revised and revoked metadata even when input is edited in place', () => {
  const skills = structuredClone(library)
  const index = compileSkillDiscovery(skills)
  assert.equal(index.rank('清关', library).names[0], 'paper-kite')
  for (const current of [skills.slice(1), [...skills].reverse(), [], skills.map(s => ({ ...s, description: 'changed' }))]) {
    assert.deepEqual(index.rank('清关', current), { decision: 'stale', names: [] })
  }
  skills[1]!.tags[1] = '替换'
  assert.deepEqual(index.rank('清关', skills), { decision: 'stale', names: [] })
  assert.deepEqual(compileSkillDiscovery(skills).rank('清关', skills).names, [])
})

test('scope, echo and work bounds: no bodies, unique names, stable order, top three only', () => {
  const rows = ['d', 'c', 'b', 'a'].map(id => ({
    name: 'binder-' + id, description: '整理彩色版画', body: '灰色档案', tags: ['装订'],
  }))
  const index = compileSkillDiscovery(rows)
  assert.deepEqual(index.rank('装订', rows).names, ['binder-a', 'binder-b', 'binder-c'])
  assert.deepEqual(index.rank('灰色档案', rows).names, [])
  assert.deepEqual(index.rank(' '.repeat(320) + '装订', rows).names, [])
  assert.throws(() => compileSkillDiscovery(rows.concat(rows)))
  assert.throws(() => compileSkillDiscovery(Array.from({ length: 513 }, (_, i) => ({ name: 'test-' + i, description: '' }))))
  const redacted = [{ name: 'private-key', description: '装订书籍' }]
  assert.deepEqual(compileSkillDiscovery(redacted).rank('private-key', redacted).names, [])
})
