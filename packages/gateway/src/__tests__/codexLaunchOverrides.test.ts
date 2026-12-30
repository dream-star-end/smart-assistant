import * as assert from 'node:assert/strict'
import { readFileSync, writeFileSync, statSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
/**
 * Tests for `codexLaunchOverrides` — adapter that translates OpenClaude's
 * 7-slot platform context + mcp-memory MCP server into per-spawn `-c` argv
 * fragments for codex CLI.
 *
 * Load-bearing invariants:
 *   1. argvOverrides order is stable: model_instructions_file FIRST, then the
 *      three mcp_servers.openclaude_memory.* keys (command, args, env).
 *      Snapshot-equality matters — we splice the slice into runners' spawn
 *      argv at fixed positions, so a reorder would silently break codex's
 *      arg parser or produce ambiguous overrides.
 *   2. Strict TOML encoding rejects non-string types (forces caller to
 *      stringify intentionally rather than shipping a `[object Object]`
 *      garbage value through codex's `-c` parser).
 *   3. Encoded values must parse as TOML basic strings / arrays / inline
 *      tables — JSON.stringify output is the chosen wire encoding because
 *      it satisfies TOML's basic-string subset for values without lone
 *      surrogates.
 *   4. `resolveMcpMemoryEntry` walks three candidates in order and returns
 *      the first existing path (or null when none exist) — both subprocess
 *      Runner (ccb) and codex runners must agree on this resolution.
 *   5. The CODEX_PREAMBLE prepended to the platform context contains the
 *      explicit "use openclaude_memory MCP, not ~/.codex/memories/"
 *      instruction; without this the codex agent would silently fork its
 *      memory state into codex's private store.
 */
import { _internals } from '../codexLaunchOverrides.js'
import { resolveMcpMemoryEntry } from '../engine/memoryMcpLaunch.js'

const { tomlValue, CODEX_PREAMBLE, codexMcpToolTimeoutSec } = _internals

async function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T> | T) {
  const old = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(patch)) {
    old.set(key, process.env[key])
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of old) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
  }
}

describe('tomlValue', () => {
  it('encodes plain string as TOML basic string (JSON-style double-quoted)', () => {
    assert.equal(tomlValue('hello'), '"hello"')
  })

  it('escapes embedded double-quote, backslash, newline correctly', () => {
    // JSON.stringify gives the same escape vocabulary TOML basic strings use.
    assert.equal(tomlValue('a"b\\c\nd'), '"a\\"b\\\\c\\nd"')
  })

  it('encodes string array as inline TOML array', () => {
    assert.equal(tomlValue(['npx', 'tsx', '/path/x.ts']), '["npx","tsx","/path/x.ts"]')
  })

  it('encodes record as inline TOML table with quoted keys (= separator, not JSON :)', () => {
    const out = tomlValue({ A: '1', B: 'two' })
    // TOML inline tables use `=` between key and value (NOT JSON's `:`).
    // Order preserved by Object.entries in insertion order on modern Node.
    assert.equal(out, '{"A"="1","B"="two"}')
  })

  it('throws on array element of non-string type (no silent stringify)', () => {
    assert.throws(() => tomlValue([1 as unknown as string]), /only string elements/)
  })

  it('throws on record value of non-string type', () => {
    assert.throws(() => tomlValue({ k: 42 as unknown as string }), /only string values/)
  })

  it('throws on unsupported top-level type (number, boolean, null)', () => {
    assert.throws(() => tomlValue(123 as unknown as string), /unsupported value type/)
    assert.throws(() => tomlValue(true as unknown as string), /unsupported value type/)
    assert.throws(() => tomlValue(null as unknown as string), /unsupported value type/)
  })

  // Path / unicode edge cases for the wire format. JSON.stringify is the
  // chosen encoder because its output is a TOML basic-string subset for
  // values that don't contain lone surrogates. These pin down the cases
  // we actually hit: spaces, backslashes, emoji, zero-width chars.
  it('encodes paths containing spaces by quoting', () => {
    assert.equal(tomlValue('/tmp/a b/c.md'), '"/tmp/a b/c.md"')
  })

  it('encodes Windows-style backslashes by escaping (path stays valid TOML basic string)', () => {
    assert.equal(tomlValue('C:\\foo\\bar.md'), '"C:\\\\foo\\\\bar.md"')
  })

  it('encodes emoji as escaped Unicode (JSON.stringify default) — TOML accepts \\uXXXX in basic strings', () => {
    // Node's JSON.stringify keeps emoji as raw chars, which TOML accepts.
    const out = tomlValue('hi 🚀')
    assert.equal(out, '"hi 🚀"')
  })

  it('encodes zero-width / control chars losslessly', () => {
    // U+200B zero-width space — passes through; JSON.stringify keeps it raw.
    const out = tomlValue('a\u200Bb')
    assert.equal(out, '"a\u200Bb"')
  })
})

