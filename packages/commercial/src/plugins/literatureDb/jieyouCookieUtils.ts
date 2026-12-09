/**
 * Pure cookie helper shared by `httpExecutor.ts` and `jieyouLoginSession.ts`.
 * Extracted to eliminate the value-import cycle between those two modules (OCV5-1152).
 */

import type { JieyouAccountState } from './accountState.js'

export function hasJieyouMemberAuthCookies(state: JieyouAccountState): boolean {
  const names = new Set(state.cookies.map((c) => c.name))
  let hasUserId = false
  let hasAuth = false
  for (const name of names) {
    if (name.endsWith('mluserid')) hasUserId = true
    if (name.endsWith('mlauth')) hasAuth = true
  }
  return hasUserId && hasAuth
}
