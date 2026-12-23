/**
 * Desktop Host OPENCLAUDE_ENGINE_CWD / OPENCLAUDE_ADD_DIRS overlay.
 * Unset → existing decideEngineCwd behavior.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { decideEngineCwd, resolveDesktopWorkspaceDir } from '../engineCwd.js'

describe('desktop workspace env overlay', () => {
  test('only the device profile’s exact isolated session wins over the last open folder', () => {
    const env = {
      OPENCLAUDE_DESKTOP_EXEC_ENV: '1',
      OPENCLAUDE_DEFAULT_WORKSPACE: '/my profile/workspace',
      OPENCLAUDE_ENGINE_CWD: '/last-opened',
    }
    const root = env.OPENCLAUDE_DEFAULT_WORKSPACE
    const session = root + '/sessions/webdesk-001'
    assert.equal(resolveDesktopWorkspaceDir(env, 'linux', session), session)
    for (const dir of [
      root, root + '/sessions', root + '/sessions/short', root + '/sessions/a.b.c.d.e',
      session + '/subfolder', session + '/../webdesk-002', root + '2/sessions/webdesk-001',
    ]) assert.equal(resolveDesktopWorkspaceDir(env, 'linux', dir), env.OPENCLAUDE_ENGINE_CWD)
    assert.equal(resolveDesktopWorkspaceDir({ ...env, OPENCLAUDE_DESKTOP_EXEC_ENV: '' }, 'linux', session), env.OPENCLAUDE_ENGINE_CWD)
    const windows = { ...env, OPENCLAUDE_DEFAULT_WORKSPACE: 'D:\\本机 工作区', OPENCLAUDE_ENGINE_CWD: 'D:\\old' }
    const winDir = 'D:\\本机 工作区\\sessions\\webdesk_001'
    assert.equal(resolveDesktopWorkspaceDir(windows, 'win32', winDir), winDir)
    assert.equal(resolveDesktopWorkspaceDir(windows, 'win32', winDir.replace('D:', 'E:')), 'D:\\old')
    assert.equal(resolveDesktopWorkspaceDir(windows, 'win32', winDir + '\\nested'), 'D:\\old')
  })

  test('unset env returns empty and decideEngineCwd keeps agentBaseDir', () => {
    assert.equal(resolveDesktopWorkspaceDir({}, 'linux'), '')
    const decided = decideEngineCwd({ agentBaseDir: '/agents/main', projectBound: true })
    assert.equal(decided.cwd, '/agents/main')
    assert.equal(decided.source, 'project_workspace')
  })

  test('OPENCLAUDE_ENGINE_CWD wins when no ready session-repo', () => {
    const dir = resolveDesktopWorkspaceDir(
      { OPENCLAUDE_ENGINE_CWD: '/w/proj', OPENCLAUDE_ADD_DIRS: '/w/other' },
      'linux',
    )
    assert.equal(dir, '/w/proj')
    const decided = decideEngineCwd({
      agentBaseDir: '/agents/main',
      desktopWorkspaceDir: dir,
    })
    assert.equal(decided.cwd, '/w/proj')
    assert.equal(decided.source, 'project_workspace')
  })

  test('ready session-repo still overlays desktop cwd', () => {
    const decided = decideEngineCwd({
      agentBaseDir: '/agents/main',
      desktopWorkspaceDir: '/w/proj',
      repoSnapshot: { status: 'ready', workspaceDir: '/repos/cloned' },
    })
    assert.equal(decided.cwd, '/repos/cloned')
    assert.equal(decided.source, 'session_repo')
  })

  test('OPENCLAUDE_ADD_DIRS uses platform delimiter', () => {
    assert.equal(
      resolveDesktopWorkspaceDir({ OPENCLAUDE_ADD_DIRS: 'C:\\w\\a;C:\\w\\b' }, 'win32'),
      'C:\\w\\a',
    )
    assert.equal(
      resolveDesktopWorkspaceDir({ OPENCLAUDE_ADD_DIRS: '/a:/b' }, 'linux'),
      '/a',
    )
  })
})

test('desktop native tool context gets an explicit empty MCP manifest without a sidecar', async (t) => {
  const { writeLearningMcpConfig } = await import('../learningContextBuilder.js')
  const dir = await mkdtemp(join(tmpdir(), 'oc-desktop-context-'))
  const flag = process.env.OPENCLAUDE_DESKTOP_EXEC_ENV
  t.after(async () => {
    if (flag === undefined) delete process.env.OPENCLAUDE_DESKTOP_EXEC_ENV
    else process.env.OPENCLAUDE_DESKTOP_EXEC_ENV = flag
    await rm(dir, { recursive: true, force: true })
  })
  const write = (toolOnly: boolean) => writeLearningMcpConfig({
    sessionDir: dir,
    opts: {
      agentId: 'main', agentBaseDir: dir, sessionKey: 'agent:main:webchat:dm:webdesktop123',
      config: {
        version: 1,
        auth: { mode: 'custom_platform', claudeCodePath: '' },
        gateway: { bind: '127.0.0.1', port: 18789, accessToken: 'test' },
        channels: { webchat: { enabled: true } },
        defaults: { model: 'antigravity-gemini-helium-remote', permissionMode: 'default' },
      },
    },
    effectiveProvider: undefined, allowedMcpIds: null, mcpLaunch: null,
    readOnly: true, toolOnly, engineEnv: {}, log: { info() {}, warn() {} },
  })
  delete process.env.OPENCLAUDE_DESKTOP_EXEC_ENV
  assert.equal(write(true).mcpConfigFile, undefined)
  process.env.OPENCLAUDE_DESKTOP_EXEC_ENV = '1'
  assert.equal(write(false).mcpConfigFile, undefined)
  const desktop = write(true)
  assert.ok(desktop.mcpConfigFile)
  assert.deepEqual(JSON.parse(await readFile(desktop.mcpConfigFile, 'utf8')), { mcpServers: {} })
  assert.equal(desktop.delegateContextFile, null)
})
