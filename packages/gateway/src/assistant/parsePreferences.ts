import type { AssistantNotifyPolicy, AssistantPreferencesPatch } from '@openclaude/protocol'
import { AssistantError, type Body } from './operations.js'

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const VALID_NOTIFY_POLICIES = new Set<AssistantNotifyPolicy>(['immediate', 'quiet_pill', 'digest'])

export function parsePreferencesPatch(body: Body): AssistantPreferencesPatch {
  const patch: Record<string, unknown> = {}
  if (body.defaultNotifyPolicy !== undefined) {
    if (
      typeof body.defaultNotifyPolicy !== 'string' ||
      !VALID_NOTIFY_POLICIES.has(body.defaultNotifyPolicy as AssistantNotifyPolicy)
    ) {
      throw new AssistantError(400, 'INVALID_defaultNotifyPolicy')
    }
    patch.defaultNotifyPolicy = body.defaultNotifyPolicy
  }
  if (body.quietHoursEnabled !== undefined) {
    if (typeof body.quietHoursEnabled !== 'boolean') throw new AssistantError(400, 'INVALID_quietHoursEnabled')
    patch.quietHoursEnabled = body.quietHoursEnabled
  }
  if (body.quietHoursStart !== undefined) {
    if (typeof body.quietHoursStart !== 'string' || !HHMM_RE.test(body.quietHoursStart.trim())) {
      throw new AssistantError(400, 'INVALID_quietHoursStart')
    }
    patch.quietHoursStart = body.quietHoursStart.trim()
  }
  if (body.quietHoursEnd !== undefined) {
    if (typeof body.quietHoursEnd !== 'string' || !HHMM_RE.test(body.quietHoursEnd.trim())) {
      throw new AssistantError(400, 'INVALID_quietHoursEnd')
    }
    patch.quietHoursEnd = body.quietHoursEnd.trim()
  }
  if (body.timezoneOffsetMinutes !== undefined) {
    const tz = body.timezoneOffsetMinutes
    if (typeof tz !== 'number' || !Number.isInteger(tz) || tz < -720 || tz > 840) {
      throw new AssistantError(400, 'INVALID_timezoneOffsetMinutes')
    }
    patch.timezoneOffsetMinutes = tz
  }
  if (body.budgetNoticeEnabled !== undefined) {
    if (typeof body.budgetNoticeEnabled !== 'boolean') throw new AssistantError(400, 'INVALID_budgetNoticeEnabled')
    patch.budgetNoticeEnabled = body.budgetNoticeEnabled
  }
  if (body.sessionCoordinationEnabled !== undefined) {
    if (typeof body.sessionCoordinationEnabled !== 'boolean') {
      throw new AssistantError(400, 'INVALID_sessionCoordinationEnabled')
    }
    patch.sessionCoordinationEnabled = body.sessionCoordinationEnabled
  }
  if (body.chatAppsSyncEnabled !== undefined) {
    if (typeof body.chatAppsSyncEnabled !== 'boolean') {
      throw new AssistantError(400, 'INVALID_chatAppsSyncEnabled')
    }
    patch.chatAppsSyncEnabled = body.chatAppsSyncEnabled
  }
  if (body.adaptiveRoutingEnabled !== undefined) {
    if (typeof body.adaptiveRoutingEnabled !== 'boolean') {
      throw new AssistantError(400, 'INVALID_adaptiveRoutingEnabled')
    }
    patch.adaptiveRoutingEnabled = body.adaptiveRoutingEnabled
  }
  if (body.desktopNotificationsEnabled !== undefined) {
    if (typeof body.desktopNotificationsEnabled !== 'boolean') {
      throw new AssistantError(400, 'INVALID_desktopNotificationsEnabled')
    }
    patch.desktopNotificationsEnabled = body.desktopNotificationsEnabled
  }
  return patch as AssistantPreferencesPatch
}
