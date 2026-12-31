import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyCc5StandbyEnvOverrides,
  boundCc5ToolResultSize,
  createCc5ToolDispatcher,
  isCc5AssistantOrchestratorEnv,
  isCc5ToolConcurrencySafe,
  isCc5ToolHostCommand,
  isCc5ToolHostStandbyCommand,
  parseCc5BindProfileRequest,
  parseCc5HostProfile,
  selectCc5HostTools,
} from './cc5ToolHost.js'

const session = 'd71e4679-e7df-482a-a129-a998a8f51f7e'
const listed = new Set([
  'Read',
  'Edit',
  'Bash',
  'Write',
  'Grep',
  'ExecuteExtraTool',
])
function call(
  toolUseId: string,
  name = 'Read',
  args: unknown = { file_path: '/workspace/probe.txt' },
) {
  return {
    name,
    arguments: args,
    _meta: {
      'claudecode/toolUseId': toolUseId,
      'openclaude/nativeSessionId': session,
      'openclaude/turnKey': 'turn-one',
    },
  }
}
interface TestRuntime {
  execute: (input: never) => Promise<{
    content: Array<{ type: 'text'; text: string }>
    isError: boolean
  }>
  close: () => Promise<void>
}
function dispatcher(runtime: TestRuntime) {
  return createCc5ToolDispatcher(
    runtime as Parameters<typeof createCc5ToolDispatcher>[0],
    listed,
  )
}
const ok = {
  content: [{ type: 'text' as const, text: 'done' }],
  isError: false,
}
const profile = {
  version: 1,
  cwd: '/workspace',
  mcpConfigPath: '/workspace/mcp.json',
  settingsPath: null,
  disallowedTools: ['SendMessage'],
}

test('the exact full-tool host command is routed while ordinary commands remain ordinary', () => {
  assert.equal(
    isCc5ToolHostCommand([
      'mcp',
      'serve',
      '--tool-profile',
      'full',
      '--host-profile',
      '/run/host-profile.json',
    ]),
    true,
  )
  for (const args of [
    [],
    ['--version'],
    ['mcp', 'serve'],
    ['mcp', 'serve', '--help'],
    ['auth', 'status'],
  ])
    assert.equal(isCc5ToolHostCommand(args), false)
})

test('malformed, legacy and misplaced profiles cannot fall through to normal initialization', () => {
  for (const args of [
    ['mcp', 'serve', '--tool-profile', 'full', '--host-profile'],
    [
      'mcp',
      'serve',
      '--tool-profile',
      'full',
      '--host-profile',
      'relative.json',
    ],
    [
      'mcp',
      'serve',
      '--tool-profile',
      'full',
      '--host-profile',
      '/run/host-profile.json',
      '--debug',
    ],
    [
      'mcp',
      'serve',
      '--tool-profile=full',
      '--host-profile',
      '/run/host-profile.json',
    ],
    [
      'mcp',
      'serve',
      '--tool-profile',
      'minimal',
      '--host-profile',
      '/run/host-profile.json',
    ],
    ['mcp', 'serve', '--tool-allowlist', 'Read,Edit,Bash'],
    [
      '--tool-profile',
      'full',
      'mcp',
      'serve',
      '--host-profile',
      '/run/host-profile.json',
    ],
    [
      'mcp',
      'list',
      '--tool-profile',
      'full',
      '--host-profile',
      '/run/host-profile.json',
    ],
    [
      'mcp',
      'serve',
      '--host-profile',
      '/run/host-profile.json',
      '--tool-profile',
      'full',
    ],
    [
      'mcp',
      'serve',
      '--tool-profile',
      'full',
      '--host-profile',
      '/run/host-profile.json',
      '--host-profile',
      '/run/other.json',
    ],
  ])
    assert.throws(() => isCc5ToolHostCommand(args), /REJECTED/)
})

