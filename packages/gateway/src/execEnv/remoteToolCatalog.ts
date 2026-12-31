/**
 * Remote model tool catalog & priority-preserving prompt budget trimmer.
 * Lives in `rt-exec-env` (rank 0) and is re-exported by `remotePool/toolCatalog.ts`
 * so `remote-driver-v4` shares the canonical Box alias contract with zero subdomain crossings.
 */
import { createHash } from 'node:crypto'
import { compactSkillsHint, mapProjectIndex } from '../contracts/promptBudgetSections.js'
import { contextFeature } from '../settings/contextGovernance.js'

export interface Cc5HostTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** Tool sources of the container tool host: the same files a local chat's CLI is started with. */
export interface Cc5HostProfile {
  readonly advisorParent?: true
  cwd: string
  mcpConfigPath: string | null
  settingsPath: string | null
  disallowedTools: string[]
}

export interface Cc5ToolCatalog {
  /** Exact bytes the remote node serves as its MCP tools/list. */
  readonly json: string
  readonly sha256: string
  /** `mcp__ocbridge__<alias>` -> the container tool host's name. */
  readonly clientNameByRemoteName: Readonly<Record<string, string>>
}

const NATURAL_ALIAS = /^[A-Za-z0-9_-]{1,48}$/
const OPAQUE_ALIAS = /^t[0-9]{1,3}$/
const DESCRIPTION_MAX_BYTES = 20480
const CATALOG_MAX_BYTES = 1048576
export const CC5_PROMPT_MAX_BYTES = 262144
export const REMOTE_V4_PROMPT_MAX_BYTES = 1024 * 1024

const PROMPT_SECTION_SEPARATOR = '\n\n---\n\n'
const REMOTE_SKILLS_COMPACT =
  '# Skills\n\n技能摘要已因远端提示预算折叠；相关任务请先调用 `skill_search` 再 `skill_view` 按需加载。'

function requireCatalog(value: unknown): asserts value {
  if (!value) throw new Error('CC5_TOOL_CATALOG_INVALID')
}

