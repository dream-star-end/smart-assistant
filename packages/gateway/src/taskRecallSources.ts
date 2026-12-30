import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  canEmbedMemoryText, isMemoryExpired, memoryCalendarDate, MEMORY_FILE_RE,
  MemoryDir, parseMemoryAceMeta, parseMemoryFrontmatter, scanMemoryContent,
} from '@openclaude/storage'
import { readTurnContext } from './contextFacade.js'
import { digest, recallPointer } from './contracts/engineRecallTopic.js'
import { memoryRanker } from './engine/astraMemoryRanking.js'
import type { Candidate } from './engine/semanticIndex.js'
import { memoryControls } from './contracts/featurePorts.js'
import type { AgentSession } from './sessionTypes.js'
import type { TaskRanking } from './taskMemoryRanking.js'
import { taskProjectCandidates } from './taskProjectRecall.js'

export type TaskSource = {
  row: Candidate
  facet: ReturnType<TaskRanking['facet']>
  verify(): Promise<boolean>
}

async function coreSources(session: AgentSession, query: string, live: () => boolean): Promise<TaskSource[]> {
  const dir = new MemoryDir(session.agentId)
  const indexStamp = async () => {
    const file = await stat(dir.indexPath(), { bigint: true })
    return `${file.ino}:${file.ctimeNs}`
  }
  const initial = await indexStamp()
  const context = await readTurnContext(session.sessionKey)
  if (!live() || context?.status !== 'ready') return []
  const index = context.sources.find(s => s.kind === 'core-index')?.content
  if (!index) return []
  const rank = memoryRanker(query)
  const files = new Set<string>()
  for (const line of index.split('\n')) {
    const match = recallPointer.exec(line)
    if (match && MEMORY_FILE_RE.test(match[2]!)) files.add(match[2]!)
  }
  const read = async (file: string): Promise<TaskSource | undefined> => {
    if (!live()) return
    const note = await dir.readReadonly(file)
    if (!note || !live() || !scanMemoryContent(note.content).ok || !canEmbedMemoryText(note.content)) return
    const { fm } = parseMemoryFrontmatter(note.content)
    // A cross-project Core note is not a binding for the current project.
    // Only the project reader may nominate project material.
    if (fm.type !== 'user' && fm.type !== 'feedback' && fm.type !== 'reference') return
    if (parseMemoryAceMeta(fm).status === 'superseded' || isMemoryExpired(fm.expires, memoryCalendarDate())) return
    const title = fm.name?.trim()
    const hook = fm.description?.trim()
    if (!title || !hook || !canEmbedMemoryText(title) || !canEmbedMemoryText(hook)) return
    const meta = await stat(join(dir.dirPath(), file), { bigint: true })
    const feedbackVersion = digest(`${note.version}:${meta.ino}:${meta.ctimeNs}`)
    const verify = async () => {
      if (!live() || isMemoryExpired(fm.expires, memoryCalendarDate())) return false
      const fresh = await dir.readReadonly(file)
      if (!fresh || fresh.version !== note.version || await indexStamp().catch(() => '') !== initial || !live()) return false
      if (fm.source !== 'auto') return true
      const origin = await memoryControls().verifiedMemoryOrigin(session.userId, session.agentId, file, fresh.content)
      return live() && origin.sourceSessionVerified === true
    }
    return {
      row: { file, title, hook, rank: rank(title, hook), feedbackVersion },
      facet: fm.type === 'user' ? 'preference' : fm.type === 'feedback' ? 'correction' : 'reference',
      verify,
    }
  }
  const result: TaskSource[] = []
  const keys = [...files]
  for (let n = 0; n < keys.length && live(); n += 12) {
    const page = await Promise.all(keys.slice(n, n + 12).map(file => read(file).catch(() => undefined)))
    for (const source of page) if (source) result.push(source)
  }
  return result
}

/** Both readers see only this submit's live scope. The project path never
 * searches unbound history and the Core path never loads document bodies into
 * the ranking payload. Keep a representation from each lane on a cold cache. */
export async function taskRecallSources(session: AgentSession, query: string, live: () => boolean) {
  const [personal, board] = await Promise.all([
    coreSources(session, query, live).catch(() => []),
    taskProjectCandidates(session.sessionKey, query, live, session).catch(() => []),
  ])
  if (!live()) return []
  const project: TaskSource[] = board.map(entry => ({
    ...entry,
    facet: /故障|修复|回退|踩坑|复盘|排障|教训|incident|regression/iu.test(entry.row.title) ? 'lesson' : 'project',
  }))
  // Equal lexical scores remain interleaved after the ranker's stable sort.
  // Neither lane can fill the entire first embedding batch by index order.
  const merged: TaskSource[] = []
  for (let i = 0; i < Math.max(personal.length, project.length); i++) {
    if (personal[i]) merged.push(personal[i]!)
    if (project[i]) merged.push(project[i]!)
  }
  return merged
}
