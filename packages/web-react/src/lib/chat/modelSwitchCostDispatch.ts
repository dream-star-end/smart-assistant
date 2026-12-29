import {
  authorizeQueuedModelSwitch as authorizeInCore,
  type QueueCostDeps,
} from '@openclaude/client-core/chat/socketCore/modelSwitchCostDispatch'
import { ApiError, apiErrorMessage } from '../api'
import type { OfflineItem } from './socket'
import type { AuthorizeSwitchLike } from './socket/types'

export {
  commitAuthorizedModelSwitchDispatch,
  MODEL_SWITCH_CANCELLED_MESSAGE,
} from '@openclaude/client-core/chat/socketCore/modelSwitchCostDispatch'

/** Keep the browser API error boundary; queue ownership and settlement live in client-core. */
export function authorizeQueuedModelSwitch(
  item: OfflineItem,
  authorize: AuthorizeSwitchLike,
  deps: Omit<QueueCostDeps, 'refusalCode' | 'formatError'>,
): Promise<boolean> {
  return authorizeInCore(item, authorize, {
    ...deps,
    refusalCode: error => error instanceof ApiError && error.status < 500 ? error.code : undefined,
    formatError: apiErrorMessage,
  })
}
