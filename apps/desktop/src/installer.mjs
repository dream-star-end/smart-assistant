import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { installTarget } from './install-target.mjs'
import { inspectMacSigner, prepareMacReplacement } from './installerMac.mjs'
import { PINNED_APP_ORIGIN } from './security-policy.mjs'
import { installationMode } from './updateFlow.mjs'

const execute = promisify(execFile)
const system = {
  platform: process.platform, arch: process.arch, executable: process.execPath, home: homedir(),
  run: (file, args, options) => execute(file, args, { timeout: 60_000, windowsHide: true, ...options }),
}

// The registry key is electron-builder's default UUIDv5 for chat.claudeai.clarvy.
// Keep paths out of shell syntax. Check the leaf cert itself, not the signed flag
// from the manifest or a publisher display name shared by unrelated certificates.
const WINDOWS_CHECK = String.raw`
$ErrorActionPreference = 'Stop'
$file = $env:CLARVY_VERIFY_PATH
$sig = Get-AuthenticodeSignature -LiteralPath $file
if ($sig.Status -eq 'NotSigned') { 'unsigned'; exit 0 }
if ($sig.Status -ne 'Valid' -or !$sig.SignerCertificate -or !$sig.TimeStamperCertificate) { exit 1 }
$info = (Get-Item -LiteralPath $file).VersionInfo
if ($info.ProductName -ne 'Clarvy') { exit 1 }
if ($env:CLARVY_VERIFY_VERSION -and $info.ProductVersion -ne $env:CLARVY_VERIFY_VERSION) { exit 1 }
$key = '\Software\3702d36a-6418-5cd3-b013-2827a0050d08'
$dir = [Microsoft.Win32.Registry]::GetValue('HKEY_CURRENT_USER' + $key, 'InstallLocation', $null)
$machine = [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE' + $key, 'InstallLocation', $null)
$inPlace = !$machine -and $dir -and ([IO.Path]::Combine($dir, 'Clarvy.exe') -eq $file)
$sha = [Security.Cryptography.SHA256]::Create()
$cert = [BitConverter]::ToString($sha.ComputeHash($sig.SignerCertificate.RawData)).Replace('-', '')
Write-Output ($cert + ' ' + $inPlace.ToString())
`

async function inspectWindowsSigner(file, version, runtime) {
  const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await runtime.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_CHECK], {
    env: { ...process.env, CLARVY_VERIFY_PATH: file, CLARVY_VERIFY_VERSION: version || '' },
  })
  if (stdout.trim() === 'unsigned') return { status: 'unsigned' }
  const match = /^([A-F0-9]{64}) (True|False)$/.exec(stdout.trim())
  if (!match) throw new Error('Invalid Authenticode check')
  return { status: 'trusted', signer: match[1], inPlace: match[2] === 'True' }
}

async function installedIdentity(isPackaged, runtime) {
  const { platform, executable, home } = runtime
  if (!isPackaged || !['win32', 'darwin'].includes(platform)) return { status: 'unsupported' }
  if (platform === 'win32') {
    if (path.win32.basename(executable) !== 'Clarvy.exe') return { status: 'unsupported' }
    const identity = await inspectWindowsSigner(executable, null, runtime)
    if (identity.signer && !identity.inPlace) return { ...identity, status: 'unsupported' }
    return identity
  }
  const app = path.resolve(executable, '../../..')
  const identity = await inspectMacSigner(app, false, runtime.run)
  if (!identity.signer) return identity
  const parent = path.dirname(app)
  if (!['/Applications', path.join(home, 'Applications')].includes(parent) ||
      executable !== path.join(parent, 'Clarvy.app/Contents/MacOS/Clarvy') ||
      await realpath(executable) !== executable) return { ...identity, status: 'unsupported' }
  try {
    await access(parent, constants.W_OK)
  } catch {
    return { ...identity, status: 'unsupported' }
  }
  return { ...identity, app }
}

// For presentation only. Re-read both identities just before handing off.
export async function inspectInstalledApp({ isPackaged }, runtime = system) {
  try {
    const { status } = await installedIdentity(isPackaged, runtime)
    return { status }
  } catch {
    return { status: 'invalid' }
  }
}

function requireTrust(condition) {
  if (!condition) throw new Error('Installer not authorized')
}

export async function prepareNativeInstall({ automatic, manualRelease, state }, runtime = system) {
  const { platform, arch } = runtime
  const release = automatic?.release ?? manualRelease
  const version = release?.latestVersion
  const key = `${platform}-${arch}`
  const file = state.filePath
  const expected = {
    'win32-x64': `Clarvy-Setup-${version}-x64.exe`,
    'darwin-arm64': `Clarvy-${version}-arm64.dmg`,
    'darwin-x64': `Clarvy-${version}-x64.dmg`,
  }[key]
  requireTrust(release?.origin === PINNED_APP_ORIGIN && release.platformKey === key &&
    release.canDownloadInApp === true && release.newerRelease === true &&
    version === state.targetVersion && /^[0-9a-f]{64}$/.test(release.sha256) &&
    expected && path.basename(file) === expected && release.fileName === expected &&
    state.verified && state.actualSha256 === release.sha256 && state.expectedSha256 === release.sha256)
  const stat = await lstat(file)
  requireTrust(stat.isFile() && stat.nlink === 1 && await realpath(file) === file &&
    (release.size == null || stat.size === release.size))
  const installed = await installedIdentity(true, runtime)
  const mode = installationMode(release, installTarget, installed.status,
    automatic ? automatic.currentVersion : release.currentVersion)
  requireTrust(mode !== 'blocked')
  if (automatic) requireTrust(automatic.isPackaged === true && mode === 'automatic' && release.signed === true)
  const candidate = platform === 'win32'
    ? await inspectWindowsSigner(file, version, runtime)
    : await inspectMacSigner(file, true, runtime.run)
  // An unsigned client may explicitly open a first signed upgrade. Never fall
  // back to execution of a broken signature or a different publisher.
  if (release.signed === true || installed.signer) {
    requireTrust(candidate.status === 'trusted' && candidate.signer &&
      (!installed.signer || candidate.signer === installed.signer))
  }
  if (!automatic) return null
  if (platform === 'win32') {
    // NSIS reuses the pre-checked per-user InstallLocation; no /D override.
    return {
      file, args: ['--updated', '/S', '--force-run', '/currentuser'],
      options: { env: { ...process.env, CLARVY_UPDATE_DIR: path.win32.dirname(runtime.executable) } },
    }
  }
  return prepareMacReplacement({ file, app: installed.app, signer: installed.signer, version, arch }, runtime.run)
}
