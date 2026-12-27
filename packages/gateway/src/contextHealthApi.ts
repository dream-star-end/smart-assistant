// Preserve the standalone API for direct consumers without a Gateway instance.
export type { ContextHealthApiDeps } from './context/controlPlane.js'
import * as storage from '@openclaude/storage'
import { bindContextHealthApi } from './context/controlPlane.js'

export const {
  handleAgentContextHealth,
  handleAgentMemoryFilesBatchDelete,
  handleAgentContextHygieneRun,
  handleAgentContextHygieneHistory,
  handleAgentMemoryArchive,
  handleAgentMemoryArchiveRestore,
  handleSkillsArchiveList,
  handleSkillArchiveItem,
  handleSkillsArchiveRestore,
} = bindContextHealthApi(storage)
