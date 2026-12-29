/**
 * Run: npx tsx --test packages/gateway/src/__tests__/antigravityPreamble.test.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

process.env.OPENCLAUDE_HOME ??= mkdtempSync(join(tmpdir(), 'oc-agy-preamble-'))

const { ANTIGRAVITY_PREAMBLE } = await import('../engine/antigravityPlatform.js')

describe('ANTIGRAVITY_PREAMBLE local CLI hints', () => {
  it('documents eager core tools, 600000ms oc_bash ceiling, parallel reads, and no manage_task polling', () => {
    const text = ANTIGRAVITY_PREAMBLE
    assert.match(text, /oc_bash/)
    assert.match(text, /mcp_openclaude-memory_oc_bash/)
    assert.match(text, /mcp_openclaude-memory_oc_grep/)
    assert.match(text, /mcp_openclaude-memory_oc_glob/)
    assert.match(text, /never call bare `oc_bash`\/`oc_grep`\/`oc_glob`/)
    assert.match(text, /600000/)
    assert.match(text, /job_id/)
    assert.match(text, /status=running/)
    assert.equal(text.includes('170000'), false)
    assert.equal(text.includes('180000'), false)
    assert.match(text, /oc_grep/)
    assert.match(text, /oc_glob/)
    assert.match(text, /call_mcp_tool/)
    assert.match(text, /manage_task/)
    assert.match(text, /parallel/i)
    assert.match(text, /brain/)
    assert.match(text, /file:\/\//)
    assert.match(text, /Prefer native `read_file`, `oc_grep`, and `oc_glob` over/)
    assert.match(text, /filter large JSON or log command outputs at the source/)
    assert.equal(text.includes('force_all_tools_eager'), false)
    assert.equal(text.includes('forceAllToolsEager'), false)
    assert.match(text, /Never call `define_subagent`/)
    assert.match(text, /\.agents\/agents\/\*/)
    assert.match(text, /4x quota rate/)
    assert.match(text, /invoke_subagent/)
    assert.match(text, /delegate_task/)
  })

  it('stays within the preamble budget, suppresses native <slash_commands>/schedule noise, and keeps slimmed UI/swarm gates (OCV5-1201)', () => {
    const text = ANTIGRAVITY_PREAMBLE
    const bytes = Buffer.byteLength(text, 'utf8')
    assert.ok(bytes <= 16 * 1024, `expected ANTIGRAVITY_PREAMBLE <= 16 KiB, got ${bytes}`)

    // Native noise suppression: ignore <slash_commands> and prefer MCP reminders over native schedule
    assert.match(text, /<slash_commands>/)
    assert.match(text, /\/compact/)
    assert.match(text, /\/goal/)
    assert.match(text, /create_reminder/)
    assert.match(text, /list_reminders/)
    assert.match(text, /instead of native `schedule`/)

    // Noninteractive UI gate without duplicating # Platform capabilities JSON schema
    assert.match(text, /never call native `ask_question`/)
    assert.match(text, /# Platform capabilities/)
    assert.match(text, /present_task_approval/)
    assert.equal(text.includes('options: Array<{label: string'), false)

    // Slimmed Swarm routing gate + hard boundaries (details delegated to antigravitySwarmDirective.ts)
    assert.match(text, /follow the turn's Swarm directive when active/)
    assert.match(text, /do NOT have `openclaude-memory` MCP tools/)
    assert.match(text, /monitor.*narrator/)
    assert.equal(text.includes('peer-to-peer'), false)
    assert.equal(text.includes('status|models|add|model|kill|title'), false)
    assert.equal(text.includes('<= 1,500'), false)
  })
})
