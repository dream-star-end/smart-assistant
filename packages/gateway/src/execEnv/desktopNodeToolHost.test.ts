import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DESKTOP_NODE_TOOL_NAMES,
  DesktopNodeToolHost,
  isDesktopExecEnvEnabled,
  parseWorkspaceAddDirs,
} from './desktopNodeToolHost.js'
import { createRemoteToolHost } from './remoteToolHost.js'
import { StandbyRemoteToolHostPool } from './remoteToolHostPool.js'
import { resolveLaneStandbyPool } from '../remotePool/remoteToolHostLifecycle.js'

const ID = (toolUseId: string) => ({
  nativeSessionId: 'sess-desktop-test',
  turnKey: 'a'.repeat(64),
  toolUseId,
})

async function createTestWorkspace(): Promise<{
  readonly base: string
  readonly workspace: string
  readonly extraDir: string
  readonly outsideDir: string
  readonly cleanup: () => Promise<void>
}> {
  const base = await mkdtemp(join(tmpdir(), 'oc-desktop-toolhost-'))
  const workspace = join(base, 'ws')
  const extraDir = join(base, 'extra')
  const outsideDir = join(base, 'ws-outside')
  await mkdir(workspace, { recursive: true })
  await mkdir(extraDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  return {
    base,
    workspace,
    extraDir,
    outsideDir,
    cleanup: () => rm(base, { recursive: true, force: true }),
  }
}

describe('DesktopNodeToolHost', () => {
  it('exposes the 6 core tools and respects disallowedTools', async () => {
    const { workspace, cleanup } = await createTestWorkspace()
    try {
      const host = new DesktopNodeToolHost(
        { cwd: workspace, mcpConfigPath: null, settingsPath: null, disallowedTools: ['Bash'] },
        undefined,
        { OPENCLAUDE_ENGINE_CWD: workspace },
      )
      const tools = await host.tools()
      assert.deepEqual(
        tools.map((t) => t.name),
        DESKTOP_NODE_TOOL_NAMES.filter((n) => n !== 'Bash'),
      )
      const denied = await host.execute('Bash', { command: 'echo hi' }, ID('call-disallowed'))
      assert.equal(denied.isError, true)
      assert.match(String(denied.content[0]?.text), /not available/i)
      await host.close()
    } finally {
      await cleanup()
    }
  })

  it('executes Read, Write, Edit, Glob, Grep, and Bash inside workspace', async () => {
    const { workspace, extraDir, cleanup } = await createTestWorkspace()
    try {
      await mkdir(join(workspace, 'src'), { recursive: true })
      await mkdir(join(workspace, '.git'), { recursive: true })
      await mkdir(join(workspace, 'node_modules', 'pkg'), { recursive: true })
      await writeFile(join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
      await writeFile(join(workspace, 'node_modules', 'pkg', 'index.ts'), 'export const ignored = 1\n', 'utf8')
      await writeFile(join(extraDir, 'shared.txt'), 'extra-dir-content\n', 'utf8')

      const host = new DesktopNodeToolHost(
        { cwd: workspace, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
        undefined,
        {
          OPENCLAUDE_ENGINE_CWD: workspace,
          OPENCLAUDE_ADD_DIRS: JSON.stringify([extraDir]),
          PATH: process.env.PATH,
        },
      )

      // Write (creates nested parent dir inside workspace)
      const writeRes = await host.execute(
        'Write',
        { file_path: 'src/nested/hello.ts', content: 'line1\nfoo bar\nfoo baz\nline4\n' },
        ID('call-write'),
      )
      assert.equal(writeRes.isError, false)

      // Read with offset & limit
      const readRes = await host.execute(
        'Read',
        { file_path: 'src/nested/hello.ts', offset: 2, limit: 2 },
        ID('call-read'),
      )
      assert.equal(readRes.isError, false)
      assert.match(String(readRes.content[0]?.text), /^2\tfoo bar\n3\tfoo baz/)

      // Read from OPENCLAUDE_ADD_DIRS
      const extraRead = await host.execute(
        'Read',
        { file_path: join(extraDir, 'shared.txt') },
        ID('call-read-extra'),
      )
      assert.equal(extraRead.isError, false)
      assert.match(String(extraRead.content[0]?.text), /extra-dir-content/)

      // Edit fails when ambiguous without replace_all
      const ambiguousEdit = await host.execute(
        'Edit',
        { file_path: 'src/nested/hello.ts', old_string: 'foo', new_string: 'qux' },
        ID('call-edit-ambiguous'),
      )
      assert.equal(ambiguousEdit.isError, true)
      assert.match(String(ambiguousEdit.content[0]?.text), /matched 2 times/)

      // Edit succeeds with replace_all
      const editRes = await host.execute(
        'Edit',
        { file_path: 'src/nested/hello.ts', old_string: 'foo', new_string: 'qux', replace_all: true },
        ID('call-edit-all'),
      )
      assert.equal(editRes.isError, false)
      const afterEdit = await readFile(join(workspace, 'src/nested/hello.ts'), 'utf8')
      assert.equal(afterEdit, 'line1\nqux bar\nqux baz\nline4\n')

      // Glob finds nested .ts and skips .git & node_modules
      const globRes = await host.execute('Glob', { pattern: '**/*.ts' }, ID('call-glob'))
      assert.equal(globRes.isError, false)
      const globText = String(globRes.content[0]?.text)
      assert.match(globText, /hello\.ts/)
      assert.doesNotMatch(globText, /node_modules/)
      assert.doesNotMatch(globText, /\.git/)

      // Grep content + case-insensitive
      const grepRes = await host.execute(
        'Grep',
        { pattern: 'QUX', '-i': true, output_mode: 'content' },
        ID('call-grep'),
      )
      assert.equal(grepRes.isError, false)
      assert.match(String(grepRes.content[0]?.text), /hello\.ts:2:qux bar/)
      assert.match(String(grepRes.content[0]?.text), /hello\.ts:3:qux baz/)

      // Bash executes inside workspace cwd
      const bashRes = await host.execute('Bash', { command: 'printf "hello-from-bash"' }, ID('call-bash'))
      assert.equal(bashRes.isError, false)
      assert.equal(String(bashRes.content[0]?.text), 'hello-from-bash')

      await host.close()
    } finally {
      await cleanup()
    }
  })

  it('rejects workspace escapes via .., sibling prefix, symlinks, and dangling symlinks', async () => {
    const { workspace, outsideDir, cleanup } = await createTestWorkspace()
    try {
      const secretFile = join(outsideDir, 'secret.txt')
      await writeFile(secretFile, 'TOP_SECRET', 'utf8')
      await symlink(secretFile, join(workspace, 'escape-file.txt'))
      await symlink(outsideDir, join(workspace, 'escape-dir'))
      await symlink(join(outsideDir, 'dangling-target.txt'), join(workspace, 'dangling-link.txt'))

      const host = new DesktopNodeToolHost(
        { cwd: workspace, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
        undefined,
        { OPENCLAUDE_ENGINE_CWD: workspace, PATH: process.env.PATH },
      )

      // .. traversal read & write
      const travRead = await host.execute('Read', { file_path: '../ws-outside/secret.txt' }, ID('c1'))
      assert.equal(travRead.isError, true)
      assert.match(String(travRead.content[0]?.text), /boundary violation/i)

      const travWrite = await host.execute(
        'Write',
        { file_path: '../ws-outside/pwn.txt', content: 'bad' },
        ID('c2'),
      )
      assert.equal(travWrite.isError, true)
      assert.match(String(travWrite.content[0]?.text), /boundary violation/i)

      // Symlink pointing to outside file
      const symRead = await host.execute('Read', { file_path: 'escape-file.txt' }, ID('c3'))
      assert.equal(symRead.isError, true)
      assert.match(String(symRead.content[0]?.text), /boundary violation/i)

      // Write through symlinked directory pointing outside workspace
      const symDirWrite = await host.execute(
        'Write',
        { file_path: 'escape-dir/sub/new.txt', content: 'bad' },
        ID('c4'),
      )
      assert.equal(symDirWrite.isError, true)
      assert.match(String(symDirWrite.content[0]?.text), /boundary violation/i)

      // Write through dangling symlink pointing outside workspace
      const danglingWrite = await host.execute(
        'Write',
        { file_path: 'dangling-link.txt', content: 'bad' },
        ID('c5'),
      )
      assert.equal(danglingWrite.isError, true)
      assert.match(String(danglingWrite.content[0]?.text), /boundary violation/i)

      // Glob must not follow symlinked dir outside workspace
      const globRes = await host.execute('Glob', { pattern: '**/*' }, ID('c6'))
      assert.doesNotMatch(String(globRes.content[0]?.text), /secret\.txt/)

      // Bash rejects cwd outside workspace
      const bashOutside = await host.execute(
        'Bash',
        { command: 'pwd', cwd: outsideDir },
        ID('c7'),
      )
      assert.equal(bashOutside.isError, true)
      assert.match(String(bashOutside.content[0]?.text), /boundary violation/i)

      await host.close()
    } finally {
      await cleanup()
    }
  })

  it('enforces onPermission allow and deny for Write, Edit, and Bash (and skips for Read)', async () => {
    const { workspace, cleanup } = await createTestWorkspace()
    try {
      const target = join(workspace, 'perm.txt')
      await writeFile(target, 'initial', 'utf8')
      const seenTools: string[] = []
      let decision: 'allow' | 'deny' = 'deny'

      const host = new DesktopNodeToolHost(
        { cwd: workspace, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
        async (req) => {
          seenTools.push(String(req.tool_name))
          return decision === 'allow'
            ? { behavior: 'allow' }
            : { behavior: 'deny', message: 'User rejected tool' }
        },
        { OPENCLAUDE_ENGINE_CWD: workspace, PATH: process.env.PATH },
      )

      // Read does not invoke onPermission
      const readRes = await host.execute('Read', { file_path: 'perm.txt' }, ID('p-read'))
      assert.equal(readRes.isError, false)
      assert.deepEqual(seenTools, [])

      // Write denied
      const deniedWrite = await host.execute(
        'Write',
        { file_path: 'perm.txt', content: 'overwritten' },
        ID('p-write-deny'),
      )
      assert.equal(deniedWrite.isError, true)
      assert.match(String(deniedWrite.content[0]?.text), /User rejected tool/)
      assert.equal(await readFile(target, 'utf8'), 'initial')

      // Edit denied
      const deniedEdit = await host.execute(
        'Edit',
        { file_path: 'perm.txt', old_string: 'initial', new_string: 'changed' },
        ID('p-edit-deny'),
      )
      assert.equal(deniedEdit.isError, true)
      assert.equal(await readFile(target, 'utf8'), 'initial')

      // Bash denied
      const deniedBash = await host.execute('Bash', { command: 'echo should-not-run' }, ID('p-bash-deny'))
      assert.equal(deniedBash.isError, true)
      assert.deepEqual(seenTools, ['Write', 'Edit', 'Bash'])

      // Allow Write, Edit, Bash
      decision = 'allow'
      const allowWrite = await host.execute(
        'Write',
        { file_path: 'perm.txt', content: 'allowed-v1' },
        ID('p-write-allow'),
      )
      assert.equal(allowWrite.isError, false)
      assert.equal(await readFile(target, 'utf8'), 'allowed-v1')

      const allowEdit = await host.execute(
        'Edit',
        { file_path: 'perm.txt', old_string: 'v1', new_string: 'v2' },
        ID('p-edit-allow'),
      )
      assert.equal(allowEdit.isError, false)
      assert.equal(await readFile(target, 'utf8'), 'allowed-v2')

      const allowBash = await host.execute('Bash', { command: 'printf ok' }, ID('p-bash-allow'))
      assert.equal(allowBash.isError, false)
      assert.equal(String(allowBash.content[0]?.text), 'ok')

      await host.close()
    } finally {
      await cleanup()
    }
  })

  it('aborts a long-running Bash command via cancelToolCall and kills process tree', async () => {
    const { workspace, cleanup } = await createTestWorkspace()
    try {
      const host = new DesktopNodeToolHost(
        { cwd: workspace, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
        undefined,
        { OPENCLAUDE_ENGINE_CWD: workspace, PATH: process.env.PATH },
      )
      const marker = join(workspace, 'sleeper.pid')
      await writeFile(join(workspace, 'sleeper.cjs'), [
        "require('node:fs').writeFileSync('sleeper.pid', String(process.pid))",
        'setTimeout(() => {}, 30_000)',
      ].join('\n'))
      const started = Date.now()
      const callPromise = host.execute(
        'Bash',
        { command: 'node sleeper.cjs; echo finished' },
        ID('call-long-sleep'),
      )
      let pid = 0
      while (!pid && Date.now() - started < 5_000) {
        pid = Number(await readFile(marker, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
          return ''
        }))
        if (!pid) await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(Number.isInteger(pid) && pid > 1, 'Bash descendant must be running before cancel')
      process.kill(pid, 0)
      assert.equal(host.cancelToolCall('call-long-sleep', 'user_abort'), true)
      await assert.rejects(() => callPromise, /CC5_TOOLHOST_CALL_CANCELLED/)
      for (;;) {
        try {
          process.kill(pid, 0)
        } catch (err) {
          assert.equal((err as NodeJS.ErrnoException).code, 'ESRCH')
          break
        }
        // An orphaned zombie may await reaping by container PID 1 but can no longer execute.
        if (process.platform === 'linux') {
          try {
            const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
            if (/\) Z /.test(stat)) break
          } catch (err) {
            // Reaped before open (ENOENT) or during read (ESRCH). Require the next PID probe to confirm.
            const code = (err as NodeJS.ErrnoException).code
            if (code !== 'ENOENT' && code !== 'ESRCH') throw err
          }
        }
        assert.ok(Date.now() - started < 5_000, 'Bash descendant survived cancellation')
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(Date.now() - started < 5_000, 'cancelled Bash should settle promptly')
      await host.close()
    } finally {
      await cleanup()
    }
  })

  it('auto-selects DesktopNodeToolHost and disables standby pool when OPENCLAUDE_DESKTOP_EXEC_ENV=1', async () => {
    const { workspace, cleanup } = await createTestWorkspace()
    try {
      assert.equal(isDesktopExecEnvEnabled({ OPENCLAUDE_DESKTOP_EXEC_ENV: '1' }), true)
      assert.equal(isDesktopExecEnvEnabled({}), false)
      assert.deepEqual(parseWorkspaceAddDirs('/a:/b', ':'), ['/a', '/b'])
      assert.deepEqual(parseWorkspaceAddDirs('["/x","/y"]'), ['/x', '/y'])

      const desktopEnv: NodeJS.ProcessEnv = {
        OPENCLAUDE_DESKTOP_EXEC_ENV: '1',
        OPENCLAUDE_ENGINE_CWD: workspace,
      }
      const host = createRemoteToolHost(
        workspace,
        'lc-test',
        { cwd: workspace, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
        undefined,
        desktopEnv,
      )
      assert.ok(host instanceof DesktopNodeToolHost)
      assert.equal(resolveLaneStandbyPool({}, desktopEnv), undefined)
      const pool = new StandbyRemoteToolHostPool()
      assert.equal(await pool.prewarm(workspace, desktopEnv), false)
      await pool.dispose()
      await host.close()
    } finally {
      await cleanup()
    }
  })
})
