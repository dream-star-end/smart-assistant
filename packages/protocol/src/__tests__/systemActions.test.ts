import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isSystemActionRefreshCategory,
  parseSystemActionReference,
  SYSTEM_ACTION_REFRESH_CATEGORIES,
  SYSTEM_ACTION_RISK_TIERS,
  type SystemActionPreview,
  type SystemActionResult,
} from '../systemActions.js'
const id = 'b5be0795-e604-45ee-bd8b-a519324b5cf4'
test('risk tier vocabulary is closed and optional on SystemActionPreview', () => {
  assert.deepEqual(SYSTEM_ACTION_RISK_TIERS, ['low', 'medium', 'high'])
  const preview: SystemActionPreview = {
    title: 't', description: 'd', scope: 's', before: [], after: [], consequences: [],
    price: { kind: 'none', label: 'free' }, destructive: false, riskTier: 'low',
  }
  assert.equal(preview.riskTier, 'low')
})
test('refresh categories vocabulary is closed and optional on SystemActionResult', () => {
  assert.deepEqual(SYSTEM_ACTION_REFRESH_CATEGORIES, [
    'preferences', 'notifications', 'session_metadata', 'session_list',
    'projects', 'project_assets', 'plugins', 'devapi', 'org', 'skills', 'admin',
  ])
  for (const cat of SYSTEM_ACTION_REFRESH_CATEGORIES) {
    assert.equal(isSystemActionRefreshCategory(cat), true)
  }
  for (const invalid of ['', 'unknown', 'PREFERENCES', null, undefined, 42]) {
    assert.equal(isSystemActionRefreshCategory(invalid), false)
  }
  const result: SystemActionResult = {
    summary: 'ok',
    completion: 'done',
    refreshCategories: ['preferences', 'plugins'],
  }
  assert.deepEqual(result.refreshCategories, ['preferences', 'plugins'])
})
test('privileged action references accept only complete, exact JSON and an opaque id', () => {
  assert.deepEqual(parseSystemActionReference(JSON.stringify({ type: 'system_action', proposalId: id })), { type: 'system_action', proposalId: id })
  for (const value of [
    `{"type":"system_action","proposalId":"${id}",}`,
    `{type:"system_action",proposalId:"${id}"}`,
    JSON.stringify({ type: 'system_action', proposalId: id, url: '/api/me/preferences' }),
    JSON.stringify({ type: 'system_action', proposalId: id, args: { theme: 'dark' } }),
    JSON.stringify({ type: 'system_action', proposalId: 'javascript:alert(1)' }),
    JSON.stringify([{ type: 'system_action', proposalId: id }]),
    JSON.stringify({ type: 'tabs', block: { type: 'system_action', proposalId: id } }),
  ]) assert.equal(parseSystemActionReference(value), null, value)
  assert.equal(parseSystemActionReference(JSON.stringify({ type: 'system_action', proposalId: id }), false), null)
})