test('only an advisor parent lists the connected platform consult tool eagerly', () => {
  const config = parseCc5HostProfile({ ...profile, advisorParent: true })
  assert.equal(config.advisorParent, true)
  for (const invalid of [false, 'true', 1, null]) {
    assert.throws(() => parseCc5HostProfile({ ...profile, advisorParent: invalid }), /REJECTED/)
  }
  const consult = { name: 'mcp__openclaude-memory__consult_advisor', isMcp: true }
  const other = { name: 'mcp__other__consult_advisor', isMcp: true }
  const search = {
    toolSearch: true,
    assistantOrchestrator: false,
    isDeferredTool: () => true,
    searchToolName: 'SearchExtraTools',
  }
  const advisor = { ...search, advisorParent: config.advisorParent }
  assert.deepEqual(selectCc5HostTools([consult, other], advisor).listedTools, [consult])
  assert.deepEqual(selectCc5HostTools([other], advisor).listedTools, [])
  assert.deepEqual(selectCc5HostTools([consult, other], search).listedTools, [])
})

test('the host profile is closed, versioned and absolute', () => {
  assert.deepEqual(parseCc5HostProfile(profile), profile)
  assert.deepEqual(
    parseCc5HostProfile({
      ...profile,
      mcpConfigPath: null,
      settingsPath: '/run/settings.json',
    }),
    { ...profile, mcpConfigPath: null, settingsPath: '/run/settings.json' },
  )
  for (const value of [
    undefined,
    null,
    'profile',
    [],
    { ...profile, version: 2 },
    { ...profile, cwd: 'relative' },
    { ...profile, mcpConfigPath: 'relative.json' },
    { ...profile, settingsPath: 7 },
    { ...profile, disallowedTools: 'SendMessage' },
    { ...profile, extra: true },
    {
      cwd: profile.cwd,
      mcpConfigPath: null,
      settingsPath: null,
      disallowedTools: [],
    },
    { ...profile, disallowedTools: ['x'.repeat(513)] },
    {
      ...profile,
      disallowedTools: Array.from({ length: 200 }, () => 'x'.repeat(400)),
    },
  ])
    assert.throws(() => parseCc5HostProfile(value), /REJECTED/)
})

test('unlisted tools, malformed frames and non-object arguments never enter the pipeline', async () => {
  let effects = 0
  const host = dispatcher({
    async execute() {
      effects++
      return ok
    },
    async close() {},
  })
  const missingMeta = call('1')
  delete (missingMeta as { _meta?: unknown })._meta
  const extraMeta = call('2')
  extraMeta._meta.extra = true
  const badSession = call('3')
  badSession._meta['openclaude/nativeSessionId'] = 'not-a-uuid'
  for (const input of [
    call('unlisted', 'CronCreate', { cron: '* * * * *' }),
    call('string-args', 'Bash', 'pwd'),
    call('array-args', 'Bash', []),
    call('oversized-args', 'Bash', { command: 'p'.repeat(98304) }),
    missingMeta,
    extraMeta,
    badSession,
  ])
    assert.throws(() => host.call(input), /REJECTED/)
  assert.equal(effects, 0)
  await host.close()
})

test('listed tool names pass through without per-tool hand validation', async () => {
  const seen: Array<{ name: string; input: Record<string, unknown> }> = []
  const host = dispatcher({
    async execute(input: { name: string; input: Record<string, unknown> }) {
      seen.push({ name: input.name, input: input.input })
      return ok
    },
    async close() {},
  })
  await host.call(
    call('write', 'Write', { file_path: '/workspace/probe.txt', content: 'b' }),
  )
  await host.call(
    call('grep', 'Grep', {
      pattern: 'probe',
      path: '/workspace',
      output_mode: 'content',
    }),
  )
  await host.call(
    call('extra', 'ExecuteExtraTool', {
      tool_name: 'mcp__fixture__echo',
      params: { text: 'x' },
    }),
  )
  assert.deepEqual(
    seen.map(entry => entry.name),
    ['Write', 'Grep', 'ExecuteExtraTool'],
  )
  assert.deepEqual(seen[1].input, {
    pattern: 'probe',
    path: '/workspace',
    output_mode: 'content',
  })
  await host.close()
})

