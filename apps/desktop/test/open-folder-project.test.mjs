import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { openFolderProject, publicProjectRoots } from '../src/host/workspace/openFolderProject.mjs'
import { createProjectRootsStore } from '../src/host/workspace/projectRoots.mjs'
import { createWorkspaceStore } from '../src/host/workspace/workspaces.mjs'
import { validateProjectRoot } from '../src/nativeLocal.mjs'
import { classifyDesktopShellTrigger } from '../src/security-policy.mjs'

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'clarvy-project-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = path.join(home, 'private', '论文')
  await mkdir(root, { recursive: true })
  const store = createProjectRootsStore({ filePath: path.join(home, 'roots.json') })
  const workspaces = createWorkspaceStore({ filePath: path.join(home, 'workspaces.json') })
  const projects = []
  const snapshots = []
  const args = {
    pick: async () => root,
    isCurrent: () => true,
    authorize: async folder => {
      const checked = await validateProjectRoot(folder, { home })
      return checked.ok ? workspaces.setWorkspace(checked.root) : checked
    },
    store,
    request: async body => {
      if (!body) return { projects }
      const project = { id: `project-${projects.length}`, ...body }
      projects.push(project)
      return { project }
    },
    sync: async () => {
      snapshots.push(publicProjectRoots(await store.listProjectRoots()))
      return { ok: true }
    },
  }
  return { args, projects, snapshots, root, home, store, workspaces }
}

test('folder-first: cancel, rejected root and account switch leave no project or authorization', async t => {
  const { args, projects, snapshots, home, store, workspaces } = await fixture(t)
  assert.equal(await openFolderProject({ ...args, pick: () => null }), null)
  assert.equal((await openFolderProject({ ...args, pick: () => home })).ok, false)
  assert.equal(await openFolderProject({ ...args, isCurrent: () => false }), null)
  assert.deepEqual(projects, [])
  assert.deepEqual(snapshots, [])
  assert.deepEqual(await store.listProjectRoots(), [])
  assert.deepEqual(await workspaces.getRoots(), [])
})

test('folder-first: validated selection, then durable binding, then sync; same path opens without another POST', async t => {
  const { args, projects, snapshots, root, home, store } = await fixture(t)
  const opened = await openFolderProject(args)
  assert.deepEqual(opened, { ok: true, projectId: 'project-0', action: 'open', folderName: '论文' })
  assert.deepEqual(projects, [{ id: 'project-0', name: '论文' }])
  assert.equal(await store.getProjectPath(opened.projectId), (await validateProjectRoot(root)).root)
  assert.deepEqual(snapshots, [[{ project_id: 'project-0', folder_name: '论文', path: '论文' }]])
  projects[0].name = '已重命名'
  assert.deepEqual(await openFolderProject(args), opened)
  assert.equal(projects.length, 1)
  assert.equal(projects[0].name, '已重命名')
  const other = path.join(home, 'second', '论文')
  await mkdir(other, { recursive: true })
  const different = await openFolderProject({ ...args, pick: () => other })
  assert.notEqual(different.projectId, opened.projectId)
})

test('folder-first: a sync failure never opens a cloud draft, retry uses the same ID', async t => {
  const { args, projects, store } = await fixture(t)
  const failed = await openFolderProject({ ...args, sync: async () => ({ ok: false }) })
  assert.equal(failed.ok, false)
  assert.match(failed.message, /未能同步/)
  assert.equal((await store.listProjectRoots()).length, 1)
  assert.equal((await openFolderProject(args)).projectId, 'project-0')
  assert.equal(projects.length, 1)
})

test('folder-first: Windows path equivalence, deleted bindings, account fence while loading metadata', async t => {
  const { args, home } = await fixture(t)
  const store = createProjectRootsStore({ filePath: path.join(home, 'win.json'), platform: 'win32' })
  const folder = 'D:\\work\\Demo'
  await store.bindProject('deleted', folder)
  await store.bindProject('still-live', folder)
  const win = { ...args, store, platform: 'win32', authorize: () => ({ ok: true, path: folder.toLowerCase() }) }
  const request = () => ({ projects: [{ id: 'still-live' }] })
  assert.equal((await openFolderProject({ ...win, request })).projectId, 'still-live')
  let current = true
  assert.equal(await openFolderProject({
    ...win, request: () => { current = false; return request() },
    isCurrent: () => current,
    sync: () => assert.fail('must not write after account switch'),
  }), null)
})

test('only the pinned page can request the folder picker; no renderer-supplied directories or project IDs', () => {
  const origin = 'https://claudeai.chat'
  const targetUrl = `${origin}/__desktop/open-folder-project`
  const open = (currentUrl, suffix = '') => classifyDesktopShellTrigger({ currentUrl, targetUrl: targetUrl + suffix })
  assert.deepEqual(open(origin), { action: 'open-folder-project' })
  assert.equal(open(origin, '?projectId=anything'), null)
  assert.equal(open(origin, '?path=anything'), null)
  assert.equal(open('https://example.org/'), null)
})
