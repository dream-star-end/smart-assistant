import type { ProjectMemoryLedger } from '@openclaude/storage'
import type { Project } from '../taskboard/domain.js'
import type { TaskboardDb } from '../taskboard/db/schema.js'

type ProjectRead = Pick<Project, 'id' | 'key' | 'name' | 'contextVersion' | 'workspaceSpec' | 'workspace'>
import { resolveGatewayPort } from '../gatewayTypes.js'

/** Project storage uses the same live SQLite board even when the taskboard UI
 * is disabled. An inspection may already own a live transaction. Neither
 * normal reads nor snapshots hand out a general DAO. */
export type ProjectBoardPort = Readonly<{
  readProject(id: string, existing?: TaskboardDb): ProjectRead | null
  openProjectMemory(existing?: TaskboardDb): Promise<ProjectMemoryLedger>
  recordRunSnapshot(runId: string, snapshot: {
    contextSnapshotId: string
    contextSha256: string
    contextVersion: number
  }): void
}>

export const projectBoard = () => resolveGatewayPort<ProjectBoardPort>('projectBoard')
