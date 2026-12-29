import assert from 'node:assert/strict'
import { test } from 'node:test'
import { groupSkillDirectory, parseFrontmatter, searchSkillMetadata } from '../skillStore/frontmatterCodec.js'

test('skill discovery reads the complete wrapped description, not later fields or body', () => {
  const raw = [
    '---',
    'name: wrapped',
    'description: "定位 React\\',
    '  \\ hook-order 与 CLI\\',
    '  \\ 验证步骤。"',
    'version: 2.0.1',
    'tags:',
    '  - stability',
    'priority: 6',
    '---',
    'private-body-sentinel',
  ].join('\r\n')
  const { meta, body } = parseFrontmatter(raw)
  assert.deepEqual(meta, {
    name: 'wrapped',
    description: '定位 React hook-order 与 CLI 验证步骤。',
    version: '2.0.1',
    tags: ['stability'],
    priority: '6',
  })
  assert.equal(body, 'private-body-sentinel')
  const catalog = [{
    name: 'wrapped', description: meta.description!, path: 'wrapped', source: 'user' as const,
    layer: 'shared' as const, writable: true, agentIds: ['main'],
  }]
  assert.equal(searchSkillMetadata(catalog, 'hook-order').length, 1)
  assert.equal(searchSkillMetadata(catalog, 'private-body-sentinel').length, 0)
})

test('frontmatter folding stays scalar and does not consume adjacent metadata', () => {
  for (const desc of ['"first\\\n  \\ second"', "'first\n  second'", '>-\n  first\n  second', '|\n  first\n  second']) {
    const { meta } = parseFrontmatter('---\ndescription: ' + desc + '\ntags: [a, b]\n---\nbody')
    assert.equal(meta.description, 'first second')
    assert.deepEqual(meta.tags, ['a', 'b'])
  }
  const bad = parseFrontmatter('---\ndescription: "unfinished\\\n  broken\nversion: 1.0.0\n---\nbody')
  assert.equal(bad.meta.description, '"unfinished\\')
  assert.equal(bad.meta.version, '1.0.0')
  assert.equal(bad.body, 'body')
})


test('catalog groups only one-hop topics below unambiguous visible parents, not management data', () => {
  const guide = (name: string, ...links: string[]) => ({
    name, description: name, source: 'user' as const, layer: 'shared' as const,
    tags: links.map(n => 'reference-for:' + n), agentIds: ['main'], writable: true, path: name,
  })
  const visible = [guide('root'), guide('item', 'root'), guide('missing', 'gone'),
    guide('self', 'self'), guide('a', 'b'), guide('b', 'a'), guide('chain', 'item'),
    guide('ambiguous', 'root', 'missing'), guide('dub'), guide('dub'), guide('multi', 'dub'),
    { ...guide('project', 'root'), layer: 'project' as const },
    { ...guide('market', 'root'), layer: 'hub' as const },
  ]
  const snap = structuredClone(visible)
  const { roots, parentByName } = groupSkillDirectory(visible)
  assert.deepEqual([...parentByName], [['item', 'root']])
  assert.deepEqual(roots, snap.filter(x => x.name !== 'item'))
  assert.deepEqual(visible, snap)
  assert.deepEqual(groupSkillDirectory(visible, 'item').roots, snap)
  assert.deepEqual(groupSkillDirectory([guide('item', 'root')]).roots, [guide('item', 'root')])
})
