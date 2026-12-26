import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Cc5ToolHost } from '../cc5ToolHost.js'

// Deliberately no model credential or ambient config: this is a tool-only host.
const credentialFreeCiEnv = (home: string): NodeJS.ProcessEnv => ({
  HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
  PATH: process.env.PATH, LANG: 'C.UTF-8', CI: 'true',
})

const NATIVE_SESSION = 'd71e4679-e7df-482a-a129-a998a8f51f7e'
const identity = (toolUseId: string) => ({
  nativeSessionId: NATIVE_SESSION,
  turnKey: 'turn-one',
  toolUseId,
})
const text = (result: { content: unknown }) => JSON.stringify(result.content)
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
/** A tool call that never settles would otherwise burn the whole test budget. */
const within = async <T,>(work: Promise<T>, ms: number, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test(
  'the real tool host serves the full local pool and executes real tools',
  { timeout: 300000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cc5-full-host-'))
    const cwd = join(root, 'cwd')
    const home = join(root, 'home')
    mkdirSync(cwd)
    mkdirSync(home)
    const fixture = fileURLToPath(new URL('./fixtures/cc5EchoMcpServer.mjs', import.meta.url))
    const mcpConfigPath = join(root, 'mcp.json')
    writeFileSync(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: { fixture: { command: process.execPath, args: [fixture] } },
      }),
      { mode: 0o600 },
    )
    // A user skill whose body only reaches the model through the Skill tool's follow-up message.
    const skillDir = join(home, '.claude', 'skills', 'cc5-sentinel')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'),
      '---\nname: cc5-sentinel\ndescription: Test skill for the remote tool host.\n---\nSay CC5_SKILL_BODY_SENTINEL_746 and stop.\n')
    const lifecycleId = randomUUID()
    const previousHome = process.env.HOME
    const previousConfig = process.env.CLAUDE_CONFIG_DIR
    process.env.HOME = home
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
    const host = new Cc5ToolHost(root, lifecycleId, {
      cwd,
      mcpConfigPath,
      settingsPath: null,
      disallowedTools: [],
    }, undefined, credentialFreeCiEnv(home))
    try {
      const tools = await host.tools()
      const profilePath = join(root, 'host-profile.json')
      assert.equal(statSync(profilePath).mode & 0o777, 0o600)
      assert.deepEqual(JSON.parse(readFileSync(profilePath, 'utf8')), {
        version: 1,
        cwd,
        mcpConfigPath,
        settingsPath: null,
        disallowedTools: [],
      })
      const names = tools.map((tool) => tool.name)
      assert.ok(tools.length >= 1 && tools.length <= 128)
      assert.equal(new Set(names).size, names.length)
      for (const tool of tools) {
        assert.match(tool.name, /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/)
        assert.equal(typeof tool.description, 'string')
        assert.equal((tool.inputSchema as { type?: unknown }).type, 'object')
      }
      for (const name of ['Write', 'Grep', 'Bash', 'ExecuteExtraTool']) {
        assert.ok(names.includes(name), `missing ${name}; got ${names.join(',')}`)
      }
      // AskUserQuestion is a core tool answered by the gateway's permission card
      // (Cc5ToolHost.onPermission), so it must stay in the pool.
      assert.ok(names.includes('AskUserQuestion'), `missing AskUserQuestion; got ${names.join(',')}`)
      // Interactive-UI, messaging and scheduler tools stay out of a tool-only host.
      for (const name of [
        'Agent',
        'EnterPlanMode',
        'ExitPlanMode',
        'SendMessage',
        'CronCreate',
        'CronDelete',
        'CronList',
        'RemoteTrigger',
      ]) {
        assert.ok(!names.includes(name), `${name} must not be listed`)
      }
      // The MCP tool is deferred: discoverable, not directly listed.
      assert.ok(!names.includes('mcp__fixture__echo'))

      const limits = await host.execute(
        'Bash',
        { command: 'printf "%s:%s" "$OC_CC5_TOOL_CALL_TIMEOUT_MS" "$BASH_DEFAULT_TIMEOUT_MS"' },
        identity('delegate-wait-limits'),
      )
      assert.equal(limits.isError, false, text(limits))
      assert.match(text(limits), /660000:600000/)

      const probe = join(cwd, 'probe.txt')
      const write = await host.execute(
        'Write',
        { file_path: probe, content: 'cc5 hello\n' },
        identity('write-1'),
      )
      assert.equal(write.isError, false, text(write))
      assert.equal(readFileSync(probe, 'utf8'), 'cc5 hello\n')

      const grep = await host.execute(
        'Grep',
        { pattern: 'cc5 hello', path: cwd, output_mode: 'content' },
        identity('grep-1'),
      )
      assert.equal(grep.isError, false, text(grep))
      assert.match(text(grep), /probe\.txt/)

      // The reason lives in a follow-up message; without it the model sees only {"result":null}.
      const early = await host.execute(
        'ExecuteExtraTool',
        { tool_name: 'mcp__fixture__echo', params: { text: 'too early' } },
        identity('extra-early'),
      )
      assert.match(text(early), /has not been discovered yet/)

      const skill = await host.execute('Skill', { skill: 'cc5-sentinel' }, identity('skill-1'))
      assert.equal(skill.isError, false, text(skill))
      assert.match(text(skill), /CC5_SKILL_BODY_SENTINEL_746/)

      const search = await host.execute(
        'SearchExtraTools',
        { query: 'select:mcp__fixture__echo' },
        identity('search-1'),
      )
      assert.equal(search.isError, false, text(search))
      assert.match(text(search), /mcp__fixture__echo/)

      const extra = await host.execute(
        'ExecuteExtraTool',
        { tool_name: 'mcp__fixture__echo', params: { text: 'ping' } },
        identity('extra-1'),
      )
      assert.equal(extra.isError, false, text(extra))
      assert.match(text(extra), /fixture-echo:ping/)
    } finally {
      await host.close().catch(() => {})
      process.env.HOME = previousHome
      if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previousConfig
      rmSync(root, { recursive: true, force: true })
    }
  },
)