test('tool identity remains burned across an execution failure', async () => {
  let effects = 0
  const host = dispatcher({
    async execute() {
      effects++
      throw new Error('pipeline failed')
    },
    async close() {},
  })
  await assert.rejects(host.call(call('once')), /pipeline failed/)
  assert.throws(() => host.call(call('once')), /REJECTED/)
  assert.equal(effects, 1)
  await host.close()
})

test('a new turn shares the session and runtime while a different session is rejected', async () => {
  const seen: string[] = []
  const host = dispatcher({
    async execute(input: { turnKey: string; name: string }) {
      seen.push(`${input.turnKey}:${input.name}`)
      return ok
    },
    async close() {},
  })
  await host.call(call('read'))
  const edit = call('edit', 'Edit', {
    file_path: '/workspace/probe.txt',
    old_string: 'a',
    new_string: 'b',
  })
  edit._meta['openclaude/turnKey'] = 'turn-two'
  await host.call(edit)
  const other = call('other')
  other._meta['openclaude/nativeSessionId'] =
    '9a35eda8-8870-4c3f-a4e4-98e7f98fe169'
  assert.throws(() => host.call(other), /REJECTED/)
  assert.deepEqual(seen, ['turn-one:Read', 'turn-two:Edit'])
  await host.close()
})

test('a busy host rejects a second pipeline without queueing an effect', async () => {
  let release!: () => void
  let effects = 0
  const host = dispatcher({
    async execute() {
      effects++
      await new Promise<void>(resolve => {
        release = resolve
      })
      return ok
    },
    async close() {},
  })
  const first = host.call(call('first'))
  await Promise.resolve()
  assert.throws(() => host.call(call('second')), /REJECTED/)
  release()
  await first
  assert.equal(effects, 1)
  await host.close()
})

test('OCV5-978: concurrent read-only calls bypass a long-running mutating call while second mutating call is rejected', async () => {
  let releaseBash!: () => void
  const started: string[] = []
  const finished: string[] = []
  const host = createCc5ToolDispatcher(
    {
      async execute(input) {
        started.push(`${input.name}:${input.toolUseId}`)
        if (input.name === 'Bash') {
          await new Promise<void>(resolve => {
            releaseBash = resolve
          })
        }
        finished.push(`${input.name}:${input.toolUseId}`)
        return ok
      },
      async close() {},
    },
    new Set([...listed, 'SearchExtraTools']),
    {
      maxConcurrent: 8,
      isConcurrentSafe: (name, input) => isCc5ToolConcurrencySafe(name, input),
    },
  )

  const bashCall = host.call(call('bash-1', 'Bash', { command: 'sleep 300' }))
  await Promise.resolve()

  // Read-only tools complete immediately while Bash is still in flight
  const [readRes, grepRes, searchRes] = await Promise.all([
    host.call(call('read-1', 'Read', { file_path: '/workspace/a.txt' })),
    host.call(call('grep-1', 'Grep', { pattern: 'foo' })),
    host.call(
      call('extra-ro-1', 'ExecuteExtraTool', {
        tool_name: 'mcp__openclaude-memory__skill_view',
        params: { name: 'browser' },
      }),
    ),
  ])
  assert.equal(readRes.isError, false)
  assert.equal(grepRes.isError, false)
  assert.equal(searchRes.isError, false)
  assert.equal(finished.includes('Bash:bash-1'), false)

  // A second mutating tool while Bash is still running is still rejected
  assert.throws(
    () => host.call(call('write-1', 'Write', { file_path: '/workspace/b.txt', content: 'x' })),
    /REJECTED/,
  )
  assert.throws(
    () =>
      host.call(
        call('extra-mut-1', 'ExecuteExtraTool', {
          tool_name: 'mcp__openclaude-memory__oc_bash',
          params: { command: 'echo hi' },
        }),
      ),
    /REJECTED/,
  )

  releaseBash()
  await bashCall
  assert.equal(finished.includes('Bash:bash-1'), true)
  await host.close()
})

