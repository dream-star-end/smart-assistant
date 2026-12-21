/**
 * Desktop project folders (OPENCLAUDE_PROJECT_ROOTS_FILE): a chat in a project
 * bound to a local folder runs in that folder; everything else keeps the
 * existing default. The file is re-read every turn, so bind/unbind needs no
 * gateway restart.
 * Run: npx tsx --test packages/gateway/src/__tests__/desktopProjectRoots.test.ts
 */
import * as assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

process.env.OPENCLAUDE_HOME = await mkdtemp(join(tmpdir(), 'oc-desktop-roots-'))

const {
  decideEngineCwd,
  isDesktopProjectRoot,
  loadDesktopProjectRoots,
  resolveDesktopProjectRoot,
  resolveDesktopWorkspaceDir,
} = await import('../engineCwd.js')
const { resolveChatRunWorkspace } = await import('../projectWorkspace.js')
const { needsSessionReplacement } = await import('../session/sessionCreate.js')

const dir = await mkdtemp(join(tmpdir(), 'oc-desktop-roots-file-'))
const file = join(dir, 'project-roots.json')
const ENV = {
  OPENCLAUDE_PROJECT_ROOTS_FILE: file,
  OPENCLAUDE_ENGINE_CWD: '/Users/me/last-opened',
} as NodeJS.ProcessEnv

async function writeRoots(projects: Record<string, unknown>, version: unknown = 1): Promise<void> {
  await writeFile(file, JSON.stringify({ version, projects }))
}

describe('desktop project roots file', () => {
  it('returns the folder bound to the project and nothing for other projects', async () => {
    await writeRoots({ 'chat-a': '/Users/me/app', 'chat-b': '/Users/me/notes' })
    assert.equal(await resolveDesktopProjectRoot(['chat-a'], ENV), '/Users/me/app')
    assert.equal(await resolveDesktopProjectRoot([undefined, 'chat-b'], ENV), '/Users/me/notes')
    assert.equal(await resolveDesktopProjectRoot(['chat-c'], ENV), '')
  })

  it('picks up a rebind on the next read without a restart', async () => {
    await writeRoots({ 'chat-a': '/Users/me/app' })
    assert.equal(await resolveDesktopProjectRoot(['chat-a'], ENV), '/Users/me/app')
    await writeRoots({ 'chat-a': '/Users/me/app-v2' })
    assert.equal(await resolveDesktopProjectRoot(['chat-a'], ENV), '/Users/me/app-v2')
    await writeRoots({})
    assert.equal(await resolveDesktopProjectRoot(['chat-a'], ENV), '')
  })

  it('ignores a wrong version, relative paths and an unreadable file', async () => {
    await writeRoots({ 'chat-a': '/Users/me/app' }, 2)
    assert.deepEqual(await loadDesktopProjectRoots(ENV), {})
    await writeRoots({ 'chat-a': 'relative/app', 'chat-b': 7, 'chat-c': '/ok' })
    assert.deepEqual(await loadDesktopProjectRoots(ENV), { 'chat-c': '/ok' })
    await writeFile(file, '{not json')
    assert.deepEqual(await loadDesktopProjectRoots(ENV), {})
    const missing = { OPENCLAUDE_PROJECT_ROOTS_FILE: join(dir, 'missing.json') } as NodeJS.ProcessEnv
    assert.deepEqual(await loadDesktopProjectRoots(missing), {})
  })

  it('a bound folder as agentBaseDir wins over the device-wide engine cwd; others keep it', async () => {
    await writeRoots({ 'chat-a': '/Users/me/app' })
    await loadDesktopProjectRoots(ENV)
    assert.equal(isDesktopProjectRoot('/Users/me/app', ENV), true)
    assert.equal(resolveDesktopWorkspaceDir(ENV, 'darwin', '/Users/me/app'), '/Users/me/app')
    assert.equal(resolveDesktopWorkspaceDir(ENV, 'darwin', '/agents/main'), '/Users/me/last-opened')
    const bound = decideEngineCwd({
      agentBaseDir: '/Users/me/app',
      desktopWorkspaceDir: resolveDesktopWorkspaceDir(ENV, 'darwin', '/Users/me/app'),
    })
    assert.equal(bound.cwd, '/Users/me/app')
    assert.equal(bound.source, 'project_workspace')
    // A ready session repo still overlays the project folder.
    const repo = decideEngineCwd({
      agentBaseDir: '/Users/me/app',
      desktopWorkspaceDir: '/Users/me/app',
      repoSnapshot: { status: 'ready', workspaceDir: '/repos/cloned' },
    })
    assert.equal(repo.cwd, '/repos/cloned')
  })

  it('no roots file configured: never a project root, existing default unchanged', async () => {
    const env = { OPENCLAUDE_ENGINE_CWD: '/w/proj' } as NodeJS.ProcessEnv
    assert.equal(await resolveDesktopProjectRoot(['chat-a'], env), '')
    assert.equal(isDesktopProjectRoot('/Users/me/app', env), false)
    assert.equal(resolveDesktopWorkspaceDir(env, 'linux', '/Users/me/app'), '/w/proj')
  })
})

