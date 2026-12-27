export { RESEARCH_WORKSPACE_FLAG, isResearchWorkspaceEnabled } from '../configRegistry/experienceSettings.js'

/** GET /api/me/research/library?projectId= — flag 关时忽略参数。 */
export function libraryListProjectIdFromUrl(
  url: string | undefined,
  workspaceEnabled: boolean,
): string | undefined {
  if (!workspaceEnabled) return undefined
  try {
    const id = new URL(url ?? '/', 'http://x').searchParams.get('projectId')?.trim()
    return id || undefined
  } catch {
    return undefined
  }
}
