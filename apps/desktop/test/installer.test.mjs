import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { inspectInstalledApp, prepareNativeInstall } from '../src/installer.mjs'
import { inspectMacSigner, prepareMacReplacement } from '../src/installerMac.mjs'

const exec = promisify(execFile)
const signer = 'A'.repeat(64)

async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'clarvy upgrade-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function windows(t) {
  const dir = await fixture(t)
  const fileName = 'Clarvy-Setup-0.7.1-x64.exe'
  const filePath = path.join(dir, fileName)
  const data = Buffer.from('nsis test')
  await writeFile(filePath, data)
  const sha256 = createHash('sha256').update(data).digest('hex')
  const state = { targetVersion: '0.7.1', expectedSha256: sha256, actualSha256: sha256, filePath, verified: true }
  const release = {
    fileName, sha256, size: data.length, platformKey: 'win32-x64', signed: true, origin: 'https://claudeai.chat',
    currentVersion: '0.7.0', latestVersion: '0.7.1', canDownloadInApp: true, newerRelease: true, commercialFeed: true,
    installerUrl: `https://claudeai.chat/desktop-downloads/0.7.1/${fileName}`,
  }
  const automatic = { currentVersion: '0.7.0', isPackaged: true, release }
  const runtime = {
    platform: 'win32', arch: 'x64', executable: String.raw`C:\Users\Jane Doe\Apps\Clarvy\Clarvy.exe`,
    run: async (file, args, { env }) => {
      assert.match(file, /WindowsPowerShell.*powershell.exe$/)
      assert.doesNotMatch(args.join(' '), /-ExecutionPolicy|Bypass/i)
      assert.ok(!args.join(' ').includes(filePath))
      const candidate = env.CLARVY_VERIFY_PATH === filePath
      assert.equal(env.CLARVY_VERIFY_VERSION, candidate ? '0.7.1' : '')
      return { stdout: signer + (candidate ? ' False' : ' True') }
    },
  }
  return { state, automatic, release, runtime }
}

test('only a signed in-place upgrade launches assisted NSIS silently at its installed path', async t => {
  const { state, automatic, runtime } = await windows(t)
  assert.deepEqual(await inspectInstalledApp(automatic, runtime), { status: 'trusted' })
  const plan = await prepareNativeInstall({ state, automatic }, runtime)
  assert.equal(plan.file, state.filePath)
  assert.deepEqual(plan.args, ['--updated', '/S', '--force-run', '/currentuser'])
  assert.equal(plan.options.env.CLARVY_UPDATE_DIR, path.win32.dirname(runtime.executable))
  const nsis = await readFile(new URL('../build/installer.nsh', import.meta.url), 'utf8')
  assert.match(nsis, /!macro customCheckAppRunning/)
  assert.match(nsis, /CLARVY_UPDATE_DIR/)
  assert.match(nsis, /GetProcessesByName/)
  assert.doesNotMatch(nsis, /taskkill|Stop-Process|KillProcess|TerminateProcess/i)
})

test('auto install rejects downgrade, mismatched metadata, alternate origin, wrong architecture or publisher', async t => {
  const { state, automatic, release, runtime } = await windows(t)
  for (const patch of [
    { latestVersion: '0.7.0' }, { currentVersion: '0.8.0' }, { signed: false }, { size: null }, { commercialFeed: false },
    { size: release.size + 1 }, { platformKey: 'win32-ia32' }, { sha256: 'a'.repeat(64) },
    { installerUrl: `${release.installerUrl}?other` }, { origin: 'https://example.org' },
    { fileName: `../${release.fileName}` }, { canDownloadInApp: false },
  ]) {
    await assert.rejects(prepareNativeInstall({ state, automatic: { ...automatic, release: { ...release, ...patch } } }, runtime))
  }
  await assert.rejects(prepareNativeInstall({ state, automatic: { ...automatic, isPackaged: false } }, runtime))
  for (const installed of ['unsigned', `${signer} False`, 'invalid', `${'B'.repeat(64)} True`]) {
    const rt = { ...runtime, run: async (_, __, { env }) => ({
      stdout: env.CLARVY_VERIFY_PATH === state.filePath ? `${signer} False` : installed,
    }) }
    await assert.rejects(prepareNativeInstall({ state, automatic }, rt))
  }
})

