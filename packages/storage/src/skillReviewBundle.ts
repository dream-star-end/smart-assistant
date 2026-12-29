/** Approved training drafts. No changes to the live directory until the entire
 * candidate has passed the ordinary SkillStore writer, including its evals. */
import { createHash } from 'node:crypto'
import { createReadStream, renameSync, unlinkSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseSkillEvalsJson, serializeSkillEvals } from './skillEvals.js'
import type { SkillContent, SkillFrontmatter, SkillStore } from './skillStore.js'
import { isValidVersion } from './skillStore/frontmatterCodec.js'

const evalFile = 'evals/evals.json'
const digest = (text: string | null) => createHash('sha256').update(JSON.stringify(text)).digest('hex')

async function addFiles(hash: ReturnType<typeof createHash>, dir: string, prefix = ''): Promise<void> {
  for (const name of (await readdir(dir)).sort()) {
    const key = prefix + name
    // Evaluation runs update their own report, never the user's case definitions.
    if (key === 'history' || key === 'evals/last-run.json') continue
    const file = join(dir, name)
    const st = await lstat(file)
    if (st.isDirectory()) await addFiles(hash, file, key + '/')
    else if (st.isFile()) {
      hash.update(JSON.stringify([key, st.size, st.mode]))
      for await (const chunk of createReadStream(file)) hash.update(chunk)
    } else throw new Error('技能包含不支持的链接或文件，不能合并')
  }
}

/** Pin the resolved target, sidecar, attachments and content, not only a
 * semver (manual edits need not bump it). null explicitly means absent. */
export async function reviewBase(row: SkillContent | null): Promise<string | null> {
  if (!row) return null
  if (row.layer !== 'shared' || !row.writable || row.source !== 'user' ||
      (await realpath(row.path)) !== row.path) throw new Error('只能修改可写的个人技能')
  const hash = createHash('sha256').update(JSON.stringify([
    row.name, row.layer, row.version, row.agentIds, row.rawContent,
  ]))
  await addFiles(hash, row.path)
  return hash.digest('hex')
}

async function optionalText(path: string): Promise<string | null> {
  try {
    if (!(await lstat(path)).isFile() || (await realpath(path)) !== path) throw new Error('无效的技能文件路径')
    return await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

interface EvalSnapshot {
  previous: string | null
  applied: string
}

/** A restore may replace only the cases published by this review. Never
 * overwrite later edits or resurrect a previously enabled paid schedule. */
export async function readReviewedCases(dir: string, version: string) {
  const snapshot = await optionalText(join(dir, 'history', version + '.evals.json'))
  if (snapshot == null) return undefined
  const saved = JSON.parse(snapshot) as EvalSnapshot
  const current = await optionalText(join(dir, evalFile))
  if (saved.applied !== digest(current)) throw new Error('评测用例已经变动，请先核对当前版本')
  if (saved.previous !== null && typeof saved.previous !== 'string') throw new Error('评测快照不可用')
  return saved.previous
}

function checkedCases(cases: string, previous: string | null) {
  const parsed = parseSkillEvalsJson(cases)
  if (!parsed.ok) throw new Error('草稿中的评测用例无效')
  const old = previous && parseSkillEvalsJson(previous)
  // Training cannot opt anybody into recurring, billable work.
  return serializeSkillEvals({ ...parsed.file, autoRegression: old && old.ok ? old.file.autoRegression : undefined })
}

async function realSubdir(parent: string, name: string) {
  const dir = join(parent, name)
  await mkdir(dir, { recursive: true })
  if (!(await lstat(dir)).isDirectory() || (await realpath(dir)) !== dir) throw new Error('无效的技能子目录')
  return dir
}

interface ReviewWrite {
  root: string
  current: SkillContent | null
  meta: SkillFrontmatter
  body: string
  evals?: string | null
  stage: (dir: string) => SkillStore
  verify: () => Promise<void>
}

/** The caller owns the real skill's write lock. Stage under a private sibling
 * root: neither an incomplete new skill nor an eval failure becomes visible. */
export async function writeReviewedSkill(input: ReviewWrite) {
  const { root, current, meta, body, evals } = input
  const dir = join(root, meta.name)
  const temp = await mkdtemp(join(root, '.skill-review-'))
  const next = join(temp, meta.name)
  try {
    if (current) {
      await mkdir(next)
      await writeFile(join(next, 'SKILL.md'), current.rawContent)
    }
    const store = input.stage(temp)
    const saved = await store.save(meta, body, current ? { agentIds: current.agentIds } : {})
    if (!saved.ok) return saved
    const before = current && await optionalText(join(dir, evalFile))
    const after = typeof evals === 'string' ? checkedCases(evals, before) : evals
    if (typeof after === 'string') {
      const result = await store.saveAuxFile(meta.name, evalFile, after)
      if (!result.ok) return result
    }
    await input.verify()
    if (!current) await rename(next, dir)
    else await updateLive(current, temp, before, after)
    return saved
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

async function updateLive(current: SkillContent, temp: string, before: string | null, after?: string | null) {
  const dir = current.path
  const next = join(temp, current.name)
  const version = current.version && isValidVersion(current.version) ? current.version : '1.0.0'
  const history = await realSubdir(dir, 'history')
  const md = version + '.md'
  const liveCases = join(dir, evalFile)
  const change = after !== undefined && after !== before
  if (change) {
    await realSubdir(dir, 'evals')
    if (before !== null) await copyFile(liveCases, join(temp, 'undo'))
    // Keep the previous cases after interruption as well as a normal exception.
    const backup: EvalSnapshot = { previous: before, applied: digest(after) }
    await writeFile(join(temp, 'snapshot'), JSON.stringify(backup))
    await rename(join(temp, 'snapshot'), join(history, version + '.evals.json'))
  }
  await rename(join(next, 'history', md), join(history, md))
  // No await between installing cases and committing SKILL.md. Never move the
  // original directory (it also owns scope, scripts, aliases and attachments).
  if (change) {
    if (after === null) unlinkSync(liveCases)
    else renameSync(join(next, evalFile), liveCases)
  }
  try {
    renameSync(join(next, 'SKILL.md'), join(dir, 'SKILL.md'))
  } catch (err) {
    if (change && before === null) unlinkSync(liveCases)
    else if (change) renameSync(join(temp, 'undo'), liveCases)
    throw err
  }
}
