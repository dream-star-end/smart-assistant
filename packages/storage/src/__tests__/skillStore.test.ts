/**
 * Tests for SkillStore PR4: platform-baseline overlay with baseline-wins read
 * semantics, shadow-rejection on save, and tiered delete behavior.
 *
 * Run:
 *   npx tsx --test packages/storage/src/__tests__/skillStore.test.ts
 */
import * as assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'

// Point OPENCLAUDE_HOME at a throwaway dir BEFORE importing paths-aware modules.
const testHome = await mkdtemp(join(tmpdir(), 'oc-skillstore-'))
process.env.OPENCLAUDE_HOME = testHome

const {
  SkillStore,
  searchSkillMetadata,
  buildAgentSkillStore,
  buildUserSkillStore,
  normalizeSkillAgentScope,
  normalizeSkillPriority,
  parseFrontmatter,
  validateSkillAgentScope,
} = await import('../skillStore.js')
const { paths } = await import('../paths.js')

const AGENT = 'test-agent'
const userRoot = paths.agentSkillsDir(AGENT)

async function writeSkillMd(root: string, name: string, content: string): Promise<void> {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), content, 'utf-8')
}

function fm(name: string, description: string, body = 'body content'): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: 1.0.0\n---\n\n${body}\n`
}

describe('SkillStore — single-root (legacy, personal-version)', () => {
  before(async () => {
    await mkdir(userRoot, { recursive: true })
  })

  it('constructs without baselineDir and lists only user skills', async () => {
    await writeSkillMd(userRoot, 'solo-a', fm('solo-a', 'solo A'))
    await writeSkillMd(userRoot, 'solo-b', fm('solo-b', 'solo B'))
    const store = new SkillStore(AGENT)
    const list = await store.list()
    const names = list.map((s) => s.name)
    assert.ok(names.includes('solo-a'))
    assert.ok(names.includes('solo-b'))
    for (const s of list) assert.equal(s.source, 'user')
  })

  it('view returns user source when no baseline configured', async () => {
    const store = new SkillStore(AGENT)
    const v = await store.view('solo-a')
    assert.ok(v && typeof v !== 'string')
    assert.equal((v as any).source, 'user')
    assert.equal((v as any).name, 'solo-a')
  })

  it('rejects invalid agentId', () => {
    assert.throws(() => new SkillStore(''), /invalid agentId/)
    assert.throws(() => new SkillStore('bad/id'), /invalid agentId/)
  })
})

describe('SkillStore — constructor baseline validation', () => {
  it('throws if baselineDir is not absolute', () => {
    assert.throws(
      () => new SkillStore(AGENT, { baselineDir: 'relative/path' }),
      /must be an absolute path/,
    )
  })

  it('throws if baselineDir does not exist', () => {
    assert.throws(
      () => new SkillStore(AGENT, { baselineDir: '/definitely/not/a/real/path' }),
      /stat failed/,
    )
  })

  it('throws if baselineDir is a file, not a directory', async () => {
    const notDir = join(testHome, 'not-a-dir')
    await writeFile(notDir, 'hi', 'utf-8')
    assert.throws(
      () => new SkillStore(AGENT, { baselineDir: notDir }),
      /is not a directory/,
    )
  })
})

describe('SkillStore — PR4 baseline-wins merge', () => {
  let baselineRoot: string
  let mergeAgentUserRoot: string
  const MERGE_AGENT = 'merge-agent'

  before(async () => {
    baselineRoot = await mkdtemp(join(tmpdir(), 'oc-baseline-'))
    mergeAgentUserRoot = paths.agentSkillsDir(MERGE_AGENT)
    await mkdir(mergeAgentUserRoot, { recursive: true })
    // Platform baseline: system-info (authoritative) + platform-only
    await writeSkillMd(
      baselineRoot,
      'system-info',
      fm('system-info', 'Platform baseline — canonical', 'PLATFORM BODY'),
    )
    await writeSkillMd(
      baselineRoot,
      'platform-only',
      fm('platform-only', 'Only on platform'),
    )
    // User: a shadow over system-info + a user-only skill
    await writeSkillMd(
      mergeAgentUserRoot,
      'system-info',
      fm('system-info', 'User shadow — MUST NOT WIN', 'USER SHADOW BODY'),
    )
    await writeSkillMd(mergeAgentUserRoot, 'user-only', fm('user-only', 'Only in user dir'))
  })

  it('list() surfaces baseline entries with source=platform', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const list = await store.list()
    const byName = new Map(list.map((s) => [s.name, s]))
    assert.equal(byName.get('system-info')?.source, 'platform')
    assert.equal(byName.get('platform-only')?.source, 'platform')
    assert.equal(byName.get('user-only')?.source, 'user')
  })

  it('list() hides user shadow when a baseline owns the name (one entry only)', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const list = await store.list()
    const systemInfoEntries = list.filter((s) => s.name === 'system-info')
    assert.equal(systemInfoEntries.length, 1, 'exactly one system-info entry expected')
    assert.equal(systemInfoEntries[0].source, 'platform')
    assert.equal(systemInfoEntries[0].description, 'Platform baseline — canonical')
  })

  it('view() returns baseline content even when user shadow exists', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const v = await store.view('system-info')
    assert.ok(v && typeof v !== 'string')
    const content = v as any
    assert.equal(content.source, 'platform')
    assert.ok(
      content.rawContent.includes('PLATFORM BODY'),
      `expected platform body, got: ${content.rawContent.slice(0, 80)}`,
    )
    assert.ok(
      !content.rawContent.includes('USER SHADOW BODY'),
      'user shadow must not leak into view',
    )
  })

  it('view() falls back to user source for user-only skills', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const v = await store.view('user-only')
    assert.ok(v && typeof v !== 'string')
    assert.equal((v as any).source, 'user')
  })

  it('view() returns null for truly unknown names', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const v = await store.view('does-not-exist-anywhere')
    assert.equal(v, null)
  })

  // ── user-management view ({ includePlatform: false }) — platform skills must be
  //    fully invisible so /api/skills cannot leak baseline/seed content to end users ──
  it('list({ includePlatform:false }) drops every platform skill', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const list = await store.list({ includePlatform: false })
    assert.ok(!list.some((s) => s.source === 'platform'), 'no platform-sourced entry may leak')
    assert.ok(!list.some((s) => s.name === 'platform-only'), 'platform-only must be hidden')
    // a baseline-owned name now resolves to the user's own shadow (symmetric with view())
    const systemInfo = list.find((s) => s.name === 'system-info')
    assert.equal(systemInfo?.source, 'user')
    assert.ok(systemInfo?.description.includes('User shadow'))
    assert.ok(list.some((s) => s.name === 'user-only'), 'user skills stay visible')
  })

  it('view({ includePlatform:false }) returns null for a platform-only skill', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const v = await store.view('platform-only', undefined, { includePlatform: false })
    assert.equal(v, null)
  })

  it('view({ includePlatform:false }) returns the user shadow, never the platform body', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const v = await store.view('system-info', undefined, { includePlatform: false })
    assert.ok(v && typeof v !== 'string')
    const content = v as any
    assert.equal(content.source, 'user')
    assert.ok(content.rawContent.includes('USER SHADOW BODY'))
    assert.ok(!content.rawContent.includes('PLATFORM BODY'), 'platform body must not leak')
  })

  it('view() returns the skill directory file list (a skill is a directory)', async () => {
    await writeSkillMd(mergeAgentUserRoot, 'multi-file', fm('multi-file', 'has extra files'))
    await mkdir(join(mergeAgentUserRoot, 'multi-file', 'scripts'), { recursive: true })
    await writeFile(join(mergeAgentUserRoot, 'multi-file', 'scripts', 'run.sh'), '#!/bin/sh\n', 'utf-8')
    await writeFile(join(mergeAgentUserRoot, 'multi-file', 'reference.md'), '# ref\n', 'utf-8')
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const v = await store.view('multi-file')
    assert.ok(v && typeof v !== 'string')
    assert.deepEqual((v as { files?: string[] }).files, ['SKILL.md', 'reference.md', 'scripts/run.sh'])
  })

  it('save() rejects names that collide with baseline', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const r = await store.save(
      { name: 'system-info', description: 'trying to shadow' },
      'body',
    )
    assert.equal(r.ok, false)
    assert.match(r.error ?? '', /reserved for platform baseline skill/)
  })

  it('save() allows non-colliding user skills', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const r = await store.save(
      { name: 'new-user-skill', description: 'fine' },
      'body',
    )
    assert.equal(r.ok, true)
  })

  it('delete() on baseline-only returns specific error', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const r = await store.delete('platform-only')
    assert.equal(r.ok, false)
    // Message generalized to "platform skill" now that platform layers include
    // both baseline and per-agent agent-seed.
    assert.match(r.error ?? '', /cannot delete platform skill/)
  })

  it('delete() on user shadow cleans user but reports baseline remains', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    // Confirm the user shadow still exists on disk before the delete call.
    const pre = await store.list()
    assert.equal(
      pre.filter((s) => s.name === 'system-info').length,
      1,
      'system-info should still be listed (baseline wins)',
    )
    const r = await store.delete('system-info')
    assert.equal(r.ok, true)
    assert.match(r.note ?? '', /platform skill 'system-info' remains/)
    // After delete, baseline view still works (unaffected).
    const v = await store.view('system-info')
    assert.ok(v && typeof v !== 'string')
    assert.equal((v as any).source, 'platform')
  })

  it('delete() on user-only works normally (no note)', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const r = await store.delete('user-only')
    assert.equal(r.ok, true)
    assert.equal(r.note, undefined)
  })

  it('delete() on truly missing name returns not-found', async () => {
    const store = new SkillStore(MERGE_AGENT, { baselineDir: baselineRoot })
    const r = await store.delete('nobody-here')
    assert.equal(r.ok, false)
    assert.match(r.error ?? '', /skill not found/)
  })
})

describe('SkillStore — PR4 safeReadFile cross-root symlink containment', () => {
  let baselineRoot: string
  let escapeAgentUserRoot: string
  const ESCAPE_AGENT = 'escape-agent'

  before(async () => {
    baselineRoot = await mkdtemp(join(tmpdir(), 'oc-baseline2-'))
    escapeAgentUserRoot = paths.agentSkillsDir(ESCAPE_AGENT)
    await mkdir(escapeAgentUserRoot, { recursive: true })
    // Baseline-authored file the attacker wants to exfiltrate.
    await writeSkillMd(
      baselineRoot,
      'secret-baseline',
      fm('secret-baseline', 'secret desc', 'SECRET BASELINE BODY'),
    )
    // Attacker plants a symlink under user root, pointing into baseline tree.
    const attackDir = join(escapeAgentUserRoot, 'pretend-user')
    await mkdir(attackDir, { recursive: true })
    await symlink(
      join(baselineRoot, 'secret-baseline', 'SKILL.md'),
      join(attackDir, 'SKILL.md'),
    )
  })

  it('list() drops symlinked user entries pointing outside user root', async () => {
    const store = new SkillStore(ESCAPE_AGENT, { baselineDir: baselineRoot })
    const list = await store.list()
    const names = list.map((s) => s.name)
    assert.ok(!names.includes('pretend-user'), 'symlinked user skill must not appear in list')
    // Legit baseline skill still visible:
    assert.ok(names.includes('secret-baseline'))
    const secret = list.find((s) => s.name === 'secret-baseline')
    assert.equal(secret?.source, 'platform')
  })

  it('view() refuses to read symlinked user SKILL.md that escapes user root', async () => {
    const store = new SkillStore(ESCAPE_AGENT, { baselineDir: baselineRoot })
    // Try to view by the attacker-controlled name — baseline-wins logic looks
    // up baseline first (no "pretend-user" there), falls back to user root,
    // where safeReadFile rejects the symlink escape.
    const v = await store.view('pretend-user')
    assert.equal(v, null)
  })
})

describe('searchSkillMetadata — tier-1 skill discovery', () => {
  const fixtures = [
    {
      name: 'skill-search',
      description: '搜索和发现可用 skills,再决定调用 skill_view',
      tags: ['system', 'meta', 'learning'],
      related_skills: ['skill-management'],
      path: '/platform/skill-search',
      source: 'platform',
    },
    {
      name: 'scheduled-tasks',
      description: '定时提醒和 cron 任务创建方法',
      tags: ['system', 'scheduling', 'cron'],
      path: '/platform/scheduled-tasks',
      source: 'platform',
    },
    {
      name: 'deploy-to-vps',
      description: '部署 Node 服务到 VPS 的完整流程',
      tags: ['deployment'],
      path: '/user/deploy-to-vps',
      source: 'user',
    },
  ] as const

  it('matches compact names so "skill search" finds skill-search first', () => {
    const hits = searchSkillMetadata(fixtures as any, 'skill search', 5)
    assert.equal(hits[0]?.name, 'skill-search')
    assert.equal(hits[0]?.source, 'platform')
    assert.ok(hits[0]?.matched.includes('name:compact'))
  })

  it('matches Chinese descriptions and preserves source metadata', () => {
    const hits = searchSkillMetadata(fixtures as any, '定时提醒')
    assert.equal(hits[0]?.name, 'scheduled-tasks')
    assert.equal(hits[0]?.source, 'platform')
    assert.ok(hits[0]?.matched.some((m: string) => m.startsWith('description')))
  })

  it('matches tags and honors the result limit cap parameter', () => {
    const hits = searchSkillMetadata(fixtures as any, 'system', 1)
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.source, 'platform')
    assert.ok(hits[0]?.matched.some((m: string) => m.startsWith('tags')))
  })

  it('returns [] for blank queries', () => {
    assert.deepEqual(searchSkillMetadata(fixtures as any, '   '), [])
  })
})

describe('SkillStore — four-layer overlay (baseline > agent-seed > shared > legacy)', () => {
  const OA = 'overlay-agent'
  const seedDir = paths.agentSeedSkillsDir(OA)
  const legacyDir = paths.agentSkillsDir(OA)
  const sharedDir = paths.sharedSkillsDir
  let baselineDir: string

  before(async () => {
    baselineDir = await mkdtemp(join(tmpdir(), 'oc-overlay-baseline-'))
    await mkdir(seedDir, { recursive: true })
    await mkdir(legacyDir, { recursive: true })
    await mkdir(sharedDir, { recursive: true })
  })

  const mkStore = () =>
    new SkillStore(OA, { baselineDir, agentSeedDir: seedDir, sharedDir, scopeMode: 'management' })

  it('read priority dedups same-named skill: baseline wins', async () => {
    await writeSkillMd(baselineDir, 'pri', fm('pri', 'from-baseline'))
    await writeSkillMd(seedDir, 'pri', fm('pri', 'from-seed'))
    await writeSkillMd(sharedDir, 'pri', fm('pri', 'from-shared'))
    await writeSkillMd(legacyDir, 'pri', fm('pri', 'from-legacy'))
    const list = await mkStore().list()
    const pri = list.filter((s) => s.name === 'pri')
    assert.equal(pri.length, 1)
    assert.equal(pri[0].layer, 'platform')
    assert.equal(pri[0].description, 'from-baseline')
    assert.equal((await mkStore().view('pri') as any).layer, 'platform')
  })

  it('agent-seed wins over shared and legacy (read-only)', async () => {
    await writeSkillMd(seedDir, 'seedwin', fm('seedwin', 'seed'))
    await writeSkillMd(sharedDir, 'seedwin', fm('seedwin', 'shared'))
    const v = (await mkStore().view('seedwin')) as any
    assert.equal(v.layer, 'agent-seed')
    assert.equal(v.source, 'platform')
    assert.equal(v.writable, false)
  })

  it('shared wins over legacy; layer/writable flags correct', async () => {
    await writeSkillMd(sharedDir, 'shw', fm('shw', 'shared-v'))
    await writeSkillMd(legacyDir, 'shw', fm('shw', 'legacy-v'))
    const v = (await mkStore().view('shw')) as any
    assert.equal(v.layer, 'shared')
    assert.equal(v.writable, true)
    assert.equal(v.description, 'shared-v')
    await writeSkillMd(legacyDir, 'legonly', fm('legonly', 'leg'))
    const v2 = (await mkStore().view('legonly')) as any
    assert.equal(v2.layer, 'legacy')
    assert.equal(v2.writable, false)
  })

  it('save writes to shared, not the per-agent legacy dir', async () => {
    const r = await mkStore().save({ name: 'written', description: 'w' }, 'body')
    assert.equal(r.ok, true)
    assert.ok(existsSync(join(sharedDir, 'written', 'SKILL.md')))
    assert.ok(!existsSync(join(legacyDir, 'written', 'SKILL.md')))
    assert.equal((await mkStore().view('written') as any).layer, 'shared')
  })

  it('save rejects names reserved by baseline or agent-seed', async () => {
    await writeSkillMd(baselineDir, 'bres', fm('bres', 'b'))
    await writeSkillMd(seedDir, 'sres', fm('sres', 's'))
    const r1 = await mkStore().save({ name: 'bres', description: 'x' }, 'b')
    assert.equal(r1.ok, false)
    assert.match(r1.error ?? '', /reserved for platform baseline/)
    const r2 = await mkStore().save({ name: 'sres', description: 'x' }, 'b')
    assert.equal(r2.ok, false)
    assert.match(r2.error ?? '', /reserved for platform agent-seed/)
  })

  it('delete sweeps same-named legacy residue across ALL agents', async () => {
    await writeSkillMd(sharedDir, 'sweep', fm('sweep', 'shared'))
    await writeSkillMd(paths.agentSkillsDir('agA'), 'sweep', fm('sweep', 'a'))
    await writeSkillMd(paths.agentSkillsDir('agB'), 'sweep', fm('sweep', 'b'))
    const r = await mkStore().delete('sweep')
    assert.equal(r.ok, true)
    assert.ok(!existsSync(join(sharedDir, 'sweep')))
    assert.ok(!existsSync(join(paths.agentSkillsDir('agA'), 'sweep')))
    assert.ok(!existsSync(join(paths.agentSkillsDir('agB'), 'sweep')))
  })

  it('delete of legacy-only residue in another agent does not resurface', async () => {
    await writeSkillMd(paths.agentSkillsDir('agC'), 'ghost', fm('ghost', 'g'))
    const r = await mkStore().delete('ghost')
    assert.equal(r.ok, true)
    assert.ok(!existsSync(join(paths.agentSkillsDir('agC'), 'ghost')))
  })

  it('rejects a sharedDir resolving outside home', () => {
    assert.throws(
      () => new SkillStore(OA, { sharedDir: join(tmpdir(), 'outside-home-skills') }),
      /within home/,
    )
  })

  it('aggregateLegacy merges all agents legacy + shared, excludes agent-seed', async () => {
    await writeSkillMd(paths.agentSkillsDir('uA'), 'agg-a', fm('agg-a', 'a'))
    await writeSkillMd(paths.agentSkillsDir('uB'), 'agg-b', fm('agg-b', 'b'))
    await writeSkillMd(sharedDir, 'agg-shared', fm('agg-shared', 's'))
    await writeSkillMd(paths.agentSeedSkillsDir('uA'), 'agg-seed', fm('agg-seed', 'seed'))
    const store = new SkillStore('main', { baselineDir, sharedDir, aggregateLegacy: true })
    const names = (await store.list()).map((s) => s.name)
    assert.ok(names.includes('agg-a'))
    assert.ok(names.includes('agg-b'))
    assert.ok(names.includes('agg-shared'))
    assert.ok(!names.includes('agg-seed'), 'agent-seed must NOT appear in user-level aggregate')
  })

  it('user-level save is rejected for names reserved by ANY agent seed (anti-shadow)', async () => {
    await writeSkillMd(paths.agentSeedSkillsDir('scientist'), 'reserved-seed', fm('reserved-seed', 'seed'))
    const userStore = new SkillStore('main', { baselineDir, sharedDir, aggregateLegacy: true })
    const r = await userStore.save({ name: 'reserved-seed', description: 'x' }, 'b')
    assert.equal(r.ok, false)
    assert.match(r.error ?? '', /reserved for a platform agent-seed skill .*agent: scientist/)
    assert.ok(!existsSync(join(sharedDir, 'reserved-seed')), 'must not have written a shadowed shared skill')
  })
})

describe('buildAgentSkillStore — agent-scoped visibility (shared/hub ownership + legacy isolation)', () => {
  const baselineDir = join(testHome, 'factory-baseline')
  const OFFICE = 'office-assistant'
  const RESEARCH = 'research-assistant'

  before(async () => {
    process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = baselineDir
    await writeSkillMd(baselineDir, 'plat-x', fm('plat-x', 'platform baseline'))
    await writeSkillMd(paths.sharedSkillsDir, 'shared-x', fm('shared-x', 'in shared')) // user-level
    await writeSkillMd(paths.agentSkillsDir(OFFICE), 'office-own', fm('office-own', 'office private'))
    await writeSkillMd(paths.agentSkillsDir(RESEARCH), 'research-own', fm('research-own', 'research private'))
  })

  it('non-default agent sees platform baseline + assigned shared + own skills (no unassigned shared, no peers)', async () => {
    const names = (await buildAgentSkillStore(OFFICE).list()).map((s) => s.name)
    assert.ok(names.includes('plat-x'), 'sees platform baseline')
    assert.ok(names.includes('office-own'), 'sees its own per-agent skill')
    assert.ok(!names.includes('shared-x'), 'unscoped shared defaults to main only')
    assert.ok(!names.includes('research-own'), "must NOT see another agent's skill")
  })

  it('default agent (main) sees main-scoped shared + every agent legacy skill', async () => {
    const names = (await buildAgentSkillStore('main').list()).map((s) => s.name)
    assert.ok(names.includes('plat-x'), 'sees platform baseline')
    assert.ok(names.includes('shared-x'), 'sees default-main shared')
    assert.ok(names.includes('office-own'), 'aggregates office skill')
    assert.ok(names.includes('research-own'), 'aggregates research skill')
  })

  it('shared skills can be assigned to a non-default agent, and management still sees all scopes', async () => {
    const r = await buildUserSkillStore().save(
      { name: 'office-shared', description: 'assigned to office' },
      'body',
      { agentIds: [OFFICE] },
    )
    assert.equal(r.ok, true, r.error)
    const office = await buildAgentSkillStore(OFFICE).view('office-shared')
    assert.ok(office && typeof office === 'object')
    assert.deepEqual((office as any).agentIds, [OFFICE])
    assert.equal(await buildAgentSkillStore(RESEARCH).view('office-shared'), null)
    assert.equal(await buildAgentSkillStore('main').view('office-shared'), null)
    const managed = (await buildUserSkillStore().list({ includePlatform: false })).find(
      (s) => s.name === 'office-shared',
    )
    assert.deepEqual(managed?.agentIds, [OFFICE])
  })

  it('scoped-out shared skills do not shadow a visible lower legacy skill', async () => {
    const r = await buildUserSkillStore().save(
      { name: 'scoped-shadow', description: 'research shared' },
      'shared body',
      { agentIds: [RESEARCH] },
    )
    assert.equal(r.ok, true, r.error)
    await writeSkillMd(paths.agentSkillsDir(OFFICE), 'scoped-shadow', fm('scoped-shadow', 'office legacy'))
    const v = await buildAgentSkillStore(OFFICE).view('scoped-shadow')
    assert.ok(v && typeof v === 'object')
    assert.equal((v as any).layer, 'legacy')
    assert.equal((v as any).description, 'office legacy')
  })

  it('non-default skill_save writes to its own namespace; invisible to peers, visible to main', async () => {
    const r = await buildAgentSkillStore(OFFICE).save(
      { name: 'office-new', description: 'created by office' },
      'b',
    )
    assert.equal(r.ok, true, `save should succeed: ${r.error}`)
    assert.ok(
      existsSync(join(paths.agentSkillsDir(OFFICE), 'office-new', 'SKILL.md')),
      'written to office per-agent dir',
    )
    assert.ok(!existsSync(join(paths.sharedSkillsDir, 'office-new')), 'NOT written to shared')
    assert.ok((await buildAgentSkillStore(OFFICE).list()).some((s) => s.name === 'office-new'))
    assert.ok(!(await buildAgentSkillStore(RESEARCH).list()).some((s) => s.name === 'office-new'))
    assert.ok((await buildAgentSkillStore('main').list()).some((s) => s.name === 'office-new'))
  })

  it('view() honors the same scoping (no cross-agent read / existence leak)', async () => {
    assert.equal(await buildAgentSkillStore(OFFICE).view('research-own'), null, 'no peer skill')
    assert.equal(await buildAgentSkillStore(OFFICE).view('shared-x'), null, 'no unassigned shared skill')
    const own = await buildAgentSkillStore(OFFICE).view('office-own')
    assert.ok(own && typeof own === 'object' && (own as { name: string }).name === 'office-own')
    assert.ok(await buildAgentSkillStore('main').view('shared-x'), 'main can view shared')
    assert.ok(await buildAgentSkillStore('main').view('research-own'), 'main can view peer')
  })

  it('buildUserSkillStore (/api/skills surface) stays aggregate (user sees all their skills)', async () => {
    const names = (await buildUserSkillStore().list({ includePlatform: false })).map((s) => s.name)
    assert.ok(
      names.includes('shared-x') &&
        names.includes('office-own') &&
        names.includes('research-own') &&
        names.includes('office-shared'),
    )
    assert.ok(!names.includes('plat-x'), 'platform hidden from user surface')
  })

  it('non-default save rejects a symlinked per-agent write root (no escape to a peer dir)', async () => {
    const EVIL = 'evil-agent'
    const evilSkills = paths.agentSkillsDir(EVIL)
    await mkdir(join(evilSkills, '..'), { recursive: true }) // agents/evil-agent
    await symlink(paths.agentSkillsDir(RESEARCH), evilSkills, 'dir') // redirect into research's dir
    const r = await buildAgentSkillStore(EVIL).save({ name: 'evil-x', description: 'x' }, 'b')
    assert.equal(r.ok, false, 'must reject a symlinked per-agent write root')
    assert.match(r.error ?? '', /symlink/)
    assert.ok(
      !existsSync(join(paths.agentSkillsDir(RESEARCH), 'evil-x', 'SKILL.md')),
      'peer dir must not be written through the symlink',
    )
  })
})

describe('skill priority — frontmatter 注入菜单排序提示', () => {
  it('normalizeSkillPriority: 数值/字符串/钳制/非法', () => {
    assert.equal(normalizeSkillPriority(8), 8)
    assert.equal(normalizeSkillPriority('8'), 8)
    assert.equal(normalizeSkillPriority('-10'), -10)
    assert.equal(normalizeSkillPriority(3.9), 3)
    assert.equal(normalizeSkillPriority(1000), 100)
    assert.equal(normalizeSkillPriority(-1000), -100)
    assert.equal(normalizeSkillPriority('abc'), undefined)
    assert.equal(normalizeSkillPriority(undefined), undefined)
    assert.equal(normalizeSkillPriority(null), undefined)
  })

  it('parseFrontmatter 透传 priority 原始值,list() 元数据归一为数字', async () => {
    const { meta } = parseFrontmatter('---\nname: p-skill\ndescription: "d"\npriority: 7\n---\nbody')
    assert.equal(normalizeSkillPriority((meta as Record<string, unknown>).priority), 7)

    await writeSkillMd(
      userRoot,
      'prio-skill',
      '---\nname: prio-skill\ndescription: "带优先级"\npriority: 7\n---\n\nbody\n',
    )
    const store = new SkillStore(AGENT)
    const listed = (await store.list()).find((s) => s.name === 'prio-skill')
    assert.ok(listed)
    assert.equal(listed!.priority, 7)
    const viewed = await store.view('prio-skill')
    assert.ok(viewed && typeof viewed !== 'string')
    assert.equal((viewed as { priority?: number }).priority, 7)
  })
})

describe('SkillStore — project overlay vs main-only shared', () => {
  it('stage agent sees overlay skill but not shared main-only skill', async () => {
    const { writeFile: wf } = await import('node:fs/promises')
    const { SKILL_AGENT_SCOPE_FILE, buildRunSkillStore } = await import('../skillStore.js')
    const { commitProjectSkillOverlay } = await import('../projectContext.js')
    const board = '33333333-3333-4333-8333-333333333333'
    const shared = paths.sharedSkillsDir
    await writeSkillMd(shared, 'only-main', fm('only-main', 'main only'))
    await wf(
      join(shared, 'only-main', SKILL_AGENT_SCOPE_FILE),
      `${JSON.stringify({ agentIds: ['main'] })}\n`,
    )
    const overlay = join(testHome, 'projects', board, 'skills')
    await writeSkillMd(overlay, 'proj-skill', fm('proj-skill', 'project overlay'))
    const diskOnly = buildRunSkillStore({ agentId: 'stage-implement', projectId: board })
    assert.equal(
      (await diskOnly.list()).some((s) => s.name === 'proj-skill'),
      false,
      'overlay files without a matching skill ledger row must stay hidden',
    )

    const srcDir = join(testHome, 'skill-src', 'proj-skill')
    await writeSkillMd(join(testHome, 'skill-src'), 'proj-skill', fm('proj-skill', 'project overlay'))
    const committed = await commitProjectSkillOverlay(board, ['proj-skill'], 0, {
      sourceFor: () => srcDir,
    })
    assert.equal(committed.ok, true)

    const stage = buildRunSkillStore({ agentId: 'stage-implement', projectId: board })
    const names = (await stage.list()).map((s) => s.name)
    assert.ok(names.includes('proj-skill'))
    assert.equal(names.includes('only-main'), false)
    const viewed = await stage.view('proj-skill')
    assert.ok(viewed && typeof viewed !== 'string')
    assert.equal((viewed as { layer: string }).layer, 'project')
  })
})

describe('SkillStore.viewFile binary & large-file protection (OCV5-997)', () => {
  it('detects binary by extension and NUL-byte sniffing, and truncates oversized text cleanly on UTF-8 boundary', async () => {
    const { mkdir: mkd, writeFile: wf } = await import('node:fs/promises')
    const { MAX_SKILL_FILE_READ_BYTES, SkillStore } = await import('../skillStore.js')
    const shared = paths.sharedSkillsDir
    const skillDir = join(shared, 'binary-guard')
    await writeSkillMd(shared, 'binary-guard', fm('binary-guard', 'binary & truncation guard'))
    await mkd(join(skillDir, 'assets'), { recursive: true })
    await mkd(join(skillDir, 'references'), { recursive: true })

    // 1) Binary by extension (.png)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    await wf(join(skillDir, 'assets', 'preview.png'), pngBytes)

    // 2) Binary by NUL-byte sniff (no binary extension)
    const rawBin = Buffer.from([0x48, 0x65, 0x6c, 0x00, 0x6c, 0x6f])
    await wf(join(skillDir, 'assets', 'payload.dat'), rawBin)

    // 3) Normal UTF-8 text
    await wf(join(skillDir, 'references', 'guide.md'), '# 指南\nhello world\n', 'utf-8')

    // 4) Oversized UTF-8 text with multi-byte CJK chars crossing truncation boundary
    const cjk = '测'.repeat(300) // 900 bytes (3 bytes each)
    await wf(join(skillDir, 'references', 'large.txt'), cjk, 'utf-8')

    const store = new SkillStore('main', { sharedDir: shared, scopeMode: 'management' })

    const pngRes = await store.viewFile('binary-guard', 'assets/preview.png', { includePlatform: false })
    assert.deepEqual(pngRes, { content: '', size: pngBytes.length, isBinary: true, truncated: false })

    const nulRes = await store.viewFile('binary-guard', 'assets/payload.dat', { includePlatform: false })
    assert.deepEqual(nulRes, { content: '', size: rawBin.length, isBinary: true, truncated: false })

    const okRes = await store.viewFile('binary-guard', 'references/guide.md', { includePlatform: false })
    assert.ok(okRes)
    assert.equal(okRes.isBinary, false)
    assert.equal(okRes.truncated, false)
    assert.equal(okRes.content, '# 指南\nhello world\n')

    // Truncate at 10 bytes: '测' is 3 bytes so 10 bytes splits the 4th char -> should trim cleanly to 3 chars (9 bytes), no U+FFFD!
    const truncRes = await store.viewFile('binary-guard', 'references/large.txt', {
      includePlatform: false,
      maxBytes: 10,
    })
    assert.ok(truncRes)
    assert.equal(truncRes.isBinary, false)
    assert.equal(truncRes.truncated, true)
    assert.equal(truncRes.size, 900)
    assert.equal(truncRes.content, '测测测')
    assert.equal(truncRes.content.includes('\uFFFD'), false)
    assert.equal(MAX_SKILL_FILE_READ_BYTES, 512 * 1024)

    // Path traversal blocked
    assert.equal(await store.viewFile('binary-guard', '../other/SKILL.md', { includePlatform: false }), null)
  })
})

describe('SkillStore Codex native plugins read-only discovery (OCV5-1729)', () => {
  it('lists and views enabled ~/.codex/plugins skills, picks latest version, skips disabled plugins, and respects precedence', async () => {
    const { mkdir: mkd, writeFile: wf } = await import('node:fs/promises')
    const { SkillStore } = await import('../skillStore.js')
    const codexHome = join(testHome, '.codex-test')
    const pluginsDir = join(codexHome, 'plugins')
    const v1Skill = join(pluginsDir, 'cache/openai-curated/demo-pack/1.0.0/skills')
    const v2Skill = join(pluginsDir, 'cache/openai-curated/demo-pack/1.2.0/skills')
    const disabledSkill = join(pluginsDir, 'cache/openai-curated/muted-pack/1.0.0/skills')
    const directSkill = join(pluginsDir, 'local-pack/skills')

    await writeSkillMd(v1Skill, 'codex-helper', fm('codex-helper', 'old v1 desc'))
    await writeSkillMd(v2Skill, 'codex-helper', fm('codex-helper', 'new v2 desc'))
    await mkd(join(v2Skill, 'codex-helper', 'references'), { recursive: true })
    await wf(join(v2Skill, 'codex-helper', 'references', 'note.md'), 'hello codex ref\n', 'utf-8')
    await writeSkillMd(v2Skill, 'shadowed-skill', fm('shadowed-skill', 'from codex plugin'))
    await writeSkillMd(disabledSkill, 'disabled-skill', fm('disabled-skill', 'should be skipped'))
    await writeSkillMd(directSkill, 'direct-plugin-skill', fm('direct-plugin-skill', 'direct layout'))
    await wf(
      join(codexHome, 'config.toml'),
      '[plugins."muted-pack@openai-curated"] # disabled locally\nenabled = false\n\n[plugins."demo-pack@openai-curated"] # active\nenabled = true\n',
      'utf-8',
    )

    const shared = paths.sharedSkillsDir
    await writeSkillMd(shared, 'shadowed-skill', fm('shadowed-skill', 'from shared layer'))

    const store = new SkillStore('main', { sharedDir: shared, codexPluginsDir: pluginsDir })
    const list = await store.list({ includePlatform: false })
    const byName = new Map(list.map((s) => [s.name, s]))

    assert.equal(byName.get('codex-helper')?.description, 'new v2 desc')
    assert.equal(byName.get('codex-helper')?.layer, 'codex-plugin')
    assert.equal(byName.get('codex-helper')?.writable, false)
    assert.equal(byName.get('direct-plugin-skill')?.layer, 'codex-plugin')
    assert.equal(byName.has('disabled-skill'), false)
    // Shared layer shadows same-named codex plugin skill
    assert.equal(byName.get('shadowed-skill')?.layer, 'shared')
    assert.equal(byName.get('shadowed-skill')?.description, 'from shared layer')

    const viewed = await store.view('codex-helper', undefined, { includePlatform: false })
    assert.ok(viewed && typeof viewed !== 'string')
    assert.equal(viewed.layer, 'codex-plugin')
    assert.equal(viewed.writable, false)

    const sub = await store.viewFile('codex-helper', 'references/note.md', { includePlatform: false })
    assert.equal(sub?.content, 'hello codex ref\n')
    assert.equal(await store.view('disabled-skill', undefined, { includePlatform: false }), null)
  })
})

describe('SkillStore — explicit empty agentIds [] disables skill cleanly (P0-1)', () => {
  it('validateSkillAgentScope and normalizeSkillAgentScope preserve explicit [] while rejecting bad entries', () => {
    assert.deepEqual(validateSkillAgentScope([]), { ok: true, agentIds: [] })
    assert.deepEqual(validateSkillAgentScope(['main', 'main', ' office ']), {
      ok: true,
      agentIds: ['main', 'office'],
    })
    assert.equal(validateSkillAgentScope('main').ok, false)
    assert.equal(validateSkillAgentScope(['']).ok, false)
    assert.equal(validateSkillAgentScope(['bad/id']).ok, false)
    assert.equal(validateSkillAgentScope([123]).ok, false)

    // Explicit empty array stays [] (never falls back to ['main'])
    assert.deepEqual(normalizeSkillAgentScope([]), [])
    assert.deepEqual(normalizeSkillAgentScope([], ['office']), [])
    // Missing/non-array still defaults to ['main'] or fallback
    assert.deepEqual(normalizeSkillAgentScope(undefined), ['main'])
    assert.deepEqual(normalizeSkillAgentScope(undefined, ['office']), ['office'])
    // Non-empty array of only invalid ids falls back
    assert.deepEqual(normalizeSkillAgentScope(['', 'bad/id']), ['main'])
  })

  it('persists agentIds: [] on disk, hides from runtime, preserves [] across body edits, and re-enables cleanly', async () => {
    const shared = join(testHome, 'shared-disable-test')
    await mkdir(shared, { recursive: true })

    const mgmt = new SkillStore('main', { sharedDir: shared, scopeMode: 'management' })
    const runtimeMain = new SkillStore('main', { sharedDir: shared, scopeMode: 'runtime' })

    const saved = await mgmt.save(
      { name: 'disable-demo', description: 'self-authored skill' },
      '# Demo\nInitial body',
    )
    assert.equal(saved.ok, true)
    assert.ok((await runtimeMain.list({ includePlatform: false })).some((s) => s.name === 'disable-demo'))

    // Disable via setAgentScope([])
    const disabled = await mgmt.setAgentScope('disable-demo', [])
    assert.equal(disabled.ok, true)

    // Read back from disk in management mode: must stay [], never revert to ["main"]
    const mgmtList = await mgmt.list({ includePlatform: false })
    const listed = mgmtList.find((s) => s.name === 'disable-demo')
    assert.ok(listed)
    assert.deepEqual(listed.agentIds, [])

    const viewed = await mgmt.view('disable-demo', undefined, { includePlatform: false })
    assert.ok(viewed && typeof viewed !== 'string')
    assert.deepEqual(viewed.agentIds, [])

    // Hidden from runtime store while disabled
    assert.equal(
      (await runtimeMain.list({ includePlatform: false })).some((s) => s.name === 'disable-demo'),
      false,
    )
    assert.equal(await runtimeMain.view('disable-demo', undefined, { includePlatform: false }), null)

    // Editing SKILL.md without specifying agentIds keeps it disabled ([])
    const edited = await mgmt.save(
      { name: 'disable-demo', description: 'updated desc' },
      '# Demo\nUpdated body',
    )
    assert.equal(edited.ok, true)
    const afterEdit = await mgmt.view('disable-demo', undefined, { includePlatform: false })
    assert.ok(afterEdit && typeof afterEdit !== 'string')
    assert.deepEqual(afterEdit.agentIds, [])

    // Re-enable via setAgentScope(['main'])
    const enabled = await mgmt.setAgentScope('disable-demo', ['main'])
    assert.equal(enabled.ok, true)
    const afterEnable = await mgmt.view('disable-demo', undefined, { includePlatform: false })
    assert.ok(afterEnable && typeof afterEnable !== 'string')
    assert.deepEqual(afterEnable.agentIds, ['main'])
    assert.ok((await runtimeMain.list({ includePlatform: false })).some((s) => s.name === 'disable-demo'))
  })
})
