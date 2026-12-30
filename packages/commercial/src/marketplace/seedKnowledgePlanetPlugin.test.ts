import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { classifyKnowledgePlanetDeployDecision } from './seedKnowledgePlanetPlugin.js'

const SOURCE_HASH = 'a'.repeat(64)
const SOURCE_EXEC_HASH = 'b'.repeat(64)

describe('unattended Knowledge Planet deploy decision', () => {
  const compiled = {
    compiledVersion: '1.5.3',
    compiledArtifactHash: SOURCE_HASH,
    compiledExecHash: SOURCE_EXEC_HASH,
  }

  test('active listing with exact version/artifact/exec and no handoff is a zero-write no-op', () => {
    assert.equal(
      classifyKnowledgePlanetDeployDecision({
        listingState: 'active',
        listingVersion: '1.5.3',
        listingArtifactHash: SOURCE_HASH,
        listingExecHash: SOURCE_EXEC_HASH,
        approvedForDeploy: true,
        handoffPresent: false,
        ...compiled,
      }),
      'noop',
    )
  })

  test('present handoff always promotes even when active pin already matches', () => {
    assert.equal(
      classifyKnowledgePlanetDeployDecision({
        listingState: 'active',
        listingVersion: '1.5.3',
        listingArtifactHash: SOURCE_HASH,
        listingExecHash: SOURCE_EXEC_HASH,
        approvedForDeploy: true,
        handoffPresent: true,
        ...compiled,
      }),
      'promote',
    )
  })

  test('unlisted leftover with deploy approval promotes to reopen gate instead of no-op', () => {
    assert.equal(
      classifyKnowledgePlanetDeployDecision({
        listingState: 'unlisted',
        listingVersion: '1.5.3',
        listingArtifactHash: SOURCE_HASH,
        listingExecHash: SOURCE_EXEC_HASH,
        approvedForDeploy: true,
        handoffPresent: false,
        ...compiled,
      }),
      'promote',
    )
  })

  test('unapproved pin drift is rejected for unattended promote', () => {
    assert.equal(
      classifyKnowledgePlanetDeployDecision({
        listingState: 'active',
        listingVersion: '1.5.2',
        listingArtifactHash: 'c'.repeat(64),
        listingExecHash: 'd'.repeat(64),
        approvedForDeploy: false,
        handoffPresent: false,
        ...compiled,
      }),
      'unverified',
    )
  })

  test('active pin match without verified deploy approval is not a no-op', () => {
    assert.equal(
      classifyKnowledgePlanetDeployDecision({
        listingState: 'active',
        listingVersion: '1.5.3',
        listingArtifactHash: SOURCE_HASH,
        listingExecHash: SOURCE_EXEC_HASH,
        approvedForDeploy: false,
        handoffPresent: false,
        ...compiled,
      }),
      'unverified',
    )
  })
})
