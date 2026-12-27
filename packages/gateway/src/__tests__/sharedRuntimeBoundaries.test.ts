import assert from 'node:assert/strict'
import test from 'node:test'
import * as legacy from '../relayTrace.js'
import * as tracing from '../telemetry/relayBindings.js'
import { identityCompatEnvironment, isProjectSearchEnabled, paths } from '@openclaude/storage'
import * as launch from '@openclaude/storage/launch'
import { paths as basePaths } from '@openclaude/storage/paths'
import { issueParentCallerToken } from '../delegateContext.js'
import { issueParentCallerToken as issue } from '../callerIdentity.js'
import { classifyRunError } from '../errorClassify.js'
import { classifyRunError as classify } from '../execEnv/errorClassify.js'

test('old and narrow entry points keep the same runtime owners', () => {
  assert.deepEqual(Object.keys(legacy).sort(), Object.keys(tracing).sort())
  for (const name of Object.keys(tracing) as (keyof typeof tracing)[]) {
    assert.equal(legacy[name], tracing[name], name)
  }
  assert.equal(identityCompatEnvironment, launch.identityCompatEnvironment)
  assert.equal(isProjectSearchEnabled, launch.isProjectSearchEnabled)
  assert.equal(paths, basePaths)
  assert.equal(issueParentCallerToken, issue)
  assert.equal(classifyRunError, classify)
  assert.deepEqual(launch.identityCompatEnvironment(), { OC_IDENTITY_COMPAT_PROFILE: '' })
})
