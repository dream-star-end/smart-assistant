import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { atomicWriteJsonFile, shellQuote } from '../efficiencyHookConfig.js'
import { resolveHarnessBinaryLaunch } from '../learningContextBuilder.js'
import { resolveMcpMemoryLaunch } from '../engine/memoryMcpLaunch.js'
import {
  buildCcbCliArgs,
  finalizeCcbSpawnEnv,
  resolveClaudeCodeLaunch,
  resolveWindowsGitBashPath,
} from '../subprocessSpawnConfig.js'
import { buildBrokerLoginShellSpec } from '../toolBrokerBashJobs.js'

function baseConfig(overrides: Partial<OpenClaudeConfig['auth']> = {}): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 18789, accessToken: '' },
    auth: {
      mode: 'subscription',
      claudeCodePath: '/opt/ccb',
      claudeCodeEntry: 'src/entrypoints/cli.tsx',
      claudeCodeRuntime: 'bun',
      ...overrides,
    },
    sessions: { dbPath: '' },
    defaults: { model: 'claude-sonnet-4-6' },
  } as unknown as OpenClaudeConfig
}

describe('Win32 efficiencyHookConfig compatibility', () => {
  test('shellQuote uses double quotes on win32 for paths with spaces and Chinese characters', () => {
    const winPath = 'C:\\Users\\张三\\Program Files\\Clarvy\\node.exe'
    assert.equal(shellQuote(winPath, 'win32'), `"${winPath}"`)
    assert.equal(shellQuote('C:\\dir\\', 'win32'), '"C:\\dir\\\\"')
    assert.equal(shellQuote('say "hi"', 'win32'), '"say \\"hi\\""')
    assert.equal(shellQuote("/opt/a'b/node", 'linux'), `'/opt/a'\\''b/node'`)
  })

  test('atomicWriteJsonFile writes cleanly using basename (works with nested/Chinese names)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-win32-hook-'))
    try {
      const target = join(dir, '子目录', 'settings.json')
      atomicWriteJsonFile(target, { ok: true, name: '测试' })
      const parsed = JSON.parse(readFileSync(target, 'utf8')) as { ok: boolean; name: string }
      assert.deepEqual(parsed, { ok: true, name: '测试' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Win32 CCB launch & Git Bash auto-detection', () => {
  test('resolveClaudeCodeLaunch supports standalone .exe / .cmd / existing binary file', () => {
    const exeLaunch = resolveClaudeCodeLaunch(baseConfig(), {
      OPENCLAUDE_CLAUDE_CODE_PATH: '/opt/runtime/claude-code.exe',
    })
    assert.equal(exeLaunch.runtime, 'direct')
    assert.equal(exeLaunch.entry, '')
    assert.equal(exeLaunch.command, resolve('/opt/runtime/claude-code.exe'))
    assert.equal(exeLaunch.binaryDir, resolve('/opt/runtime'))

    const cmdLaunch = resolveClaudeCodeLaunch(baseConfig(), {
      OPENCLAUDE_CLAUDE_CODE_PATH: '/opt/runtime/ccb.cmd',
    })
    assert.equal(cmdLaunch.runtime, 'direct')
    assert.equal(cmdLaunch.command, resolve('/opt/runtime/ccb.cmd'))

    const dir = mkdtempSync(join(tmpdir(), 'oc-ccb-bin-'))
    try {
      const binFile = join(dir, 'ccb-standalone')
      writeFileSync(binFile, '#!/bin/sh\n')
      const binLaunch = resolveClaudeCodeLaunch(baseConfig(), {
        OPENCLAUDE_CLAUDE_CODE_PATH: binFile,
      })
      assert.equal(binLaunch.runtime, 'direct')
      assert.equal(binLaunch.command, binFile)
      assert.equal(binLaunch.binaryDir, dir)

      const prev = process.env.OPENCLAUDE_CLAUDE_CODE_PATH
      process.env.OPENCLAUDE_CLAUDE_CODE_PATH = binFile
      try {
        const harness = resolveHarnessBinaryLaunch({
          harness: 'ccb',
          opts: { config: baseConfig() } as Parameters<typeof resolveHarnessBinaryLaunch>[0]['opts'],
        })
        assert.equal(harness.command, binFile)
        assert.equal(harness.binaryDir, dir)
        assert.equal(harness.ccbRuntime, 'direct')
        assert.equal(harness.ccbEntry, '')
      } finally {
        if (prev === undefined) delete process.env.OPENCLAUDE_CLAUDE_CODE_PATH
        else process.env.OPENCLAUDE_CLAUDE_CODE_PATH = prev
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('resolveClaudeCodeLaunch supports single-file .mjs / .js without entry override', () => {
    const mjsLaunch = resolveClaudeCodeLaunch(baseConfig(), {
      OPENCLAUDE_CLAUDE_CODE_PATH: '/opt/runtime/ccb-cli.mjs',
    })
    assert.equal(mjsLaunch.runtime, 'node')
    assert.equal(mjsLaunch.entry, resolve('/opt/runtime/ccb-cli.mjs'))
    assert.equal(mjsLaunch.binaryDir, dirname(resolve('/opt/runtime/ccb-cli.mjs')))

    const argsDirect = buildCcbCliArgs({ runtime: 'direct', entry: '' })
    assert.equal(argsDirect[0], '-p')

    const argsMjs = buildCcbCliArgs({ runtime: 'node', entry: '/opt/runtime/ccb-cli.mjs' })
    assert.equal(argsMjs[0], '/opt/runtime/ccb-cli.mjs')
    assert.equal(argsMjs[1], '-p')
  })

  test('resolveWindowsGitBashPath probes common Git Bash locations and ignores System32', () => {
    const found = resolveWindowsGitBashPath(
      {
        ProgramFiles: 'C:\\Program Files',
        PATH: 'C:\\Windows\\System32;D:\\Tools\\Git\\bin',
      },
      {
        probeFile: (p) => p.endsWith('D:\\Tools\\Git\\bin/bash.exe') || p.endsWith('D:\\Tools\\Git\\bin\\bash.exe') || p === 'C:\\Windows\\System32\\bash.exe',
      },
    )
    assert.ok(found && found.includes('D:\\Tools\\Git\\bin'))

    const env = finalizeCcbSpawnEnv({
      source: { ProgramFiles: 'C:\\Program Files' },
      providerEnv: {},
      routing: 'settings-default',
      platform: 'win32',
      probeFile: (p) => p.includes('Program Files') && p.includes('Git') && p.endsWith('bash.exe'),
    })
    assert.ok(env.CLAUDE_CODE_GIT_BASH_PATH?.includes('Git'))
  })

  test('finalizeCcbSpawnEnv preserves explicit CLAUDE_CODE_GIT_BASH_PATH on win32', () => {
    const env = finalizeCcbSpawnEnv({
      source: { CLAUDE_CODE_GIT_BASH_PATH: 'E:\\CustomGit\\bin\\bash.exe' },
      providerEnv: {},
      routing: 'settings-default',
      platform: 'win32',
      probeFile: () => true,
    })
    assert.equal(env.CLAUDE_CODE_GIT_BASH_PATH, 'E:\\CustomGit\\bin\\bash.exe')
  })
})

describe('Win32 toolBrokerBashJobs & mcpMemoryEntry compatibility', () => {
  test('buildBrokerLoginShellSpec avoids /bin/bash on win32 and prefers CLAUDE_CODE_GIT_BASH_PATH', () => {
    const withGitBash = buildBrokerLoginShellSpec(
      'echo hi',
      { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Program Files\\Git\\bin\\bash.exe', PATH: 'C:\\Windows' },
      { platform: 'win32' },
    )
    assert.deepEqual(withGitBash.argv, [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      '--noprofile',
      '--norc',
      '-c',
      'echo hi',
    ])

    const fallbackCmd = buildBrokerLoginShellSpec(
      'echo hi',
      { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      { platform: 'win32' },
    )
    assert.deepEqual(fallbackCmd.argv, ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', 'echo hi'])

    const linuxSpec = buildBrokerLoginShellSpec('echo hi', { PATH: '/usr/bin' }, { platform: 'linux' })
    assert.equal(linuxSpec.argv[0], '/bin/bash')
  })

  test('resolveMcpMemoryLaunch uses process.execPath and npx.cmd on win32', () => {
    const launchFallback = resolveMcpMemoryLaunch(undefined, {
      fallback: 'npx-tsx', env: {},
      nodeBin: '/nonexistent-node-bin',
      platform: 'win32',
    })
    if (launchFallback) {
      assert.equal(launchFallback.command, 'npx.cmd')
      assert.equal(launchFallback.bundled, false)
    }

    const dir = mkdtempSync(join(tmpdir(), 'oc-mcp-win32-'))
    try {
      const ccbDir = join(dir, 'ccb')
      const bundlePath = join(dir, 'openclaude/packages/mcp-memory/dist/oc-memory-mcp.cjs')
      atomicWriteJsonFile(bundlePath, {})
      const bundled = resolveMcpMemoryLaunch(ccbDir, {
        fallback: 'npx-tsx', env: {},
        platform: 'win32',
      })
      assert.ok(bundled)
      assert.equal(bundled.bundled, true)
      assert.equal(bundled.command, process.execPath)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