function utf8Head(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

export function compileCc5ToolCatalog(hostTools: readonly Cc5HostTool[]): Cc5ToolCatalog {
  requireCatalog(hostTools.length >= 1 && hostTools.length <= 128)
  const clientNameByRemoteName: Record<string, string> = {}
  const note = '\n[description truncated]'
  const tools = hostTools.map((tool, index) => {
    const alias =
      NATURAL_ALIAS.test(tool.name) && !OPAQUE_ALIAS.test(tool.name) ? tool.name : `t${index}`
    const remote = `mcp__ocbridge__${alias}`
    requireCatalog(!Object.hasOwn(clientNameByRemoteName, remote))
    clientNameByRemoteName[remote] = tool.name
    const rawDesc =
      alias === tool.name
        ? tool.description
        : `OpenClaude tool name: ${tool.name}. ${tool.description}`
    const description =
      Buffer.byteLength(rawDesc) <= DESCRIPTION_MAX_BYTES
        ? rawDesc
        : utf8Head(rawDesc, DESCRIPTION_MAX_BYTES - Buffer.byteLength(note)) + note
    return { name: alias, inputSchema: tool.inputSchema, description }
  })
  const json = JSON.stringify({ tools })
  requireCatalog(Buffer.byteLength(json) <= CATALOG_MAX_BYTES)
  return {
    json,
    sha256: createHash('sha256').update(json).digest('hex'),
    clientNameByRemoteName: Object.freeze(clientNameByRemoteName),
  }
}

/** Same wording as the Box notice (commercial boxToolAliasNotice), plus where the tools run. */
export function cc5ToolNamingNotice(catalog: Cc5ToolCatalog, cwd: string): string {
  const names = Object.entries(catalog.clientNameByRemoteName)
  const extraToolLines = names.some(([, client]) => client === 'ExecuteExtraTool')
    ? [
        'Only the tools listed above exist in this run. Platform and MCP tools that are not listed',
        '(mcp__<server>__<tool>, e.g. mcp__openclaude-memory__delegate_task) are deferred tools: calling them',
        'by their own name fails with "No such tool available". Reach them through the listed ExecuteExtraTool',
        'alias with {"tool_name": "<full tool name>", "params": {...}}, and use SearchExtraTools first when unsure of the name.',
      ]
    : []
  const ocBashEntry = names.find(([, client]) => client === 'mcp__openclaude-memory__oc_bash')
  const ocBashLines = ocBashEntry
    ? [
        `For long-running shell commands (>60s) that may need background continuation, prefer ${ocBashEntry[0]}`,
        'which keeps running commands alive across timeout_ms with a resumable job_id (wait / status / kill).',
      ]
    : []
  const remoteSwarmAliases = (
    [
      ['swarm', 'mcp__openclaude-memory__swarm'],
      ['post_message', 'mcp__openclaude-memory__post_message'],
      ['read_board', 'mcp__openclaude-memory__read_board'],
      ['swarm_wait', 'mcp__openclaude-memory__swarm_wait'],
    ] as const
  )
    .map(([plain, client]) => {
      const entry = names.find(([, c]) => c === client)
      return entry ? `${plain} → ${entry[0]}` : null
    })
    .filter((line): line is string => line !== null)
  const remoteSwarmLines =
    remoteSwarmAliases.length > 0
      ? [
          `For Swarm coordination, ALWAYS call these ocbridge MCP aliases directly (${remoteSwarmAliases.join(', ')}).`,
          'NEVER call built-in/native "swarm", "post_message", "read_board", or "swarm_wait" tools (native tool calls immediately fence the remote lane).',
        ]
      : []
  return [
    '<tool-naming>',
    'In this session every tool is provided by the MCP server "ocbridge" under an alias.',
    'Wherever the instructions, tool descriptions or earlier messages name a tool by its plain name,',
    'call its alias instead. Plain names are not callable here and fail with "No such tool available".',
    ...names.map(([remote, client]) => `- ${client} → ${remote}`),
    ...extraToolLines,
    ...ocBashLines,
    ...remoteSwarmLines,
    `Every tool runs in the user's container with working directory ${cwd} and the user's normal read/write`,
    "access; the user's timezone is the user_tz given above. Any environment, sandbox, permission, timezone or",
    'working-directory details the runtime adds on its own (e.g. <environment_context> or an environment',
    'section) describe an internal machine this run does not use: ignore them, and never mention that',
    'machine, its paths or its limits to the user.',
    '</tool-naming>',
  ].join('\n')
}

function trimSectionIndexBody(section: string, heading: string, targetBytes: number): string {
  const idx = section.indexOf(heading)
  if (idx < 0) return section
  const prefix = section.slice(0, idx).trimEnd()
  if (Buffer.byteLength(prefix, 'utf8') >= targetBytes) return prefix
  const lines = section.slice(idx + heading.length).trim().split('\n')
  const suffix = '\n- ... (已因远端预算折叠，请按需检索)'
  const budget =
    targetBytes -
    Buffer.byteLength(`${prefix}\n\n${heading}\n\n`, 'utf8') -
    Buffer.byteLength(suffix, 'utf8')
  if (budget <= 0) return prefix
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const cost = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0)
    if (used + cost > budget) break
    kept.push(line)
    used += cost
  }
  return kept.length > 0 ? `${prefix}\n\n${heading}\n\n${kept.join('\n')}${suffix}` : prefix
}

function stripSectionAssets(section: string, canSearch: boolean): string {
  const startMarker = '<!-- oc-project-assets:start -->'
  const endMarker = '<!-- oc-project-assets:end -->'
  const start = section.indexOf(startMarker)
  const end = section.indexOf(endMarker)
  if (start < 0 || end <= start) return section
  const before = section.slice(0, start).trimEnd()
  const after = section.slice(end + endMarker.length).trimStart()
  const note = canSearch
    ? '（项目参考资料索引已因远端提示预算折叠，请调用 `project_search` 或读取项目目录。）'
    : '（项目参考资料索引已因远端提示预算折叠，按需查阅本项目内可访问的文件。）'
  return [before, note, after].filter(Boolean).join('\n\n')
}

function stripAgentsDynamic(section: string): string {
  for (const heading of ['\n## 多 Agent 协作', '\n## 委派可用型号']) {
    const idx = section.indexOf(heading)
    if (idx >= 0) return section.slice(0, idx).trimEnd()
  }
  return section
}

function joinSections(sections: string[]): string {
  return sections.filter((s) => s.length > 0).join(PROMPT_SECTION_SEPARATOR)
}

function sectionBytes(sections: string[]): number {
  return Buffer.byteLength(joinSections(sections), 'utf8')
}

function applySectionTrimPass(
  sections: string[],
  room: number,
  transform: (section: string, excessBytes: number) => string,
): void {
  for (let i = 0; i < sections.length; i++) {
    const curBytes = sectionBytes(sections)
    if (curBytes <= room) break
    sections[i] = transform(sections[i]!, curBytes - room)
  }
}