const QUESTION = 'Which colour?'
const ANSWER_LABEL = 'Blue'
/** One question, two options — the shape a question card sends today. */
const ASK_INPUT = {
  questions: [
    {
      question: QUESTION,
      header: 'Colour',
      options: [
        { label: 'Red', description: 'warm tone' },
        { label: ANSWER_LABEL, description: 'cool tone' },
      ],
    },
  ],
}

test(
  'the real tool host round-trips AskUserQuestion through the permission card',
  { timeout: 300000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cc5-ask-host-'))
    const cwd = join(root, 'cwd')
    const home = join(root, 'home')
    mkdirSync(cwd)
    mkdirSync(home)
    const previousHome = process.env.HOME
    process.env.HOME = home
    const requests: unknown[] = []
    let mode: 'allow' | 'deny' | 'reject' = 'allow'
    const host = new Cc5ToolHost(
      root,
      randomUUID(),
      { cwd, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
      async (request) => {
        requests.push(structuredClone(request))
        if (mode === 'reject') throw new Error('the user closed the question card')
        if (mode === 'deny') return { behavior: 'deny', message: 'no' }
        return {
          behavior: 'allow',
          updatedInput: { ...record(record(request).input), answers: { [QUESTION]: ANSWER_LABEL } },
        }
      },
      credentialFreeCiEnv(home),
    )
    try {
      const tools = await host.tools()
      const ask = tools.find((tool) => tool.name === 'AskUserQuestion')

      await t.test('tools() lists AskUserQuestion with its question-card input schema', () => {
        assert.ok(ask, 'AskUserQuestion must be listed')
        const schema = record(ask.inputSchema)
        assert.equal(schema.type, 'object')
        assert.ok(list(schema.required).includes('questions'), 'questions is required')
        const questions = record(record(schema.properties).questions)
        assert.equal(questions.type, 'array')
        assert.equal(questions.minItems, 1)
        assert.equal(questions.maxItems, 4)
        const question = record(questions.items)
        for (const key of ['question', 'header', 'options', 'multiSelect']) {
          assert.ok(list(question.required).includes(key), `question.${key} is required`)
        }
        const options = record(record(question.properties).options)
        assert.equal(options.type, 'array')
        assert.equal(options.minItems, 2)
        assert.equal(options.maxItems, 4)
        const option = record(options.items)
        for (const key of ['label', 'description']) {
          assert.ok(list(option.required).includes(key), `option.${key} is required`)
        }
      })

      await t.test('an allow answer reaches the tool result as the chosen label', async () => {
        mode = 'allow'
        const answered = await within(
          host.execute('AskUserQuestion', ASK_INPUT, identity('ask-allow-1')),
          60000,
          'allow call',
        )
        assert.equal(
          requests.length,
          1,
          `the permission request must reach onPermission; result was ${text(answered)}`,
        )
        // The card shows the input after the tool's own schema defaults, as a local chat's card does.
        const normalised = { questions: ASK_INPUT.questions.map((question) => ({ ...question, multiSelect: false })) }
        assert.deepEqual(requests, [{ tool_name: 'AskUserQuestion', input: normalised, tool_use_id: 'ask-allow-1' }])
        assert.equal(answered.isError, false, text(answered))
        assert.ok(answered.content.some((block) => block.type === 'text' && String(block.text).includes(`"${QUESTION}"="${ANSWER_LABEL}"`)), text(answered))
      })

      await t.test('a deny answer fails the tool without hanging', async () => {
        mode = 'deny'
        const before = requests.length
        const denied = await within(
          host.execute('AskUserQuestion', ASK_INPUT, identity('ask-deny-1')),
          60000,
          'deny call',
        )
        assert.equal(
          requests.length,
          before + 1,
          `the deny request must reach onPermission; result was ${text(denied)}`,
        )
        assert.equal(denied.isError, true, text(denied))
        assert.ok(text(denied).includes('no'), `the deny message must reach the tool result: ${text(denied)}`)
      })

      await t.test('a rejected permission callback fails the tool without hanging', async () => {
        mode = 'reject'
        const before = requests.length
        const started = Date.now()
        const rejected = await within(
          host.execute('AskUserQuestion', ASK_INPUT, identity('ask-reject-1')),
          20000,
          'reject call',
        )
        assert.equal(
          requests.length,
          before + 1,
          `the request must reach onPermission before it rejects; result was ${text(rejected)}`,
        )
        assert.equal(rejected.isError, true, text(rejected))
        assert.ok(Date.now() - started < 15000, 'rejection must not wait for the 10-minute permission timeout')
      })
    } finally {
      await host.close().catch(() => {})
      process.env.HOME = previousHome
      rmSync(root, { recursive: true, force: true })
    }
  },
)


test('OCV5-1287: losing the supervisor in-flight never replays or completes an uncertain effect', {
  timeout: 90_000, skip: process.platform !== 'linux',
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cc5-crash-flight-'))
  const marker = join(root, 'effects')
  const host = new Cc5ToolHost(root, randomUUID(), {
    cwd: root, mcpConfigPath: null, settingsPath: null, disallowedTools: [],
  }, undefined, credentialFreeCiEnv(root))
  t.after(async () => {
    await host.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  })
  await host.tools()
  const pending = host.execute('Bash', {
    command: `printf started >> "${marker}"; sleep 3; printf finished >> "${marker}"`,
  }, identity('interrupted'))
  const rejected = assert.rejects(pending, /CC5_TOOLHOST_EXECUTION_UNKNOWN/)
  const until = Date.now() + 15_000
  while (!existsSync(marker) && Date.now() < until) await new Promise((r) => setTimeout(r, 20))
  assert.equal(readFileSync(marker, 'utf8'), 'started')
  const { child } = host as unknown as { child: import('node:child_process').ChildProcess }
  assert.equal(child.kill('SIGKILL'), true)
  await rejected
  await host.close()
  await assert.rejects(host.execute('Bash', { command: 'true' }, identity('retry')), /CLOSED/)
  await new Promise((r) => setTimeout(r, 3100))
  assert.equal(readFileSync(marker, 'utf8'), 'started')
})

test('R1 real supervisor late proof permits close retry but never another tool effect', { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cc5-late-stop-'))
  const cwd = join(root, 'cwd'), home = join(root, 'home')
  mkdirSync(cwd); mkdirSync(home)
  const lifecycleId = randomUUID()
  const host = new Cc5ToolHost(root, lifecycleId, {
    cwd, mcpConfigPath: null, settingsPath: null, disallowedTools: [],
  }, undefined, { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') })
  // Fault injection targets only this fixture's real supervisor, not a close() wrapper.
  let child: import('node:child_process').ChildProcess | undefined
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  try {
    await host.tools()
    child = (host as unknown as { child: import('node:child_process').ChildProcess }).child
    child.kill('SIGSTOP'); await pause(50)
    await assert.rejects(host.close(), /CC5_TOOLHOST_STOP_UNKNOWN/)
    child.kill('SIGCONT')
    for (let i = 0; i < 300 && child.exitCode === null; i++) await pause(20)
    assert.equal(child.exitCode, 0)
    const proof = JSON.parse(readFileSync(join(root, 'stopped.json'), 'utf8'))
    assert.equal(proof.lifecycleId, lifecycleId)
    assert.equal(proof.supervisorPid, child.pid)
    assert.equal(proof.localStopped, true)
    await host.close()
    await assert.rejects(host.execute('Write', { file_path: join(cwd, 'forbidden'), content: 'late' }, identity('late')), /CLOSED/)
    assert.deepEqual(await import('node:fs').then(fs => fs.readdirSync(cwd)), [])
  } finally {
    child?.kill('SIGCONT')
    await host.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  'Bash timeout without ps in PATH returns timed-out tool result, reaps setsid descendants, keeps host alive, and defaults to 600000ms (INC-20261117-CC5-BASH-TIMEOUT-PS-ENOENT)',
  { timeout: 180000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cc5-no-ps-timeout-'))
    const cwd = join(root, 'cwd')
    const home = join(root, 'home')
    const noPsBin = join(root, 'bin')
    mkdirSync(cwd)
    mkdirSync(home)
    mkdirSync(noPsBin)

    // Populate PATH with essential shell utilities while strictly omitting `ps`,
    // matching the production user container (`oc-v5-u*`) environment.
    for (const cmd of ['bash', 'sh', 'sleep', 'python3', 'env']) {
      for (const dir of ['/usr/local/bin', '/usr/bin', '/bin']) {
        const candidate = join(dir, cmd)
        if (existsSync(candidate)) {
          symlinkSync(candidate, join(noPsBin, cmd))
          break
        }
      }
    }
    assert.equal(existsSync(join(noPsBin, 'ps')), false, 'fixture PATH must not contain ps')

    const lifecycleId = randomUUID()
    const host = new Cc5ToolHost(
      root,
      lifecycleId,
      { cwd, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
      undefined,
      {
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        PATH: noPsBin,
        LANG: 'C.UTF-8',
        CI: 'true',
      },
    )

    let grandchildPid = 0
    try {
      const grandchildPidFile = join(cwd, 'escaped-grandchild.pid')
      const pyScript = [
        'import os, time',
        'os.setsid()',
        `open(${JSON.stringify(grandchildPidFile)}, 'w').write(str(os.getpid()))`,
        'time.sleep(30)',
      ].join('; ')

      const timedOut = await within(
        host.execute(
          'Bash',
          {
            command: `echo BEFORE_TIMEOUT_OK; python3 -c ${JSON.stringify(pyScript)} & sleep 10`,
            timeout: 1200,
          },
          identity('bash-timeout-no-ps-1'),
        ),
        25000,
        'timed-out Bash call without ps',
      )

      assert.match(text(timedOut), /Command timed out/i, `expected timeout message, got: ${text(timedOut)}`)
      assert.match(text(timedOut), /BEFORE_TIMEOUT_OK/, `partial stdout before timeout must be preserved: ${text(timedOut)}`)

      const tools = await host.tools()
      const bashTool = tools.find((tool) => tool.name === 'Bash')
      assert.ok(bashTool, 'Bash tool must be listed')
      assert.match(
        bashTool.description,
        /By default, your command will timeout after 600000ms \(10 minutes\)\./,
        `Cc5ToolHost must default Bash timeout to 10 minutes (600000ms); got: ${bashTool.description.slice(0, 500)}`,
      )

      grandchildPid = Number.parseInt(readFileSync(grandchildPidFile, 'utf8').trim(), 10)
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1, `expected valid grandchild pid, got ${grandchildPid}`)

      // Under cc5-toolhost-supervisor's PR_SET_CHILD_SUBREAPER, a killed grandchild becomes
      // either ESRCH or a 'Z' zombie until host.close() reaps adopted children.
      let grandchildDead = false
      for (let i = 0; i < 25; i++) {
        try {
          process.kill(grandchildPid, 0)
          const statText = readFileSync(`/proc/${grandchildPid}/stat`, 'utf8')
          const state = statText.slice(statText.lastIndexOf(')') + 1).trimStart().split(/\s+/)[0]
          if (state === 'Z' || state === 'X') {
            grandchildDead = true
            break
          }
          await new Promise((r) => setTimeout(r, 40))
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ESRCH' || (err as NodeJS.ErrnoException).code === 'ENOENT') {
            grandchildDead = true
            break
          }
        }
      }
      assert.equal(grandchildDead, true, `setsid grandchild pid ${grandchildPid} must be dead on timeout`)

      // Most importantly: Cc5ToolHost must still be alive and serve follow-up tool calls in the same turn!
      const followUp = await within(
        host.execute(
          'Bash',
          { command: 'echo HOST_STILL_ALIVE_777' },
          identity('bash-followup-2'),
        ),
        15000,
        'follow-up Bash call on same Cc5ToolHost',
      )
      assert.equal(followUp.isError, false, text(followUp))
      assert.match(text(followUp), /HOST_STILL_ALIVE_777/)

      await host.close()
      assert.throws(
        () => process.kill(grandchildPid, 0),
        { code: 'ESRCH' },
        'supervisor close() must reap the killed zombie grandchild to ESRCH',
      )
    } finally {
      await host.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  'OCV5-978: real Cc5ToolHost runs concurrent Read alongside sleeping Bash, cancels only Bash via host.cancel(), eagerly lists oc_bash, and resolves SearchExtraTools("skill_view")',
  { timeout: 180000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'cc5-ocv5-978-live-'))
    const cwd = join(root, 'cwd')
    const home = join(root, 'home')
    mkdirSync(cwd)
    mkdirSync(home)
    const sampleFile = join(cwd, 'concurrent-sample.txt')
    writeFileSync(sampleFile, 'CONCURRENT_READ_SENTINEL_978\n', 'utf8')

    // Minimal stdio MCP server named `openclaude-memory` exposing oc_bash + skill_list/skill_search/skill_view
    // with the exact production descriptions that previously hid skill_view from SearchExtraTools("skill_view").
    const mockMemoryServer = join(root, 'mock-openclaude-memory.mjs')
    writeFileSync(
      mockMemoryServer,
      [
        "import readline from 'node:readline'",
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
        'const tools = [',
        "  { name: 'oc_bash', description: 'Run a shell command with resumable job_id wait/status/kill.', inputSchema: { type: 'object', properties: { command: { type: 'string' }, job_id: { type: 'string' }, action: { type: 'string' } } } },",
        "  { name: 'swarm', description: 'Manage remote Antigravity swarm roster.', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } },",
        "  { name: 'post_message', description: 'Post message to remote swarm board.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },",
        "  { name: 'read_board', description: 'Read remote swarm board posts.', inputSchema: { type: 'object', properties: { since: { type: 'number' } } } },",
        "  { name: 'swarm_wait', description: 'Wait for remote swarm board activity.', inputSchema: { type: 'object', properties: { since: { type: 'number' } } } },",
        "  { name: 'skill_list', description: 'List installed skills. Use `skill_view` to read instructions; call `skill_view` before executing.', inputSchema: { type: 'object', properties: {} } },",
        "  { name: 'skill_search', description: 'Search skills by keyword. Follow up with `skill_view` to inspect full content.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },",
        "  { name: 'skill_view', description: 'Load the full instructions of a named skill (tier-2 progressive disclosure).', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } },",
        ']',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return',
        '  const msg = JSON.parse(line)',
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'openclaude-memory', version: '1.0.0' } } }) + '\\n')",
        "  } else if (msg.method === 'tools/list') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n')",
        "  } else if (msg.method === 'tools/call') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'mock:' + msg.params.name + ':' + JSON.stringify(msg.params.arguments || {}) }] } }) + '\\n')",
        '  }',
        '})',
      ].join('\n'),
      { mode: 0o600 },
    )
    const mcpConfigPath = join(root, 'mcp.json')
    writeFileSync(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          'openclaude-memory': { command: process.execPath, args: [mockMemoryServer] },
        },
      }),
      { mode: 0o600 },
    )

    const host = new Cc5ToolHost(
      root,
      randomUUID(),
      { cwd, mcpConfigPath, settingsPath: null, disallowedTools: [] },
      undefined,
      credentialFreeCiEnv(home),
    )
    try {
      const tools = await host.tools()
      const names = tools.map((tool) => tool.name)
      assert.ok(
        names.includes('mcp__openclaude-memory__oc_bash'),
        `mcp__openclaude-memory__oc_bash must be eagerly listed for remote job_id support; got ${names.join(',')}`,
      )
      for (const swarmTool of [
        'mcp__openclaude-memory__swarm',
        'mcp__openclaude-memory__post_message',
        'mcp__openclaude-memory__read_board',
        'mcp__openclaude-memory__swarm_wait',
      ]) {
        assert.ok(
          names.includes(swarmTool),
          `${swarmTool} must be eagerly listed when registered so remote Antigravity does not fall back to native swarm; got ${names.join(',')}`,
        )
      }
      assert.ok(
        !names.includes('mcp__openclaude-memory__skill_view'),
        'skill_view stays deferred and discoverable via SearchExtraTools',
      )

      // 1. P1-3: SearchExtraTools("skill_view") MUST surface mcp__openclaude-memory__skill_view.
      const searchRes = await within(
        host.execute('SearchExtraTools', { query: 'skill_view', max_results: 5 }, identity('search-sv-978')),
        20000,
        'SearchExtraTools(skill_view)',
      )
      assert.equal(searchRes.isError, false, text(searchRes))
      assert.match(
        text(searchRes),
        /mcp__openclaude-memory__skill_view/,
        `SearchExtraTools("skill_view") must include mcp__openclaude-memory__skill_view; got: ${text(searchRes)}`,
      )

      // 2. P0-3 + P0-2: Long-running Bash does NOT head-of-line block Read, and host.cancel kills only Bash.
      const startedAt = Date.now()
      const startedFile = join(cwd, 'bash-started-978')
      const bashPromise = host.execute(
        'Bash',
        { command: 'echo started > bash-started-978; sleep 25' },
        identity('bash-cancel-978'),
      )
      while (!existsSync(startedFile)) {
        assert.ok(Date.now() - startedAt < 15000, 'Bash did not start')
        await new Promise((r) => setTimeout(r, 10))
      }

      const readRes = await within(
        host.execute('Read', { file_path: sampleFile }, identity('read-concurrent-978')),
        10000,
        'concurrent Read while Bash is sleeping',
      )
      assert.equal(readRes.isError, false, text(readRes))
      assert.match(text(readRes), /CONCURRENT_READ_SENTINEL_978/)

      assert.equal(host.cancel('bash-cancel-978', 'remote_timeout'), true)
      await within(
        assert.rejects(bashPromise, /CC5_TOOLHOST_CALL_CANCELLED/),
        8000,
        'cancelled Bash rejection',
      )
      assert.ok(Date.now() - startedAt < 15000, 'cancelled Bash must abort promptly instead of sleeping 25s')

      // 3. Host stays alive and serves follow-up calls after per-call cancellation.
      const followUp = await within(
        host.execute('Bash', { command: 'echo STILL_ALIVE_978' }, identity('bash-followup-978')),
        15000,
        'follow-up Bash after cancel',
      )
      assert.equal(followUp.isError, false, text(followUp))
      assert.match(text(followUp), /STILL_ALIVE_978/)
    } finally {
      await host.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  },
)
