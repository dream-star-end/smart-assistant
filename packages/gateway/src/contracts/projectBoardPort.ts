import type { ProjectMemoryLedger } from '@openclaude/storage'
import { resolveGatewayPort } from '../gatewayTypes.js'

/** Project storage uses the same live SQLite board even when the taskboard UI
 * is disabled. Consumers cannot select a database or acquire a general DAO. */
export type ProjectBoardPort = Readonly<{
  openProjectMemory(): Promise<ProjectMemoryLedger>
  recordRunSnapshot(runId: string, snapshot: {
    contextSnapshotId: string
    contextSha256: string
    contextVersion: number
  }): void
}>

export const projectBoard = () => resolveGatewayPort<ProjectBoardPort>('projectBoard')