test('OCV5-978: per-call AbortSignal cancels only that call without breaking concurrent or immediate follow-up calls during teardown', async () => {
  const signals = new Map<string, AbortSignal>()
  const events: string[] = []
  let releaseRead!: () => void
  let releaseTeardown!: () => void
  const teardown = new Promise<void>(resolve => { releaseTeardown = resolve })
  let readStarted!: () => void
  const reading = new Promise<void>(resolve => { readStarted = resolve })
  let bashStarted!: () => void
  const running = new Promise<void>(resolve => { bashStarted = resolve })
  const host = createCc5ToolDispatcher(
    {
      async execute(input) {
        signals.set(input.toolUseId, input.signal)
        events.push(`start:${input.toolUseId}`)
        if (input.toolUseId === 'bash-cancel-1') {
          bashStarted()
          await new Promise<void>(resolve => {
            if (input.signal.aborted) resolve()
            else input.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          await teardown
          events.push('end:bash-cancel-1')
          return { content: [{ type: 'text', text: 'aborted' }], isError: true }
        }
        if (input.toolUseId === 'read-keep-1') {
          await new Promise<void>(resolve => {
            releaseRead = resolve
            readStarted()
          })
        }
        events.push(`end:${input.toolUseId}`)
        return ok
      },
      async close() {},
    },
    listed,
    {
      maxConcurrent: 8,
      isConcurrentSafe: (name, input) => isCc5ToolConcurrencySafe(name, input),
    },
  )

  const bashAbort = new AbortController()
  const bashPromise = host.call(
    call('bash-cancel-1', 'Bash', { command: 'sleep 300' }),
    bashAbort.signal,
  )
  const readPromise = host.call(call('read-keep-1', 'Read', { file_path: '/workspace/a.txt' }))
  await Promise.all([running, reading])

  bashAbort.abort('remote-timeout')
  // Immediately invoke a follow-up mutating call while bash-cancel-1 is still draining teardown!
  const followUpPromise = host.call(call('bash-after-1', 'Bash', { command: 'echo ok' }))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(events.includes('start:bash-after-1'), false, 'mutation started before cancellation drained')
  releaseTeardown()

  const bashResult = await bashPromise
  assert.equal(bashResult.isError, true)
  assert.equal(signals.get('bash-cancel-1')?.aborted, true)
  assert.equal(signals.get('read-keep-1')?.aborted, false)

  releaseRead()
  const readResult = await readPromise
  assert.equal(readResult.isError, false)

  const followUp = await followUpPromise
  assert.equal(followUp.isError, false)
  assert.equal(signals.get('bash-after-1')?.aborted, false)
  assert.ok(events.includes('end:bash-cancel-1'))
  assert.ok(
    events.indexOf('end:bash-cancel-1') < events.indexOf('start:bash-after-1'),
    `follow-up mutating call must wait for cancelled call teardown; got ${events.join(',')}`,
  )
  await host.close()
})

test('close revokes new calls, aborts and waits for the running pipeline', async () => {
  let drain!: () => void
  let signal: AbortSignal | undefined
  let closed = false
  const host = dispatcher({
    async execute(input: { signal: AbortSignal }) {
      signal = input.signal
      await new Promise<void>(resolve => {
        drain = resolve
      })
      return ok
    },
    async close() {
      closed = true
    },
  })
  const running = host.call(call('running'))
  await Promise.resolve()
  const closing = host.close()
  assert.equal(signal?.aborted, true)
  assert.equal(closed, false)
  assert.throws(() => host.call(call('late')), /REJECTED/)
  drain()
  await running
  await closing
  assert.equal(closed, true)
  assert.equal(host.close(), closing)
})

test('admitted input is captured, not aliased to the caller frame', async () => {
  let command: unknown
  const host = dispatcher({
    async execute(input: { input: { command: unknown } }) {
      command = input.input.command
      return ok
    },
    async close() {},
  })
  const request = call('bash', 'Bash', { command: 'pwd' })
  const running = host.call(request)
  ;(request.arguments as { command: string }).command =
    'changed-after-admission'
  await running
  assert.equal(command, 'pwd')
  await host.close()
})

test('oversized output is never returned as a successful tool receipt', async () => {
  const host = dispatcher({
    async execute() {
      return {
        content: [{ type: 'text', text: 'x'.repeat(131072) }],
        isError: false,
      }
    },
    async close() {},
  })
  await assert.rejects(host.call(call('oversized')), /RESULT_LIMIT/)
  assert.throws(() => host.call(call('oversized')), /REJECTED/)
  await host.close()
})

const MAX = 131072
const resultBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value))