test('unsigned users retain an explicit manual path; bad signatures never downgrade to it', async t => {
  const { state, automatic, release, runtime } = await windows(t)
  const unsigned = { ...runtime, run: async () => ({ stdout: 'unsigned' }) }
  assert.deepEqual(await inspectInstalledApp(automatic, unsigned), { status: 'unsigned' })
  assert.equal(await prepareNativeInstall({ state, manualRelease: { ...release, signed: false } }, unsigned), null)
  await assert.rejects(prepareNativeInstall({ state, manualRelease: release }, unsigned))
  const invalid = { ...runtime, run: async () => { throw new Error('Bad signature') } }
  assert.deepEqual(await inspectInstalledApp(automatic, invalid), { status: 'invalid' })
  await assert.rejects(prepareNativeInstall({ state, manualRelease: { ...release, signed: false } }, invalid))
})

const team = 'ABCDEF1234'
const developerId = `Identifier=chat.claudeai.clarvy\nTeamIdentifier=${team}\nAuthority=Developer ID Application: Clarvy`
test('Mac rejects Gatekeeper failures and invalid ad hoc seals while recognizing unsigned releases', async () => {
  const unsigned = async () => { throw Object.assign(new Error(), { code: 1, stderr: 'app: code object is not signed at all\n' }) }
  assert.equal((await inspectMacSigner('app', false, unsigned)).status, 'unsigned')
  assert.equal((await inspectMacSigner('app', false, async () => ({ stderr: 'Signature=adhoc' }))).status, 'unsigned')
  await assert.rejects(inspectMacSigner('app', false, async (_, args) => {
    if (args.includes('--verify')) throw new Error('modified')
    return { stderr: 'Signature=adhoc' }
  }), /modified/)
  await assert.rejects(inspectMacSigner('app', false, async file => {
    if (file.endsWith('spctl')) throw new Error('refused')
    return { stderr: developerId }
  }), /refused/)
})

test('real macOS replacement helper swaps only after validating the staged app and restores on launch failure',
  { skip: process.platform === 'win32' }, async t => {
    for (const scenario of ['success', 'refused', 'launch-error', 'wrong-cpu', 'wrong-team', 'wrong-version']) {
      const dir = await fixture(t)
      const app = path.join(dir, 'Clarvy.app')
      await mkdir(app)
      await writeFile(path.join(app, 'marker'), 'old')
      const calls = []
      const run = async (file, args) => {
        calls.push([file, ...args])
        if (args[0] === 'attach') {
          const source = path.join(args.at(-2), 'Clarvy.app')
          await mkdir(path.join(source, 'Contents/MacOS'), { recursive: true })
          await writeFile(path.join(source, 'marker'), 'new')
          const magic = scenario === 'wrong-cpu' ? 'cffaedfe07000001' : 'cffaedfe0c000001'
          await writeFile(path.join(source, 'Contents/MacOS/Clarvy'), Buffer.from(magic, 'hex'))
        }
        if (file.endsWith('ditto')) await cp(args.at(-2), args.at(-1), { recursive: true })
        return { stdout: scenario === 'wrong-version' ? '0.7.0' : '0.7.1',
          stderr: scenario === 'wrong-team' ? developerId.replace(team, 'ABCD123456') : developerId }
      }
      const prepare = () => prepareMacReplacement({ file: '/image.dmg', app, signer: team, version: '0.7.1', arch: 'arm64' }, run)
      if (scenario.startsWith('wrong')) {
        await assert.rejects(prepare(), { code: 'UPDATE_TRUST_FAILED' })
      } else {
        const plan = await prepare()
        assert.equal(await readFile(path.join(app, 'marker'), 'utf8'), 'old')
        const args = [...plan.args]
        assert.match(args.at(-1), /^=identifier "chat\.claudeai\.clarvy"/)
        // Simulate an exited parent and the two Darwin-only commands. All
        // filesystem operations run in the original /bin/sh helper.
        args[5] = '2147483647'
        args[1] = `codesign() { ${scenario === 'refused' ? 'return 1' : 'return 0'}; }
open() { if [ "$1" = -n ]; then ${scenario === 'launch-error' ? 'return 1' : 'return 0'}; fi; return 0; }
${args[1]}`
        const result = exec(plan.file, args, plan.options)
        if (scenario === 'success') {
          await result
          await assert.rejects(lstat(args[4]), { code: 'ENOENT' })
        } else {
          await assert.rejects(result, { code: 1 })
        }
      }
      assert.equal(await readFile(path.join(app, 'marker'), 'utf8'), scenario === 'success' ? 'new' : 'old')
      assert.ok(calls.some(c => c.includes('detach')))
      assert.ok(calls.some(c => c.includes('--assess')))
    }
  })