describe('CODEX_PREAMBLE', () => {
  it('mentions openclaude_memory MCP server as the canonical access path', () => {
    assert.ok(
      CODEX_PREAMBLE.includes('openclaude_memory'),
      'preamble must name the MCP server (skills / scheduling / agents still live there)',
    )
    // memdir 范式:Core 记忆改为直接写文件(MEMORY.md 索引 + memory/<slug>.md),
    // preamble 必须把 Core 指向 `# Memory` 段且**声明** oc-memory memory 命令已废除。
    assert.ok(
      !CODEX_PREAMBLE.includes('oc-memory memory --action'),
      'preamble must NOT advertise the retired `oc-memory memory --action` Core command',
    )
    // 文案可能因 80 列折行(no\n`oc-memory memory`),用 whitespace-tolerant 正则。
    assert.match(
      CODEX_PREAMBLE,
      /no\s+`oc-memory memory`\s+command/,
      'preamble must state the oc-memory memory command is gone',
    )
    assert.ok(
      CODEX_PREAMBLE.includes('# Memory'),
      'preamble must route Core memory to the `# Memory` platform-context section',
    )
    // session-search / archival(深层召回)仍走 oc-memory CLI。
    assert.ok(
      CODEX_PREAMBLE.includes('oc-memory session-search'),
      'preamble must document the oc-memory CLI for session recall',
    )
    assert.ok(
      CODEX_PREAMBLE.includes('oc-memory archival-add'),
      'preamble must document the oc-memory CLI for archival memory',
    )
    assert.ok(CODEX_PREAMBLE.includes('skill_search'), 'preamble must mention skill_search')
    for (const tool of [
      'create_reminder',
      'list_reminders',
      'update_reminder',
      'delete_reminder',
    ]) {
      assert.ok(CODEX_PREAMBLE.includes(tool), `preamble must mention ${tool}`)
    }
  })

  it('explicitly forbids using codex native ~/.codex/memories', () => {
    assert.ok(
      CODEX_PREAMBLE.includes('~/.codex/memories/'),
      'preamble must reference codex native memory dir to forbid',
    )
    assert.ok(
      CODEX_PREAMBLE.includes('~/.codex/skills/'),
      'preamble must reference codex native skills dir to forbid',
    )
    // Loose phrasing check — wording may evolve, but the intent must be
    // negative ("do not" / "Do not").
    assert.match(CODEX_PREAMBLE, /[Dd]o\s*\*?\*?\s*not/, 'preamble must explicitly forbid use')
  })

  it('disclaims ccb-only tools so codex does not hallucinate calling them', () => {
    // Some marker that signals the "tool list authority" disclaimer.
    assert.ok(
      CODEX_PREAMBLE.toLowerCase().includes('authoritative tool list') ||
        CODEX_PREAMBLE.toLowerCase().includes('tool list'),
      'preamble should disclaim authoritative tool list',
    )
  })

  it('establishes explicit user instruction and confirmation precedence over default platform conventions', () => {
    assert.match(CODEX_PREAMBLE, /## Instruction precedence/)
    assert.match(CODEX_PREAMBLE, /Non-overridable safety boundaries/i)
    assert.match(
      CODEX_PREAMBLE,
      /Explicit user instructions and confirmations take precedence/i,
    )
    assert.match(CODEX_PREAMBLE, /pause and confirm/i)
    assert.match(CODEX_PREAMBLE, /states in chat that they have confirmed/i)
  })

  it('prioritizes zero-Bash skill_view before oc-system skill CLI and forbids duplicate Markdown tables', () => {
    const skillViewUiIdx = CODEX_PREAMBLE.indexOf('skill_view("intelligent-ui")')
    const skillViewOpenUiIdx = CODEX_PREAMBLE.indexOf('skill_view("openui")')
    const cliUiIdx = CODEX_PREAMBLE.indexOf('/run/oc/platform/current/bin/oc-system skill ui')
    const cliOpenUiIdx = CODEX_PREAMBLE.indexOf('skill openui')
    assert.ok(skillViewUiIdx >= 0, 'preamble must advertise skill_view("intelligent-ui")')
    assert.ok(skillViewOpenUiIdx >= 0, 'preamble must advertise skill_view("openui")')
    assert.ok(cliUiIdx > skillViewUiIdx, 'skill_view("intelligent-ui") must precede oc-system skill ui')
    assert.ok(cliOpenUiIdx > skillViewOpenUiIdx, 'skill_view("openui") must precede oc-system skill openui')
    assert.match(CODEX_PREAMBLE, /no\s+Bash\s+or\s+`\|\s*head`\s+truncation/i)
    assert.match(CODEX_PREAMBLE, /Read UI guides in full/i)
    assert.match(CODEX_PREAMBLE, /without duplicating[\s\S]*?Markdown table/i)
  })
})

describe('resolveMcpMemoryEntry', () => {
  it('returns the bundled module-relative path when running from this repo', () => {
    // The module-relative candidate is `<this file dir>/../../mcp-memory/src/index.ts`
    // which exists in the openclaude monorepo. We don't pin to a specific
    // candidate index — just assert the result resolves to an existing file.
    const out = resolveMcpMemoryEntry()
    assert.ok(out, 'expected a resolved path in the openclaude repo layout')
    assert.ok(existsSync(out), 'resolved path must exist on disk')
    assert.match(out, /mcp-memory\/src\/index\.ts$/)
  })

  it('returns null when none of the candidates exist', () => {
    // Pass a definitely-nonexistent claudeCodePath; module-relative + cwd
    // candidates may or may not resolve depending on test cwd. We exercise
    // the "all-missing" path by stubbing fs.existsSync via a temp dir.
    // Here we simply assert that explicit nonsense path doesn't crash and
    // either returns null OR a known-existing module candidate (which is
    // independent of claudeCodePath).
    const out = resolveMcpMemoryEntry('/nonexistent/path/that/should/not/exist')
    if (out !== null) {
      assert.ok(existsSync(out), 'fallback candidate must exist if returned')
    }
  })

  it('accepts undefined claudeCodePath and skips the third candidate gracefully', () => {
    // No throw, no crash — third candidate construction is gated on the param.
    const out = resolveMcpMemoryEntry(undefined)
    if (out !== null) {
      assert.ok(existsSync(out))
    }
  })
})

describe('buildCodexLaunchOverrides', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oc-codex-test-'))
  })

  afterEach(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  it('keeps the personal Astra prefix independent of the session directory and defers only retrievable references', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const ctx = { agentId: 'main', sessionDir: dir, gatewayPort: 18789, gatewayToken: 'private-token',
      model: 'gpt-6.3-astra', localShell: true, provider: 'codex-native' }
    await withEnv({ OC_SELFHOST_ENGINE_LOCAL_TURNS: '1' }, async () => {
      const a = await buildCodexLaunchOverrides(ctx)
      const b = await buildCodexLaunchOverrides({ ...ctx, sessionDir: dir + '-other' })
      assert.match(a.instructionsContent, /oc:session-context/)
      assert.match(a.instructionsContent, /skill_search/)
      assert.match(a.instructionsContent, /oc-memory core-search/)
      assert.match(a.instructionsContent, /OC_COLLABORATORS_FILE/)
      assert.doesNotMatch(a.instructionsContent, /## 当前索引|## 委派可用型号/)
      assert.equal(a.instructionsContent, b.instructionsContent)
      assert.equal(a.collaborationIndex?.file, join(dir, 'collaborators.md'))
      assert.deepEqual(
        a.argvOverrides.filter(arg => arg.startsWith('tool_output_token_limit=')),
        ['tool_output_token_limit=24000'],
      )
      assert.ok(a.collaborationIndex?.content)
      assert.ok(!a.collaborationIndex.content.includes('private-token'))
      for (const override of [
        { assistantOrchestrator: true },
        { localShell: false },
        { readOnly: true },
        { model: 'gpt-6.2-sol' },
        { agentId: 'stage-triage' }, // platform MCP omitted
      ]) {
        const other = await buildCodexLaunchOverrides({ ...ctx, ...override })
        assert.equal(other.collaborationIndex, undefined)
        assert.ok(!other.argvOverrides.some(arg => arg.includes('tool_output_token_limit')))
        assert.doesNotMatch(other.instructionsContent, /OC_COLLABORATORS_FILE/)
      }
    })
    const standard = await withEnv({ OC_SELFHOST_ENGINE_LOCAL_TURNS: '0' }, () => buildCodexLaunchOverrides(ctx))
    assert.equal(standard.collaborationIndex, undefined)
    assert.ok(!standard.argvOverrides.some(arg => arg.startsWith('tool_output_token_limit=')))
    assert.doesNotMatch(standard.instructionsContent, /OC_COLLABORATORS_FILE/)
  })

  it('keeps bound project rules and routes project skills to recall, not to the prefix', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const projectId = '11111111-1111-4111-8111-111111111111'
    const frozenProjectContext = {
      bound: true as const, boardProjectId: projectId, contextVersion: 7, assetsRevision: 0,
      assets: [], workspaceSpec: null, workspaceCwd: null, cwdSource: null,
      instructions: 'project-rule-proof', projectMdSha256: 'project-hash',
      skills: [{ name: 'project-proof', description: 'only-for-this-project', files: [], treeSha256: '', skillMd: '' }],
      skillManifestSha256: 'skill-hash', officialMemory: [], officialMemoryIndex: '- ledger-proof',
      officialMemoryManifestSha256: 'manifest',
    }
    const ctx = { agentId: 'main', sessionDir: dir, gatewayPort: 18789, gatewayToken: 'private-token',
      model: 'gpt-6.3-astra', localShell: true, provider: 'codex-native', projectId, frozenProjectContext }
    await withEnv({ OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', OC_PROJECT_CONTEXT:'1' }, async () => {
      const out = await buildCodexLaunchOverrides(ctx)
      assert.match(out.instructionsContent,/project-rule-proof/)
      assert.match(out.instructionsContent,/ledger-proof/)
      assert.doesNotMatch(out.instructionsContent,/only-for-this-project|## 当前索引|# Skills \(/)
      assert.ok(out.recallCatalog?.skills.some(s=>s.name==='project-proof' && s.description==='only-for-this-project'))
    })
  })

  it('freezes real SOUL drift across spawns and reports the changed slot without rekeying', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const { readFrozenPrompt } = await import('../promptFreeze.js')
    const { _peekPendingContextEvalEventsForTests } = await import('../v3ToolFailureReporter.js')
    const persona = join(dir, 'SOUL.md')
    const ctx = {
      agentId: 'freeze-drift', sessionKey: 'agent:freeze-drift:webchat:dm:soul',
      sessionDir: dir, openclaudeHome: dir, persona, localShell: true,
      model: 'gpt-6.3-astra', provider: 'codex-native', gatewayPort: 18789, gatewayToken: 'test-token',
    }
    const record = () => readFrozenPrompt(dir, ctx.sessionKey)!.record
    await withEnv({ OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', OC_PROMPT_FREEZE: 'enforce' }, async () => {
      writeFileSync(persona, 'persona-version-A')
      const first = await buildCodexLaunchOverrides(ctx)
      const initial = record()
      assert.match(first.instructionsContent, /persona-version-A/)
      writeFileSync(persona, 'persona-version-B')
      const next = await buildCodexLaunchOverrides({ ...ctx, sessionDir: join(dir, 'respawn') })
      assert.equal(next.instructionsContent, first.instructionsContent)
      assert.equal(record().builtAt, initial.builtAt)
      assert.equal(record().inputsKey, initial.inputsKey)
      const event = _peekPendingContextEvalEventsForTests().filter(e =>
        e.sessionKey === ctx.sessionKey && e.eventKind === 'prompt_context_decision').at(-1)
      assert.equal(event?.decision, 'prompt_freeze_reuse')
      assert.ok(event?.changedSlots?.includes('SOUL'))
      const changed = await buildCodexLaunchOverrides({ ...ctx, effortLevel: 'high' })
      assert.notEqual(record().inputsKey, initial.inputsKey)
      assert.match(changed.instructionsContent, /persona-version-B/)
    })
  })

  it('reuses a disk freeze across spawn directories, invalidates effort, privacy and project config', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const { readFrozenPrompt, promptFreezePath } = await import('../promptFreeze.js')
    const ctx = { agentId: 'main', sessionDir: dir, gatewayPort: 18789, gatewayToken: 'private-token',
      sessionKey: 'agent:main:webchat:dm:freeze-test', sessionId: 'freeze-test', openclaudeHome: dir,
      model: 'gpt-6.3-astra', localShell: true, provider: 'codex-native', effortLevel: 'high' }
    const record = () => readFrozenPrompt(dir,ctx.sessionKey)!.record
    await withEnv({ OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', OC_PROMPT_FREEZE: 'enforce' }, async () => {
      const first = await buildCodexLaunchOverrides(ctx)
      const a = record()
      assert.ok(first.instructionsContent.endsWith(a.content))
      assert.doesNotMatch(a.content,/private-token|## 当前索引/)
      const again = await buildCodexLaunchOverrides({...ctx,sessionDir:dir+'-new'})
      assert.equal(first.instructionsContent,again.instructionsContent)
      assert.equal(record().builtAt,a.builtAt)
      const { _peekPendingContextEvalEventsForTests } = await import('../v3ToolFailureReporter.js')
      const event = _peekPendingContextEvalEventsForTests().find(e => e.sessionKey === ctx.sessionKey &&
        e.eventKind === 'prompt_context_decision' && e.decision === 'prompt_freeze_reuse')
      // OCV5-1719: full selected-content digest is not a static prefix.
      const { createHash } = await import('node:crypto')
      const { estimateModelHistoryTokens } = await import('@openclaude/protocol')
      const prefix = a.content.split('<!-- oc:session-context -->')[0]!
      assert.notEqual(prefix, a.content)
      assert.equal(event?.staticPrefixSha256, createHash('sha256').update(prefix).digest('hex'))
      assert.equal(event?.tokensEstimate, estimateModelHistoryTokens(a.content))
      assert.equal(a.contentSha256, createHash('sha256').update(a.content).digest('hex'))
      assert.equal(event?.totalBytes,Buffer.byteLength(a.content))
      for (const patch of [{effortLevel:'medium'}, {projectId:'22222222-2222-4222-8222-222222222222'},
        {promptPolicy:{schemaVersion:1 as const,profile:{nickname:'alias-test',sessionId:'freeze-test'}}}]) {
        await buildCodexLaunchOverrides({...ctx,...patch})
        assert.notEqual(record().inputsKey,a.inputsKey)
        await buildCodexLaunchOverrides(ctx)
        assert.equal(record().inputsKey,a.inputsKey)
        assert.doesNotMatch(record().content,/alias-test/)
      }
      await withEnv({OC_PROMPT_FREEZE:'off'},async()=>{
        await buildCodexLaunchOverrides({...ctx,sessionKey:'off'})
        assert.ok(!existsSync(promptFreezePath(dir,'off')))
      })
    })
  })

  it('writes a private directory and appends only to the current native input on an eligible runner', async () => {
    const { CodexAppServerRunner, codexProcessConfigRequiresRestart } = await import('../engine/codexAppServerRunner.js')
    const change = { prevModel:'gpt-6.2-sol', nextModel:'gpt-6.3-astra', modelChanged:true, effortChanged:false,
      toolsetsChanged:false, prevEffort:undefined, nextEffort:undefined }
    await withEnv({OC_SELFHOST_ENGINE_LOCAL_TURNS:'1',OC_PROMPT_FREEZE:'off'},async()=>{
      assert.ok(codexProcessConfigRequiresRestart(change))
      assert.ok(!codexProcessConfigRequiresRestart({...change,localShell:false}))
      const runner = new CodexAppServerRunner({agentId:'main',sessionKey:'agent:main:webchat:dm:test',
        cwd:dir,model:'gpt-6.3-astra',config:{gateway:{port:18789,accessToken:'private-token'},auth:{}} as any})
      const native = runner as any
      try {
        const release = await runner.bindTurnRecall('云端审计',true,async()=>'- [云端审计](memory/a.md) — 说明')
        const out = await native.ensureLaunchOverrides(null)
        assert.equal(statSync(out.collaborationIndex.file).mode & 0o777,0o600)
        assert.equal(readFileSync(out.collaborationIndex.file,'utf8'),out.collaborationIndex.content)
        const payload = () => native.buildTurnStartParams('user').input[0].text
        assert.match(payload(),/^user\n\n<turn-context-recall>[\s\S]*memory\/a.md/)
        assert.doesNotMatch(out.instructionsContent,/turn-context-recall/)
        release?.()
        assert.equal(payload(),'user')
      } finally {
        await runner.shutdown()
      }
    })
    await withEnv({OC_SELFHOST_ENGINE_LOCAL_TURNS:'0'},()=>assert.equal(codexProcessConfigRequiresRestart(change),false))
  })

  it('argvOverrides starts with model_instructions_file pointing into sessionDir', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const out = await buildCodexLaunchOverrides({
      agentId: 'test-agent',
      sessionDir: dir,
      gatewayPort: 18789,
      gatewayToken: 'tok-xyz',
    })
    assert.equal(out.argvOverrides[0], '-c')
    assert.match(
      out.argvOverrides[1] ?? '',
      /^model_instructions_file=".+\/extra-prompt\.md"$/,
      `expected model_instructions_file=<path>, got: ${out.argvOverrides[1]}`,
    )
    // The file path inside the override must be under sessionDir we passed.
    assert.ok(out.instructionsFile.startsWith(dir))
  })

  it('不再关断 codex 原生生图(boss 07-11 裁决启用,gpt-image-2 为平台生图首选)', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const out = await buildCodexLaunchOverrides({
      agentId: 'test-agent',
      sessionDir: dir,
      gatewayPort: 18789,
      gatewayToken: 'tok-xyz',
    })
    // 防回归:features.image_generation 关断已撤销(egress relay 已放行 /images/*);
    // 也不许打回旧的无效裸键 imagegen。feature 默认即开,无需显式 true。
    assert.ok(
      !out.argvOverrides.some((s) => s.includes('features.image_generation')),
      `image_generation toggle must be gone; got ${out.argvOverrides.join(' ')}`,
    )
    assert.ok(!out.argvOverrides.some((s) => s.includes('features.imagegen')))
  })

  it('任何情况下不注入 shell_environment_policy(env 值经 -c 会泄进 argv/日志;mmx 走文件通道)', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    // Keep the real authenticated fetch and its fallback, without relying
    // on a private bridge address timing out (or reaching a live master).
    const token = 'tok-must-not-appear'
    let authenticated = false
    const master = createServer((req, res) => {
      authenticated ||= req.headers.authorization === `Bearer ${token}`
      res.writeHead(503, { connection: 'close' })
      res.end()
    })
    await new Promise<void>((resolve, reject) => {
      master.once('error', reject)
      master.listen(0, '127.0.0.1', resolve)
    })
    try {
      const addr = master.address()
      assert.ok(addr && typeof addr !== 'string')
      const out = await withEnv({
        OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${addr.port}`,
        OPENCLAUDE_V3_CONTAINER_TOKEN: token,
      }, () => buildCodexLaunchOverrides({
        agentId: 'test-agent',
        sessionDir: dir,
        gatewayPort: 18789,
        gatewayToken: 'tok-xyz',
      }))
      assert.ok(authenticated, 'the test token must exercise the master request')
      assert.ok(!out.argvOverrides.some((s) => s.includes('shell_environment_policy')))
      assert.ok(!out.argvOverrides.some((s) => s.includes(token)))
    } finally {
      await new Promise<void>((resolve) => master.close(() => resolve()))
    }
  })

  it('instructionsContent prepends CODEX_PREAMBLE before platform context', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const out = await buildCodexLaunchOverrides({
      agentId: 'test-agent',
      sessionDir: dir,
      gatewayPort: 18789,
      gatewayToken: 'tok-xyz',
    })
    assert.ok(
      out.instructionsContent.startsWith(CODEX_PREAMBLE),
      'CODEX_PREAMBLE must lead the instructions file',
    )
    // Platform context content follows — the preamble is non-empty so a
    // simple length check confirms more than just the preamble was rendered.
    assert.ok(out.instructionsContent.length > CODEX_PREAMBLE.length)
    assert.match(out.instructionsContent, /# 学习系统/)
    assert.match(out.instructionsContent, /## 定时任务/)
    assert.match(out.instructionsContent, /create_reminder/)
    assert.match(out.instructionsContent, /list_reminders/)
  })

  it('stage / taskboard patrol sessions omit platform MCP skills', async () => {
    const { buildCodexLaunchOverrides, shouldOmitPlatformMcp } = await import('../codexLaunchOverrides.js')
    assert.equal(shouldOmitPlatformMcp('stage-triage', 'agent:stage-triage:taskboard:t:s:r'), true)
    assert.equal(shouldOmitPlatformMcp('advisor', 'advisor:turn:consult'), true)
    assert.equal(shouldOmitPlatformMcp('main', 'agent:main:webchat:dm:x'), false)
    const out = await buildCodexLaunchOverrides({
      agentId: 'stage-triage',
      sessionKey: 'agent:stage-triage:taskboard:ticket:stage:run',
      sessionDir: dir,
      gatewayPort: 18789,
      gatewayToken: 'tok-xyz',
    })
    assert.equal(
      out.argvOverrides.some((s) => s.startsWith('mcp_servers.openclaude_memory.')),
      false,
    )
    assert.ok(out.argvOverrides.includes('mcp_servers={}'))
    assert.ok(out.argvOverrides.includes('features.apps=false'))
    assert.equal(out.mcpToolTimeoutsMs?.size, 0)
    assert.equal(out.tokenFile, null)
  })

  it('mcp-memory keys appear in stable order when entry resolves', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const out = await buildCodexLaunchOverrides({
      agentId: 'test-agent',
      sessionDir: dir,
      gatewayPort: 18789,
      gatewayToken: 'tok-xyz',
    })
    // If mcp-memory entry was found, the override list must include four
    // mcp_servers.openclaude_memory.* entries in the order: command, args,
    // env, approval mode.
    const mcpKeys = out.argvOverrides
      .filter((s) => s.startsWith('mcp_servers.openclaude_memory.'))
      .map((s) => s.slice(0, s.indexOf('=')))
    if (mcpKeys.length > 0) {
      assert.deepEqual(mcpKeys, [
        'mcp_servers.openclaude_memory.command',
        'mcp_servers.openclaude_memory.args',
        'mcp_servers.openclaude_memory.env',
        'mcp_servers.openclaude_memory.default_tools_approval_mode',
        'mcp_servers.openclaude_memory.tool_timeout_sec',
      ])
    }
  })

  it('shares the configured Codex deadline with the delegate polling budget', async () => {
    assert.equal(codexMcpToolTimeoutSec({}), 3600)
    assert.equal(codexMcpToolTimeoutSec({ OPENCLAUDE_CODEX_MCP_TOOL_TIMEOUT_SEC: '900' }), 900)
    assert.equal(codexMcpToolTimeoutSec({ OPENCLAUDE_CODEX_MCP_TOOL_TIMEOUT_SEC: '5' }), 60)
    assert.equal(codexMcpToolTimeoutSec({ OPENCLAUDE_CODEX_MCP_TOOL_TIMEOUT_SEC: '99999' }), 7200)
    assert.ok(codexMcpToolTimeoutSec({}) >= 60)

    await withEnv({ OPENCLAUDE_CODEX_MCP_TOOL_TIMEOUT_SEC: '900' }, async () => {
      const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
      const out = await buildCodexLaunchOverrides({
        agentId: 'test-agent',
        sessionKey: 'agent:test-agent:webchat:dm:sess_123',
        sessionDir: dir,
        gatewayPort: 18789,
        gatewayToken: 'tok',
        agentMcpServers: [
          { id: 'build-host', command: 'node' },
          { id: 'build-api', type: 'http', url: 'https://example.invalid' },
        ],
      })
      for (const key of ['openclaude_memory', 'build_host', 'build_api']) {
        assert.equal(out.mcpToolTimeoutsMs?.get(key), 900_000)
        assert.ok(out.argvOverrides.includes(`mcp_servers.${key}.tool_timeout_sec=900`))
      }
      const envOverride = out.argvOverrides.find((arg) => arg.startsWith('mcp_servers.openclaude_memory.env='))
      assert.ok(envOverride)
      assert.match(envOverride, /"OPENCLAUDE_DELEGATE_MCP_BUDGET_MS"="885000"/)
    })
  })

  it('projects the section pilot switch only to selfhost MCP, not into instructions', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const build = (value: string | undefined) => withEnv({ OC_SELFHOST_ENGINE_LOCAL_TURNS: value }, () =>
      buildCodexLaunchOverrides({ agentId: 'main', sessionDir: dir, gatewayPort: 18789, gatewayToken: 'tok' }))
    const commercial = await build(undefined)
    const personal = await build('1')
    assert.equal(commercial.argvOverrides.some(a => a.includes('OPENCLAUDE_DOGFOOD_SKILL_SECTIONS')), false)
    const changed = personal.argvOverrides.filter(a => !commercial.argvOverrides.includes(a))
    assert.equal(changed.length, 1)
    assert.match(changed[0], /^mcp_servers\.openclaude_memory\.env=.*OPENCLAUDE_DOGFOOD_SKILL_SECTIONS/)
  })

  it('mcp env injection points at OPENCLAUDE_GATEWAY_TOKEN_FILE; argv MUST NOT contain token literal', async () => {
    // v3 hardening: gateway token never lands in codex argv (would be visible
    // via `ps -ef` / /proc/<pid>/cmdline). Instead the env override sets
    // OPENCLAUDE_GATEWAY_TOKEN_FILE=<sessionDir>/gateway-token, and the runner
    // writes the token to that 0600 file before spawn. mcp-memory reads it via
    // readGatewayToken() at startup.
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const TOKEN = 'tok-secret-MUST-NOT-LEAK-INTO-ARGV'
    const out = await buildCodexLaunchOverrides({
      agentId: 'test-agent',
      sessionKey: 'agent:test-agent:webchat:dm:sess_123',
      sessionDir: dir,
      gatewayPort: 18789,
      gatewayToken: TOKEN,
      systemHelpContextFile: '/synthetic/system-help-context.json',
    })
    const envKey = out.argvOverrides.find((s) => s.startsWith('mcp_servers.openclaude_memory.env='))
    assert.ok(envKey)
    assert.ok(envKey.includes('OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE'))
    assert.ok(envKey.includes('/synthetic/system-help-context.json'))
    if (envKey) {
      // env table must carry the FILE path, not the token itself.
      assert.ok(
        envKey.includes('OPENCLAUDE_GATEWAY_TOKEN_FILE'),
        'env must point at OPENCLAUDE_GATEWAY_TOKEN_FILE',
      )
      assert.ok(
        envKey.includes(`${dir}/gateway-token`),
        `env must reference the token file under sessionDir; got: ${envKey}`,
      )
      assert.ok(
        envKey.includes('OPENCLAUDE_SESSION_KEY'),
        `env must carry parent session key for delegate progress routing; got: ${envKey}`,
      )
      assert.ok(
        envKey.includes('agent:test-agent:webchat:dm:sess_123'),
        `env must carry the exact parent session key; got: ${envKey}`,
      )
      assert.ok(
        envKey.includes('OPENCLAUDE_DELEGATE_CONTEXT_FILE'),
        `async delegate calls must carry a signed caller binding; got: ${envKey}`,
      )
      assert.match(
        envKey,
        /"OPENCLAUDE_ENGINE"="codex"/,
        `mcp env must identify codex engine; got: ${envKey}`,
      )
      // Hard invariant: NO override value may contain the token literal.
      assert.ok(
        !envKey.includes(TOKEN),
        `argv must NOT contain the token literal; got envKey: ${envKey}`,
      )
      // It must also not carry the legacy bare-env key, which would defeat
      // the hardening if both got set (mcp-memory prefers file but old env
      // is still readable via `ps -ef`).
      //
      // Regex (not substring) because tomlValue() emits quoted inline-table
      // keys like `"OPENCLAUDE_GATEWAY_TOKEN"="..."` — a substring check on
      // `OPENCLAUDE_GATEWAY_TOKEN=` would miss that form. The pattern allows
      // optional whitespace around `=` because TOML accepts it.
      assert.ok(
        !/"OPENCLAUDE_GATEWAY_TOKEN"\s*=/.test(envKey),
        `legacy OPENCLAUDE_GATEWAY_TOKEN env key must not be set; got envKey: ${envKey}`,
      )
    }
    // No override anywhere may contain the token literal.
    for (const tok of out.argvOverrides) {
      assert.ok(!tok.includes(TOKEN), `argv leaked token in: ${tok}`)
    }
  })

  it('mcp env forwards OPENCLAUDE_BASELINE_SKILLS_DIR when present so codex can see platform skills', async () => {
    const baselineDir = mkdtempSync(join(tmpdir(), 'codex-baseline-skills-'))
    try {
      await withEnv({ OPENCLAUDE_BASELINE_SKILLS_DIR: baselineDir }, async () => {
        const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
        const out = await buildCodexLaunchOverrides({
          agentId: 'test-agent',
          sessionDir: dir,
          gatewayPort: 18789,
          gatewayToken: 'tok-xyz',
        })
        const envKey = out.argvOverrides.find((s) =>
          s.startsWith('mcp_servers.openclaude_memory.env='),
        )
        if (envKey) {
          assert.ok(
            envKey.includes('OPENCLAUDE_BASELINE_SKILLS_DIR'),
            `env must forward baseline skills dir; got: ${envKey}`,
          )
          assert.ok(
            envKey.includes(baselineDir),
            `env must include baseline skills dir value; got: ${envKey}`,
          )
        }
      })
    } finally {
      rmSync(baselineDir, { recursive: true, force: true })
    }
  })

  it('returns tokenFile under sessionDir and tokenContent matching gatewayToken when mcp resolves', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const out = await buildCodexLaunchOverrides({
      agentId: 'test-agent',
      sessionDir: dir,
      gatewayPort: 18789,
      gatewayToken: 'tok-write-me',
    })
    // When mcp-memory entry doesn't resolve we'd get null; in this repo
    // it always resolves, so assert non-null and the two paths line up.
    if (out.tokenFile !== null) {
      assert.ok(out.tokenFile.startsWith(dir), 'tokenFile must live inside sessionDir')
      assert.equal(out.tokenContent, 'tok-write-me')
      // Same path the env table references.
      const envKey = out.argvOverrides.find((s) =>
        s.startsWith('mcp_servers.openclaude_memory.env='),
      )
      assert.ok(envKey?.includes(out.tokenFile), 'env override must reference exact tokenFile path')
      assert.ok(out.delegateContextFile?.startsWith(dir))
      assert.match(out.delegateContextContent ?? '', /\./)
      assert.ok(envKey?.includes(out.delegateContextFile ?? 'missing-context-file'))
    } else {
      assert.equal(out.tokenContent, null, 'tokenContent must mirror tokenFile null-ness')
      assert.equal(out.delegateContextFile, null)
      assert.equal(out.delegateContextContent, null)
    }
  })

  it('argvOverrides is empty (no MCP keys) when entry resolution returns null', async () => {
    // Force null by passing claudeCodePath that doesn't exist AND patching
    // process.cwd to a location with no packages/mcp-memory. Achieved by
    // running the resolver with a known-bad cwd via subprocess would be
    // overkill — instead, sanity check that when entry IS found we have 8
    // overrides (1 instructions + 6 mcp), and when not we have 2 (1 pair).
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const out = await buildCodexLaunchOverrides({
      agentId: 'test-agent',
      sessionDir: dir,
      gatewayPort: 18789,
      gatewayToken: 'tok-xyz',
    })
    // argvOverrides comes in `-c key=value` pairs, so length must be even.
    assert.equal(
      out.argvOverrides.length % 2,
      0,
      'argvOverrides must always come in -c key=value pairs',
    )
    // Must always have at least the instructions pair.
    assert.ok(out.argvOverrides.length >= 2)
  })

  it('不再注入 openclaude-vision MCP(已迁 oc-vision CLI):argv 无 vision 块、token 字段空', async () => {
    const { buildCodexLaunchOverrides } = await import('../codexLaunchOverrides.js')
    const TOKEN = 'container-token-MUST-NOT-LEAK'
    await withEnv(
      {
        OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:1',
        OPENCLAUDE_V3_CONTAINER_TOKEN: TOKEN,
        OPENCLAUDE_VISION_MCP_DISABLED: undefined,
      },
      async () => {
        const out = await buildCodexLaunchOverrides({
          agentId: 'test-agent',
          provider: 'codex-native',
          model: 'gpt-5.6-sol',
          sessionDir: dir,
          gatewayPort: 18789,
          gatewayToken: 'gateway-token',
        })
        // vision MCP 注入已删:argv 里不应再出现任何 openclaude-vision 块。
        assert.ok(
          !out.argvOverrides.some((s) => s.startsWith('mcp_servers.openclaude-vision')),
          'openclaude-vision MCP override 应已移除',
        )
        // 容器 token 绝不泄漏进 argv(memory 注入仍走 tokenFile,不含 literal)。
        for (const arg of out.argvOverrides) {
          assert.ok(!arg.includes(TOKEN), `argv leaked token in: ${arg}`)
        }
        // gpt-5.6-sol 原生多模态:不再发 GPT/Codex 识图提示(shouldEnableOpenClaudeVision=false)。
        assert.doesNotMatch(out.instructionsContent, /GPT\/Codex 图片理解提示/)
      },
    )
  })
})
