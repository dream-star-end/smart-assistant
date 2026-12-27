import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseByteRange } from '@openclaude/gateway/http-range'
import {
  CONTAINER_PAGE_TOKEN_PREFIX,
  INTERNAL_OFFICE_PREVIEW_PATH,
  INTERNAL_SWARM_COMMAND_PATH,
  INTERNAL_SWARM_USER_ID_HEADER,
  SESSION_BG_COMMAND_ID_RE,
  SWARM_COMMAND_ROUTE_RE,
} from '@openclaude/gateway/container-routes'
import { isOutpaintAspect } from '@openclaude/gateway/image-edit'
import { parseByteRange as originalRange } from '../httpRange.js'
import { isOutpaintAspect as originalAspect } from '../imageEdit.js'
import { parseCronContinuation } from '../contracts/cronContinuation.js'
import { laneForCallback } from '../contracts/callbackPolicy.js'
import { laneForCallback as originalLane } from '../jobTerminal.js'
import { parsePermissionLookupQuery } from '../contracts/permissionProjection.js'
import { _permissionRequestExpiresAt, GATEWAY_PENDING_PERMISSION_TTL_MS } from '../contracts/permissionPrompt.js'
import { _permissionRequestExpiresAt as originalExpiry } from '../pendingPermissionSnapshot.js'
import { resolveOpenedPath, isPathWithinRoot } from '../files/pathAccess.js'
import { resolveOpenedPath as originalOpen } from '../openedPath.js'
import { _inheritOutboundRouting } from '../contracts/turnPresentation.js'
import { _inheritOutboundRouting as originalRouting } from '../turnFrames.js'
import {
  advisorNeedsProfileProof, delegateUsagePolicy, isBilledDelegateMasterAdmittedEngine, isRemoteDelegateEngine,
} from '../engine/engineDelegateCapabilities.js'
import { requiresNativeCodex } from '../engine/providerPin.js'

test('gateway and master use identical range and image contracts without importing route handlers', () => {
  assert.equal(parseByteRange, originalRange)
  assert.equal(isOutpaintAspect, originalAspect)
  assert.equal(parseByteRange('bytes=2-1', 9), null)
  assert.deepEqual(parseByteRange('bytes=-2', 9), { start: 7, end: 8 })
  assert.equal(isOutpaintAspect('16:9'), true)
  assert.equal(isOutpaintAspect('16:0'), false)
})

test('relay paths and grammar stay distinct from the public swarm endpoint', () => {
  assert.equal(INTERNAL_SWARM_USER_ID_HEADER, 'x-openclaude-user-id')
  assert.equal(INTERNAL_OFFICE_PREVIEW_PATH, '/internal/office-preview')
  assert.equal(CONTAINER_PAGE_TOKEN_PREFIX, 'cph:')
  assert.equal(SWARM_COMMAND_ROUTE_RE.test(INTERNAL_SWARM_COMMAND_PATH), false)
  assert.equal(SWARM_COMMAND_ROUTE_RE.test('/api/sessions/s1/swarm/command'), true)
  assert.equal(SWARM_COMMAND_ROUTE_RE.test('/api/sessions/s1/swarm/command/extra'), false)
  assert.equal(SESSION_BG_COMMAND_ID_RE.test('1-ocb_2'), true)
  assert.equal(SESSION_BG_COMMAND_ID_RE.test('../1-ocb_2'), false)
})

test('caller-selected permission ids stay ordered and deduplicated across the compatibility API', () => {
  assert.equal(originalExpiry, _permissionRequestExpiresAt)
  assert.equal(_permissionRequestExpiresAt(false, 20), GATEWAY_PENDING_PERMISSION_TTL_MS + 20)
  const ids = Array.from({ length: 18 }, (_, i) => String(i))
  assert.deepEqual(parsePermissionLookupQuery(` 0,,0,${ids.join(',')}`), ids.slice(0, 16))
})

test('cron origin delivery is never classified as a normal child reply', () => {
  assert.equal(laneForCallback, originalLane)
  assert.equal(laneForCallback('cron-origin-inject', undefined), 'resume-inject')
  assert.equal(laneForCallback('none', undefined), 'skipped_silent')
  assert.equal(parseCronContinuation({}), undefined)
  assert.deepEqual(parseCronContinuation({ output: 'legacy reply' }), { resumeText: 'legacy reply' })
  assert.equal(_inheritOutboundRouting, originalRouting)
})

test('the public file and preview APIs retain the same descriptor and containment semantics', () => {
  assert.equal(resolveOpenedPath, originalOpen)
  assert.equal(isPathWithinRoot('/work/project2/file', '/work/project', 'linux'), false)
  assert.equal(isPathWithinRoot('/work/project/file', '/work/project', 'linux'), true)
  assert.throws(() => resolveOpenedPath(5, 'leaf', 'win32', {
    lstatSync: () => ({ isSymbolicLink: () => true }),
    realpathSync: () => assert.fail('must fail before resolving the leaf'),
  }), /reparse point refused/)
})

test('remote eligibility, profile proof and master billing are separate decisions', () => {
  const ids = ['ccb', 'codex', 'grok', 'antigravity', 'cursor', 'unknown']
  assert.deepEqual(ids.filter(isRemoteDelegateEngine), ['ccb', 'codex', 'antigravity'])
  assert.deepEqual(ids.filter(isBilledDelegateMasterAdmittedEngine), ['codex', 'grok', 'antigravity'])
  assert.deepEqual(ids.filter(advisorNeedsProfileProof), ['ccb'])
  assert.deepEqual(ids.filter(delegateUsagePolicy.isCodexAuthorityEngine), ['codex'])
  assert.equal(delegateUsagePolicy.resolveBillingGoalUsageEngine('cursor'), 'cursor')
  assert.equal(delegateUsagePolicy.resolveFinalGoalUsageEngine('cursor'), 'ccb')
  assert.equal(delegateUsagePolicy.resolveFinalGoalUsageEngine(), 'ccb')
  assert.equal(requiresNativeCodex('codex-native'), true)
  for (const provider of ['codex', 'codex-native ', '', undefined]) assert.equal(requiresNativeCodex(provider), false)
})
