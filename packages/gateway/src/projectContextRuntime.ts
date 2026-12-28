/** Session/board turn entry. Unlike prompt reuse, a normal turn must
 * revalidate its binding, even when the previous answer was unbound. */
import * as storage from '@openclaude/storage'
import { bindProjectReader } from './context/projectResolution.js'
import {
  writeSelectedProjectRun,
  type LaunchRunTarget,
  type SelectedProjectPrompt,
} from './context/projectSnapshot.js'
import { runtimeConfigClient } from './runtimeConfigClient.js'

export { PROJECT_CONTEXT_PATH } from '@openclaude/protocol'
export {
  SPAWN_REUSE_TURN_READ_MS,
  _resetProjectContextCacheForTest,
  projectPromptDb,
  type ProjectContextUnavailableReason,
  type ResolveTurnProjectContextOpts,
  type ResolvedTurnProjectContext,
} from './context/projectResolution.js'

export const { resolveTurnProjectContext, isProjectContextRuntimeEnabled } =
  bindProjectReader(storage, runtimeConfigClient)
export type { LaunchRunTarget }
export function recordProjectRunContext(target: LaunchRunTarget, prompt: SelectedProjectPrompt) {
  return writeSelectedProjectRun(storage, target, prompt)
}