/** A smooth 900x900 gradient stored at PNG compression level 0: larger than the
 * transfer bound as produced, but cheap for the resizer to re-encode. */
async function oversizedPng(): Promise<Buffer> {
  const { default: sharp } = await import('sharp')
  const width = 400
  const height = 400
  const raw = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3
      raw[offset] = Math.floor((x * 255) / width)
      raw[offset + 1] = Math.floor((y * 255) / height)
      raw[offset + 2] = Math.floor(((x + y) * 255) / (width + height))
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer()
}

test('a result inside the transfer bound is returned untouched', async () => {
  const result = {
    content: [{ type: 'text' as const, text: 'small' }],
    isError: false,
  }
  assert.deepEqual(await boundCc5ToolResultSize(result), result)
})

test('an oversized real PNG is recompressed and still arrives as a decodable image block', {
  timeout: 30000,
}, async () => {
  const png = await oversizedPng()
  assert.ok(
    png.length > MAX,
    `fixture must exceed the bound, got ${png.length}`,
  )
  const original = {
    content: [
      {
        type: 'image' as const,
        mimeType: 'image/png',
        data: png.toString('base64'),
      },
    ],
    isError: false,
  }
  const bounded = await boundCc5ToolResultSize(
    original,
    '/workspace/screenshot.png',
  )
  assert.ok(
    resultBytes(bounded) <= MAX,
    `still oversized: ${resultBytes(bounded)}`,
  )
  assert.equal(bounded.content.length, 2)
  const image = bounded.content[0] as unknown as {
    type: string
    mimeType: string
    data: string
  }
  assert.equal(image.type, 'image')
  const note = bounded.content[1] as unknown as { type: string; text: string }
  assert.equal(note.type, 'text')
  assert.ok(note.text.startsWith('[cc5 tool result truncated: original '))
  assert.ok(image.data.length > 0)
  const { default: sharp } = await import('sharp')
  const metadata = await sharp(Buffer.from(image.data, 'base64')).metadata()
  assert.ok((metadata.width ?? 0) > 0 && (metadata.height ?? 0) > 0)
})

test('an undecodable oversized image degrades to a placeholder instead of breaking the pipeline', async () => {
  const { randomFillSync } = await import('node:crypto')
  const corrupt = Buffer.alloc(200 * 1024)
  randomFillSync(corrupt)
  const original = {
    content: [
      {
        type: 'image' as const,
        mimeType: 'image/png',
        data: corrupt.toString('base64'),
      },
    ],
    isError: false,
  }
  const bounded = await boundCc5ToolResultSize(
    original,
    '/workspace/broken.png',
  )
  assert.ok(resultBytes(bounded) <= MAX)
  const text = JSON.stringify(bounded.content)
  assert.ok(
    text.includes(
      '[image omitted: original 204800 bytes, too large to transfer',
    ),
  )
  assert.ok(text.includes('; source: /workspace/broken.png;'), text)
  assert.ok(
    !text.includes('"data"'),
    'image bytes must never be serialized as text',
  )
})

