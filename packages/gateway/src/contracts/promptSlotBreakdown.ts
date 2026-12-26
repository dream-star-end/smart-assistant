export interface PromptSlotBreakdown {
  systemBytes: number
  memoryBytes: number
  skillsBytes: number
  projectBytes: number
}

/** OCV5-840: Aggregate applied prompt slot bytes into context-pressure breakdown categories. */
export function summarizePromptSlotBreakdown(
  applied: readonly { name: string; bytes: number }[],
): PromptSlotBreakdown {
  let systemBytes = 0
  let memoryBytes = 0
  let skillsBytes = 0
  let projectBytes = 0
  for (const slot of applied) {
    const bytes = Number.isFinite(slot.bytes) && slot.bytes > 0 ? slot.bytes : 0
    if (slot.name === 'MEMORY' || slot.name === 'MEMORY_INDEX') {
      memoryBytes += bytes
    } else if (slot.name === 'SKILLS' || slot.name === 'SKILLS_LITERATURE') {
      skillsBytes += bytes
    } else if (slot.name === 'PROJECT' || slot.name === 'PROJECT_MEMORY') {
      projectBytes += bytes
    } else {
      systemBytes += bytes
    }
  }
  return { systemBytes, memoryBytes, skillsBytes, projectBytes }
}
