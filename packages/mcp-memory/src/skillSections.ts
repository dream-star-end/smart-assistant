/**
 * Opt-in selfhost read projection. No skill files or prompts are rewritten.
 * The only content source is a successful, scoped SkillStore.view(). The
 * switch selects headings in that exact version, never alternate file paths.
 */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'
import { createMcpSessionContext } from './sessionContext.js'
import type { SkillReadContext } from './skillReadTools.js'

export const SECTION_PATH = /^@section\/[a-f0-9]{16}\/[a-z][a-z0-9-]{0,31}$/
const ID = /^[a-z][a-z0-9-]{0,31}$/
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const flag = 'skill-sections.json'

export interface SectionPlan {
  layer: 'shared' | 'platform'
  sha256: string
  /** Stable fraction of sessions receiving the short view. 0 = shadow only. */
  percent: number
  sections: { line: number; id: string; retain?: number[] }[]
}

export function readSectionPlan(ctx: SkillReadContext, name: string): SectionPlan | undefined {
  const { env } = ctx
  if (ctx.agentId !== 'main' ||
    (env.OC_SELFHOST_ENGINE_LOCAL_TURNS !== '1' && env.OPENCLAUDE_DOGFOOD_SKILL_SECTIONS !== '1') ||
    env.OPENCLAUDE_SKILL_EVAL_MODE === '1' || env.OPENCLAUDE_SKILL_TRAIN_RUN_ID ||
    env.OPENCLAUDE_SKILL_EVAL_DRAFT_NAME || env.OPENCLAUDE_SKILL_EVAL_EXCLUDE ||
    env.OPENCLAUDE_ADVISOR_READ_ONLY === '1' || env.OC_READ_ONLY_TURN === '1') return
  let fd: number | undefined
  try {
    fd = openSync(join(paths.home, 'runtime-flags', flag), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > 32_768) return
    const config = JSON.parse(readFileSync(fd, 'utf8'))
    if (config?.version === 1 && config.skills && Object.hasOwn(config.skills, name)) return config.skills[name]
  } catch {
    // Missing/invalid flags mean the original, unabridged view.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Only complete H2/H3 sections outside fenced examples are eligible. Use the
// original line endings throughout, including a missing final newline.
function boundaries(lines: string[]): Map<number, number> {
  const headings = new Map<number, number>()
  let fence = ''
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trimEnd()
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(s)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && s.trimStart() === marker) fence = ''
    } else if (marker) fence = marker
    else {
      const depth = /^(#{1,3})\s/.exec(s)?.[1].length
      if (depth) headings.set(i, depth)
    }
  }
  return fence ? new Map() : headings
}

export function projectSections(
  name: string, layer: string | undefined, raw: string, plan: SectionPlan, files: readonly string[] = [],
) {
  if (!plan || (layer !== 'shared' && layer !== 'platform') || plan.layer !== layer ||
    !Number.isInteger(plan.percent) || plan.percent < 0 || plan.percent > 100 ||
    !Array.isArray(plan.sections) || !plan.sections.length || plan.sections.length > 20 ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) || plan.sha256 !== sha(raw) || raw.includes('@section/') ||
    files.length >= 200 || files.some(path => path.startsWith('@section/'))) return
  const lines = raw.split(/(?<=\n)/)
  const headings = boundaries(lines)
  const spec: SectionPlan['sections'] = []
  for (const part of plan.sections) {
    if (!part || typeof part.id !== 'string' || !ID.test(part.id) || part.id === 'root' || !Number.isInteger(part.line)) return
    if (part.retain !== undefined && (!Array.isArray(part.retain) || !part.retain.every(Number.isInteger))) return
    spec.push({ line: part.line, id: part.id, retain: part.retain })
  }
  const stamp = sha(JSON.stringify([name, layer, plan.sha256, spec])).slice(0, 16)
  const parts = new Map<string, string>()
  let offset = 0
  let root = ''
  for (const part of spec) {
    const start = part.line - 1
    const depth = headings.get(start)
    const key = `@section/${stamp}/${part.id}`
    if (!depth || depth < 2 || start < offset || parts.has(key)) return
    let end = start + 1
    while (end < lines.length && (headings.get(end) ?? 4) > depth) end++
    const text = lines.slice(start, end).join('')
    if (!text.slice(lines[start].length).trim()) return
    parts.set(key, text)
    root += lines.slice(offset, start).join('')
    if (parts.size === 1) {
      root += `\n> 以下标 @section 的章节仅在涉及该项时必读。用 skill_view(name="${name}", subfile="标出的完整 @section 路径") 或 oc-memory skill-view ${name} --subfile 路径；非磁盘文件。失效或需要全文时取 subfile="SKILL.md"。\n\n`
    }
    root += lines[start].trimEnd() + ' → ' + key + '\n\n'
    for (const number of part.retain ?? []) {
      if (number <= part.line || number > end) return
      root += '> ' + lines[number - 1].trim().replace(/^\/\/\s*/, '') + '\n\n'
    }
    offset = end
  }
  root += lines.slice(offset).join('')
  if (Buffer.byteLength(root) >= Buffer.byteLength(raw)) return
  return { root, parts, stamp }
}

function sectionSession(env: NodeJS.ProcessEnv) {
  // Match the MCP session identity even in the shared daemon. Only the
  // standalone oc-memory CLI may have just the shell session alias.
  return createMcpSessionContext(env, '').sessionKey || env.OC_SESSION_KEY
}

export function sectionArm(env: NodeJS.ProcessEnv, percent: number) {
  if (percent === 0) return 'shadow'
  if (percent === 100) return 'pilot'
  const session = sectionSession(env)
  if (!session) return 'control'
  return parseInt(sha('skill-section-v1:' + session).slice(0, 8), 16) % 100 < percent ? 'pilot' : 'control'
}

// Bounded local evidence, never forwarded to a provider. No prompt, content,
// session key or user input. Only root views affect the existing heat ledger.
export function recordSectionRead(
  ctx: SkillReadContext, name: string, stamp: string, arm: string, part: string,
  original: string, hot: string, returned: string,
) {
  if (!ctx.allowSideEffects) return
  let fd: number | undefined
  try {
    fd = openSync(join(paths.home, 'skill-sections.jsonl'),
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600)
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1 || st.size >= 2 * 1024 * 1024) return
    // Pair pilot/control reads to the existing local turn scorecard by
    // version-scoped digest + time window. No cross-skill identifier.
    const session = arm === 'shadow' ? undefined : sectionSession(ctx.env)
    const sample = session ? sha('skill-section-sample:' + stamp + ':' + session).slice(0, 24) : undefined
    writeSync(fd, JSON.stringify({
      at: Date.now(), name, stamp, arm, part, sample,
      original: Buffer.byteLength(original), hot: Buffer.byteLength(hot), returned: Buffer.byteLength(returned),
    }) + '\n')
  } catch {
    // Metrics are best effort and must never block a skill read.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