test('text and image over the shared bound keep the text head and a bounded image', {
  timeout: 30000,
}, async () => {
  const png = await oversizedPng()
  const head = 'read head line\n'.repeat(2000)
  const original = {
    content: [
      { type: 'text' as const, text: head },
      {
        type: 'image' as const,
        mimeType: 'image/png',
        data: png.toString('base64'),
      },
    ],
    isError: false,
  }
  const bounded = await boundCc5ToolResultSize(original)
  assert.ok(resultBytes(bounded) <= MAX)
  const first = bounded.content[0] as unknown as { type: string; text: string }
  assert.equal(first.type, 'text')
  assert.ok(first.text.startsWith('read head line\nread head line\n'))
  assert.ok(
    first.text.endsWith(
      `[cc5 tool result truncated: original ${resultBytes(original)} bytes]`,
    ),
  )
  const second = bounded.content[1] as unknown as {
    type: string
    text?: string
  }
  assert.ok(
    second &&
      (second.type === 'image' ||
        (second.type === 'text' && second.text!.startsWith('[image omitted:'))),
  )
})

test('exact standby tool-host command is accepted while malformed standby variants throw', () => {
  const standbyArgs = ['mcp', 'serve', '--tool-profile', 'full', '--standby']
  assert.equal(isCc5ToolHostCommand(standbyArgs), true)
  assert.equal(isCc5ToolHostStandbyCommand(standbyArgs), true)
  assert.equal(
    isCc5ToolHostStandbyCommand([
      'mcp',
      'serve',
      '--tool-profile',
      'full',
      '--host-profile',
      '/run/host-profile.json',
    ]),
    false,
  )
  for (const args of [
    ['--standby'],
    ['mcp', 'serve', '--standby'],
    ['mcp', 'serve', '--tool-profile', 'full', '--standby=1'],
    ['mcp', 'serve', '--tool-profile', 'full', '--standby', '--debug'],
    [
      'mcp',
      'serve',
      '--tool-profile',
      'full',
      '--standby',
      '--host-profile',
      '/run/host-profile.json',
    ],
    ['mcp', 'serve', '--tool-profile', 'minimal', '--standby'],
  ]) {
    assert.throws(() => isCc5ToolHostCommand(args), /REJECTED/)
    assert.equal(isCc5ToolHostStandbyCommand(args), false)
  }
})

test('bind_profile request parser and env override sanitizer enforce closed bounds and invariants', () => {
  assert.deepEqual(
    parseCc5BindProfileRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'openclaude/bind_profile',
      params: {
        profilePath: '/run/cc5/host-profile.json',
        envOverrides: {
          OC_SESSION_KEY: 'agent:main:webchat:dm:1',
          NODE_OPTIONS: '--require /tmp/evil.js',
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
        },
      },
    }),
    {
      id: 1,
      profilePath: '/run/cc5/host-profile.json',
      envOverrides: {
        OC_SESSION_KEY: 'agent:main:webchat:dm:1',
      },
    },
  )

  const targetEnv: NodeJS.ProcessEnv = {
    NODE_OPTIONS: '--inspect',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
  }
  applyCc5StandbyEnvOverrides(
    {
      OC_SESSION_KEY: 's1',
      NODE_OPTIONS: '--require /tmp/evil.js',
      LD_PRELOAD: '/tmp/evil.so',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
    },
    targetEnv,
  )
  assert.equal(targetEnv.OC_SESSION_KEY, 's1')
  assert.equal(targetEnv.NODE_OPTIONS, undefined)
  assert.equal(targetEnv.LD_PRELOAD, undefined)
  assert.equal(targetEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1')
  assert.equal(targetEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1')
  assert.equal(targetEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')

  const tooManyEnv: Record<string, string> = {}
  for (let i = 0; i < 130; i++) tooManyEnv[`K_${i}`] = 'v'
  for (const bad of [
    null,
    { jsonrpc: '1.0', id: 1, method: 'openclaude/bind_profile', params: { profilePath: '/a' } },
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { profilePath: '/a' } },
    { jsonrpc: '2.0', method: 'openclaude/bind_profile', params: { profilePath: '/a' } },
    { jsonrpc: '2.0', id: 1, method: 'openclaude/bind_profile', params: { profilePath: 'relative.json' } },
    { jsonrpc: '2.0', id: 1, method: 'openclaude/bind_profile', params: { profilePath: '/a', extra: 1 } },
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'openclaude/bind_profile',
      params: { profilePath: '/a', envOverrides: { 'BAD-KEY': '1' } },
    },
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'openclaude/bind_profile',
      params: { profilePath: '/a', envOverrides: { GOOD: 'a\0b' } },
    },
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'openclaude/bind_profile',
      params: { profilePath: '/a', envOverrides: { BIG: 'x'.repeat(20_000) } },
    },
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'openclaude/bind_profile',
      params: { profilePath: '/a', envOverrides: tooManyEnv },
    },
  ]) {
    assert.throws(() => parseCc5BindProfileRequest(bad), /REJECTED/)
  }
})