function shrinkMemorySection(section: string): string {
  if (section.startsWith('## 当前索引')) {
    const target = Math.max(0, Math.floor(Buffer.byteLength(section, 'utf8') / 2))
    if (target <= 256) return ''
    return trimSectionIndexBody(
      `## 当前索引\n\n${section.slice('## 当前索引'.length).trim()}`,
      '## 当前索引',
      target,
    )
  }
  if (section.startsWith('# Memory') && section.includes('## 当前索引')) {
    const target = Math.max(256, Math.floor(Buffer.byteLength(section, 'utf8') / 2))
    return trimSectionIndexBody(section, '## 当前索引', target)
  }
  return section
}

function dropIndexBodySection(section: string, protectState: boolean): string {
  if (section.startsWith('## 当前索引')) return ''
  if (section.startsWith('# Memory') && section.includes('## 当前索引')) {
    return section.slice(0, section.indexOf('## 当前索引')).trimEnd()
  }
  if (section.startsWith('# PROJECT MEMORY') && section.includes('## 项目索引')) {
    return protectState
      ? mapProjectIndex(section, () => '')
      : section.slice(0, section.indexOf('## 项目索引')).trimEnd()
  }
  return section
}

function trimSoulSection(section: string, excessBytes: number): string {
  if (!section.startsWith('# WHO I AM')) return section
  const cur = Buffer.byteLength(section, 'utf8')
  const keep = Math.max(512, cur - excessBytes - 64)
  if (keep >= cur) return section
  return `${utf8Head(section, keep)}\n\n[... SOUL truncated for remote prompt budget]`
}

/**
 * OCV5-840: Priority-preserving budget trim for remote prompts.
 * Trims low-priority dynamic sections (SKILLS -> MEMORY index -> PROJECT_MEMORY index
 * -> PROJECT assets -> AGENTS dynamic -> SOUL) before falling back to utf8Head.
 */
function fitRemotePlatformPrompt(platformPrompt: string, room: number, catalog: Cc5ToolCatalog): string {
  if (Buffer.byteLength(platformPrompt, 'utf8') <= room) return platformPrompt
  const protectState = contextFeature('projectState')
  if (!platformPrompt.includes(PROMPT_SECTION_SEPARATOR) &&
      !(protectState && platformPrompt.startsWith('# PROJECT MEMORY'))) {
    return utf8Head(platformPrompt, room)
  }
  const sections = platformPrompt.split(PROMPT_SECTION_SEPARATOR)
  const tools = contextFeature('toolClaims') ? new Set(Object.values(catalog.clientNameByRemoteName)) : null
  const hasTool = (name: string) =>
    !tools || tools.has(name) || tools.has(`mcp__openclaude-memory__${name}`)
  const compactSkills = compactSkillsHint(hasTool, REMOTE_SKILLS_COMPACT)

  applySectionTrimPass(sections, room, (s) => (s.startsWith('# Skills') ? compactSkills : s))
  applySectionTrimPass(sections, room, (s) => shrinkMemorySection(s))
  applySectionTrimPass(sections, room, (s) => {
    if (!s.startsWith('# PROJECT MEMORY') || !s.includes('## 项目索引')) return s
    const halve = (index: string) =>
      trimSectionIndexBody(index, '## 项目索引', Math.max(256, Math.floor(Buffer.byteLength(index) / 2)))
    return protectState ? mapProjectIndex(s, halve) : halve(s)
  })
  applySectionTrimPass(sections, room, (s) =>
    s.startsWith('# PROJECT INSTRUCTIONS') ? stripSectionAssets(s, hasTool('project_search')) : s,
  )
  applySectionTrimPass(sections, room, (s) => {
    if (s.startsWith('## 多 Agent 协作') || s.startsWith('## 委派可用型号')) return ''
    return s.startsWith('# Platform capabilities') ? stripAgentsDynamic(s) : s
  })
  applySectionTrimPass(sections, room, (s) => dropIndexBodySection(s, protectState))
  applySectionTrimPass(sections, room, (s, excess) => trimSoulSection(s, excess))

  const candidate = joinSections(sections)
  return Buffer.byteLength(candidate, 'utf8') <= room ? candidate : utf8Head(candidate, room)
}

/** The platform prompt (persona, platform, skills, memory) plus the notice, within the node's bound. */
export function cc5RemotePrompt(
  platformPrompt: string,
  catalog: Cc5ToolCatalog,
  cwd: string,
  maxBytes = CC5_PROMPT_MAX_BYTES,
): string {
  const notice = cc5ToolNamingNotice(catalog, cwd)
  const room = maxBytes - Buffer.byteLength(notice) - 2
  requireCatalog(room > 0 && !platformPrompt.includes('\0') && !notice.includes('\0'))
  return `${fitRemotePlatformPrompt(platformPrompt, room, catalog)}\n\n${notice}`
}