describe('resolveChatRunWorkspace on a desktop', () => {
  it('a chat in a bound project runs in the bound folder', async () => {
    await writeRoots({ 'chat-a': '/Users/me/app' })
    const ws = await resolveChatRunWorkspace({ sessionId: 's-1', chatProjectId: 'chat-a', env: ENV })
    assert.equal(ws.workspaceCwd, '/Users/me/app')
    assert.equal(ws.cwdSource, 'project_workspace')
    assert.equal(ws.desktopProjectRoot, '/Users/me/app')
  })

  it('a chat outside any bound project keeps the default and reports no folder', async () => {
    await writeRoots({ 'chat-a': '/Users/me/app' })
    const other = await resolveChatRunWorkspace({ sessionId: 's-2', chatProjectId: 'chat-z', env: ENV })
    assert.equal(other.workspaceCwd, undefined)
    assert.equal(other.desktopProjectRoot, null)
    const unfiled = await resolveChatRunWorkspace({ sessionId: 's-3', env: ENV })
    assert.equal(unfiled.workspaceCwd, undefined)
    assert.equal(unfiled.desktopProjectRoot, null)
  })

  it('off the desktop the field is absent (no roots file)', async () => {
    const ws = await resolveChatRunWorkspace({ sessionId: 's-4', chatProjectId: 'chat-a', env: {} })
    assert.equal(ws.desktopProjectRoot, undefined)
    assert.equal(ws.workspaceCwd, undefined)
  })
})

describe('runner replacement on bind / unbind', () => {
  const base = {
    agentId: 'main',
    _identityAgentFingerprint: 'fp',
    providerTag: 'ccb',
    workspaceMode: 'legacy',
    workspaceCwd: '/Users/me/app',
    desktopProjectRoot: '/Users/me/app',
    projectId: null,
    runner: { executionBackend: undefined, requiresReopenForModel: () => false },
  }
  const diff = (session: Record<string, unknown>, opts: Record<string, unknown>) =>
    needsSessionReplacement({
      session: session as never,
      opts: { sessionKey: 'k', agent: { id: 'main' }, ...opts } as never,
      identityAgentFingerprint: 'fp',
      desiredEngine: 'ccb',
      executionModel: 'm',
      executionBackend: undefined,
      workspaceMode: 'legacy',
    })

  it('unbinding the folder replaces the runner even without a new workspaceCwd', () => {
    const d = diff(base, { desktopProjectRoot: null })
    assert.equal(d.workspaceCwdChanged, true)
    assert.equal(d.needsReplace, true)
  })

  it('same folder keeps the runner; non-desktop callers (undefined) never trigger it', () => {
    assert.equal(diff(base, { desktopProjectRoot: '/Users/me/app', workspaceCwd: '/Users/me/app' }).needsReplace, false)
    assert.equal(diff(base, {}).needsReplace, false)
  })

  it('binding a folder to a running unbound chat replaces the runner', () => {
    const unbound = { ...base, workspaceCwd: '/agents/main', desktopProjectRoot: undefined }
    const d = diff(unbound, { desktopProjectRoot: '/Users/me/app', workspaceCwd: '/Users/me/app' })
    assert.equal(d.needsReplace, true)
  })
})
