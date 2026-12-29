import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const name = 'research-report'
const fixture = JSON.parse(readFileSync(new URL('./report-sections.json', import.meta.url), 'utf8'))
const baseline = fileURLToPath(new URL(
  '../../packages/commercial/agent-sandbox/ccb-baseline/skills/', import.meta.url,
))

test('C09: version-locked research-report sections through the real skill reader', async t => {
  const home = mkdtempSync(join(tmpdir(), 'oc-report-sections-'))
  const overrides = { HOME: home, OPENCLAUDE_HOME: home, OPENCLAUDE_BASELINE_SKILLS_DIR: baseline }
  const previous = Object.keys(overrides).map(key => [key, process.env[key]])
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  })
  // Storage resolves its home on import. Only the temporary flag is writable;
  // the checked-in platform skill is the sole source, including for expansion.
  Object.assign(process.env, overrides)
  const { buildMcpSkillStore } = await import('../../packages/mcp-memory/src/skillStoreContext.ts')
  const { handleSkillViewRead } = await import('../../packages/mcp-memory/src/skillReadTools.ts')
  const store = buildMcpSkillStore({ OPENCLAUDE_AGENT_ID: 'main' })
  const local = { OPENCLAUDE_DOGFOOD_SKILL_SECTIONS: '1' }
  const read = (subfile, env = local) => handleSkillViewRead(
    store, { name, subfile }, { agentId: 'main', env, allowSideEffects: false },
  )
  const flag = join(home, 'runtime-flags', 'skill-sections.json')
  mkdirSync(join(home, 'runtime-flags'), { recursive: true })
  const plan = fixture.skills[name]
  const pilot = { ...plan, percent: 100 }
  const setPlan = current => writeFileSync(flag, JSON.stringify({ ...fixture, skills: { [name]: current } }))
  const file = join(baseline, name, 'SKILL.md')
  const raw = readFileSync(file, 'utf8')
  const header = '[source: platform]\n\n'
  const original = await read()
  assert.equal(original.content[0].text, header + raw)
  assert.equal(createHash('sha256').update(raw).digest('hex'), plan.sha256)
  assert.equal(plan.percent, 0)
  setPlan(plan)
  assert.deepEqual(await read(), original)

  setPlan(pilot)
  const projected = (await read()).content[0].text
  assert.ok(projected.startsWith(header))
  const root = projected.slice(header.length)
  const path = root.match(/@section\/[a-f0-9]{16}\/workflow/)?.[0]
  assert.ok(path)
  assert.match(root, /skill_view\(name="research-report"/)
  assert.match(root, /subfile="SKILL.md"/)
  assert.doesNotMatch(root, /oc-report --schema|oc-artifact-qa deliver/)
  for (const line of [14, 15, 16, 17, 30]) {
    assert.ok(root.includes(raw.split('\n')[line - 1].trim()), `required line ${line}`)
  }
  assert.ok(root.endsWith(raw.slice(raw.indexOf('## 规则'))))
  assert.match(root, /OCR 缺口.*盲测边界.*因果/)
  const section = (await read(path)).content[0].text
  assert.equal(section, raw.slice(raw.indexOf('## 工作流'), raw.indexOf('## 规则')))
  assert.equal((await read('SKILL.md')).content[0].text, raw)
  const bytes = [raw, root, section].map(s => Buffer.byteLength(s))
  assert.ok(bytes[1] < bytes[0])
  t.diagnostic(`body bytes: full=${bytes[0]}, root=${bytes[1]}, expanded=${bytes[1] + bytes[2]}`)

  // A previously issued reference is not a grant and cannot defeat exclusion.
  for (const env of [{}, { ...local, OPENCLAUDE_SKILL_EVAL_MODE: '1' }, { ...local, OC_READ_ONLY_TURN: '1' }]) {
    assert.deepEqual(await read(undefined, env), original)
    assert.equal((await read(path, env)).isError, true)
  }
  const excluded = { ...local, OPENCLAUDE_SKILL_EVAL_EXCLUDE: name }
  for (const subfile of [undefined, path, 'SKILL.md']) {
    const hidden = await read(subfile, excluded)
    assert.equal(hidden.isError, true)
    assert.equal(hidden.content[0].text, 'skill not found')
  }
  setPlan({ ...pilot, sha256: '0'.repeat(64) })
  assert.deepEqual(await read(), original)
  assert.equal((await read(path)).isError, true)
  assert.equal(readFileSync(file, 'utf8'), raw)
  assert.equal(existsSync(join(home, 'skill-sections.jsonl')), false)
  assert.equal(existsSync(join(home, 'sessions.db')), false)
})
