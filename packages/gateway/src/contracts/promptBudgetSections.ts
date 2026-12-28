/**
 * PROJECT_MEMORY is rules + optional index + optional read-only state. The index
 * renderer emits a flat list: a new heading always belongs to protected content.
 * Keep the same boundary for both budget passes, including the remote re-fit.
 */
export function mapProjectIndex(content: string, fit: (index: string) => string): string {
  const heading = /^## 项目索引[ \t]*\r?$/m.exec(content)
  if (!heading) return content
  const start = heading.index
  const body = start + heading[0].length
  const next = content.slice(body).search(/^ {0,3}#{1,6}[ \t]/m)
  const end = next < 0 ? content.length : body + next
  const index = content.slice(start, end).trimEnd()
  const replacement = fit(index)
  if (replacement === index) return content
  return [content.slice(0, start).trimEnd(), replacement, content.slice(end)]
    .filter(Boolean)
    .join('\n\n')
}

/** Never turn a partial or absent registration into an executable two-tool recipe. */
export function compactSkillsHint(has: (name: string) => boolean, full: string): string {
  const search = has('skill_search')
  const view = has('skill_view')
  if (search && view) return full
  const hint = search
    ? '可用 `skill_search` 查找相关技能。'
    : view
      ? '已知技能名时可用 `skill_view` 加载。'
      : '以本轮实际可用工具为准。'
  return `# Skills\n\n技能摘要已折叠。${hint}`
}
