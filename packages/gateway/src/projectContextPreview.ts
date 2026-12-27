import type { ProjectInspectionPort } from './contracts/featurePorts.js'
import { registerGatewayPort } from './gatewayTypes.js'
/**
 * Dry-run project context preview. Uses the same prompt builder and budgets
 * as a live run, but never returns SOUL/USER/secrets or the full prompt.
 */
import {
  classifySlot,
  isProjectContextEnabled,
  loadProjectContext,
  REDACTED_SLOT_NAMES,
} from '@openclaude/storage'
import { projectBoard } from './contracts/projectBoardPort.js'

export const PREVIEW_DISCLAIMER =
  '仅审计：slot 元数据与安全截断预览。不可逐字重放，动态事实须 live 核验。'

export interface ProjectContextPreviewSlot {
  name: string
  bytes: number
  sha256: string
  volatile: boolean
  redacted: boolean
  preview: string | null
}

/** An inspector never needs the rendered prompt, slot content, or generation options. */
type ReadSlotMetadata = (input: { agentId: string; projectId: string }) =>
  Promise<readonly Pick<ProjectContextPreviewSlot, 'name' | 'bytes' | 'sha256'>[]>

export function createProjectPreview(readSlots: ReadSlotMetadata) {
  return (opts: { boardProjectId: string; agentId?: string }) => previewProjectContext(readSlots, opts)
}

async function previewProjectContext(readSlots: ReadSlotMetadata, opts: {
  boardProjectId: string
  agentId?: string
}): Promise<{
  enabled: boolean
  version: number
  slots: ProjectContextPreviewSlot[]
  disclaimer: string
} | { enabled: false }> {
  if (!isProjectContextEnabled()) return { enabled: false }
  const ctx = await loadProjectContext(opts.boardProjectId)
  const applied = await readSlots({
    agentId: opts.agentId ?? 'main',
    projectId: opts.boardProjectId,
  })
  const slots: ProjectContextPreviewSlot[] = applied.map((s) => {
    const { volatile, redacted } = classifySlot(s.name)
    const hide = redacted || REDACTED_SLOT_NAMES.has(s.name)
    return {
      name: s.name,
      bytes: s.bytes,
      sha256: s.sha256,
      volatile,
      redacted: hide,
      preview: hide ? null : `${s.name} (${s.bytes} bytes)`,
    }
  })
  return {
    enabled: true,
    version: ctx.version,
    slots,
    disclaimer: PREVIEW_DISCLAIMER,
  }
}

export async function summarizeProjectContext(
  boardProjectId: string,
  db?: import('./taskboard/db/index.js').TaskboardDb,
): Promise<Record<string, unknown>> {
  const snap = await loadProjectContext(boardProjectId)
  let official = 0
  let candidates = 0
  try {
    const ledger = await projectBoard().openProjectMemory(db)
    official = ledger.listOfficial(boardProjectId).length
    candidates = ledger.listCandidates(boardProjectId, ['pending', 'conflict']).length
  } catch {
    // No ledger is a valid read-only preview. Keep file-backed context.
    official = 0
    candidates = 0
  }
  let project = null
  try {
    project = projectBoard().readProject(boardProjectId, db)
  } catch {
    project = null
  }
  return {
    project: project
      ? { id: project.id, key: project.key, name: project.name, contextVersion: project.contextVersion }
      : { id: boardProjectId },
    workspaceSpec: project?.workspaceSpec ?? null,
    version: snap.version,
    instructions: snap.instructions,
    skillOverlay: snap.skillOverlay,
    promotion: snap.meta.promotion,
    memory: { official, candidates },
    replay: 'audit_only_not_bit_identical',
    disclaimer: PREVIEW_DISCLAIMER,
  }
}

export function installProjectInspection(readSlots: ReadSlotMetadata): void {
  registerGatewayPort<ProjectInspectionPort>('projectInspection', Object.freeze({
    previewProjectContext: createProjectPreview(readSlots),
    summarizeProjectContext,
    runtime: () => import('./projectContextRuntime.js'),
  }))
}