test('assistant orchestrator strips native tools and lists all MCP tools eagerly without SearchExtraTools deadlock', () => {
  const standbyEnv: NodeJS.ProcessEnv = {}
  applyCc5StandbyEnvOverrides(
    {
      OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1',
      ENABLE_SEARCH_EXTRA_TOOLS: 'false',
      CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
    },
    standbyEnv,
  )
  assert.equal(isCc5AssistantOrchestratorEnv(standbyEnv), true)
  assert.equal(standbyEnv.ENABLE_SEARCH_EXTRA_TOOLS, 'false')
  assert.equal(isCc5AssistantOrchestratorEnv({}), false)

  const assembled = [
    { name: 'Bash', isMcp: false },
    { name: 'Read', isMcp: false },
    { name: 'Agent', isMcp: false },
    { name: 'SearchExtraTools', isMcp: false },
    { name: 'ExecuteExtraTool', isMcp: false },
    { name: 'mcp__openclaude-memory__assistant_cluster_get', isMcp: true },
    { name: 'mcp__openclaude-memory__assistant_cluster_mutate', isMcp: true },
    { name: 'mcp__openclaude-memory__assistant_cluster_operate', isMcp: true },
    { name: 'mcp__openclaude-memory__assistant_dispatch_async', isMcp: true },
    { name: 'mcp__openclaude-memory__assistant_worker_status', isMcp: true },
  ]
  const isDeferred = (t: { readonly name: string; readonly isMcp?: boolean }) => t.isMcp === true

  const orch = selectCc5HostTools(assembled, {
    assistantOrchestrator: true,
    toolSearch: false,
    isDeferredTool: isDeferred,
    searchToolName: 'SearchExtraTools',
  })
  assert.deepEqual(
    orch.tools.map(t => t.name),
    [
      'mcp__openclaude-memory__assistant_cluster_get',
      'mcp__openclaude-memory__assistant_cluster_mutate',
      'mcp__openclaude-memory__assistant_cluster_operate',
      'mcp__openclaude-memory__assistant_dispatch_async',
      'mcp__openclaude-memory__assistant_worker_status',
    ],
  )
  assert.deepEqual(
    orch.listedTools.map(t => t.name),
    orch.tools.map(t => t.name),
  )

  const normal = selectCc5HostTools(assembled, {
    assistantOrchestrator: false,
    toolSearch: true,
    isDeferredTool: isDeferred,
    searchToolName: 'SearchExtraTools',
  })
  assert.deepEqual(
    normal.listedTools.map(t => t.name),
    ['Bash', 'Read', 'SearchExtraTools', 'ExecuteExtraTool'],
  )
})
