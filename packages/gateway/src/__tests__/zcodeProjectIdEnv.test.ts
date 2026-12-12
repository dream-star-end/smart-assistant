/**
 * B6: ZCode platform MCP env carries OPENCLAUDE_PROJECT_ID when projectId is supplied.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
  cleanupZcodePlatformArtifacts,
  createZcodePlatformArtifacts,
} from '../engine/zcodePlatform.js'

describe('ZCode OPENCLAUDE_PROJECT_ID overlay', () => {
  it('writes OPENCLAUDE_PROJECT_ID into openclaude_memory MCP env when projectId is set', () => {
    const artifacts = createZcodePlatformArtifacts({
      agentId: 'test-agent',
      sessionKey: 'test-session',
      gatewayPort: 18789,
      gatewayToken: 'test-gateway-token',
      delegationDepth: 0,
      projectId: 'proj-b6-42',
    })
    try {
      assert.ok(artifacts.platformConfigFile, 'platformConfigFile should be written')
      const parsed = JSON.parse(readFileSync(artifacts.platformConfigFile, 'utf8')) as {
        mcp?: { servers?: { openclaude_memory?: { env?: Record<string, string> } } }
      }
      assert.equal(
        parsed.mcp?.servers?.openclaude_memory?.env?.OPENCLAUDE_PROJECT_ID,
        'proj-b6-42',
      )
    } finally {
      cleanupZcodePlatformArtifacts(artifacts)
    }
  })

  it('omits OPENCLAUDE_PROJECT_ID when projectId is not provided', () => {
    const artifacts = createZcodePlatformArtifacts({
      agentId: 'test-agent',
      sessionKey: 'test-session',
      gatewayPort: 18789,
      gatewayToken: 'test-gateway-token',
      delegationDepth: 0,
    })
    try {
      assert.ok(artifacts.platformConfigFile, 'platformConfigFile should be written')
      const parsed = JSON.parse(readFileSync(artifacts.platformConfigFile, 'utf8')) as {
        mcp?: { servers?: { openclaude_memory?: { env?: Record<string, string> } } }
      }
      assert.equal(
        'OPENCLAUDE_PROJECT_ID' in (parsed.mcp?.servers?.openclaude_memory?.env ?? {}),
        false,
      )
    } finally {
      cleanupZcodePlatformArtifacts(artifacts)
    }
  })
})
