/**
 * Offline guard for one home's reviewed, version-pinned skill sections.
 * Usage: OPENCLAUDE_HOME=... OPENCLAUDE_BASELINE_SKILLS_DIR=... tsx scripts/check-skill-sections.ts <candidate.json>
 * Run against an isolated copy. No provider calls, content output, flag edits or SQLite usage writes.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { buildMcpSkillStore } from '../packages/mcp-memory/src/skillStoreContext.js'
import { projectSections, SECTION_PATH, type SectionPlan } from '../packages/mcp-memory/src/skillSections.js'

const file = process.argv[2]
if (!file) throw new Error('pass a candidate skill-sections.json')
const config = JSON.parse(readFileSync(file, 'utf8'))
assert.equal(config.version, 1)
assert.ok(config.skills && Object.keys(config.skills).length)
const store = buildMcpSkillStore({ ...process.env, OPENCLAUDE_AGENT_ID: 'main' })
const catalog = await store.list()
const summary = []
for (const [name, plan] of Object.entries(config.skills as Record<string, SectionPlan>)) {
  const value = await store.view(name)
  assert.ok(value && typeof value !== 'string', 'skill not visible: ' + name)
  assert.equal(value.layer, plan.layer, 'unexpected overlay: ' + name)
  assert.equal(createHash('sha256').update(value.rawContent).digest('hex'), plan.sha256, 'version drift: ' + name)
  const projection = projectSections(name, value.layer, value.rawContent, plan, value.files)
  assert.ok(projection, 'invalid intervals, collision, unbalanced fences, or no savings: ' + name)
  const { root, stamp, parts } = projection
  const links = root.match(/@section\/[a-f0-9]{16}\/[a-z][a-z0-9-]{0,31}/g) ?? []
  assert.deepEqual(links, [...parts.keys()], 'dangling or duplicate section: ' + name)
  const bytes = Buffer.byteLength
  for (const [path, body] of parts) {
    assert.ok(SECTION_PATH.test(path) && body.length && value.rawContent.includes(body))
    assert.equal(await store.view(name, path), null, 'real file shadows section')
    assert.ok(!body.includes('@section/'), 'nested virtual sections are not supported')
  }
  // Resolve real relative Markdown links against the same source layer, too.
  for (const [, target] of value.rawContent.matchAll(/\]\((references\/[^)\s#]+)(?:#[^)]*)?\)/g)) {
    assert.equal(typeof await store.view(name, target), 'string', 'missing attachment in ' + name)
  }
  const original = bytes(value.rawContent)
  const hot = bytes(root)
  summary.push({
    name, stamp, percent: plan.percent, original, hot, reductionPct: +((1 - hot / original) * 100).toFixed(1),
    branches: Object.fromEntries([...parts].map(([key, text]) => [key.split('/')[2], bytes(text)])),
  })
}
assert.deepEqual(await store.list(), catalog)
console.log(JSON.stringify({ visible: catalog.length, summary }, null, 2))
