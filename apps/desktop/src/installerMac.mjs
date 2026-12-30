import { lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import path from 'node:path'

const bundleId = 'chat.claudeai.clarvy'
const locale = { env: { ...process.env, LC_ALL: 'C' } }

export async function inspectMacSigner(file, image, run) {
  let details
  try {
    details = (await run('/usr/bin/codesign', ['--display', '--verbose=4', file], locale)).stderr
  } catch (err) {
    if (err.code === 1 && /: code object is not signed at all\s*$/.test(err.stderr)) return { status: 'unsigned' }
    throw err
  }
  const verify = ['--verify', '--strict', ...(image ? [] : ['--deep']), file]
  await run('/usr/bin/codesign', verify, locale)
  // Ad-hoc arm64 builds have integrity checks but no authenticated publisher.
  if (/^Signature=adhoc$/m.test(details)) return { status: 'unsigned' }
  const signer = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(details)?.[1]
  if (!signer || !/^Authority=Developer ID Application:/m.test(details) ||
      (!image && /^Identifier=(.+)$/m.exec(details)?.[1] !== bundleId)) throw new Error('Invalid Developer ID')
  const type = image ? ['open', '--context', 'context:primary-signature'] : ['execute']
  await run('/usr/sbin/spctl', ['--assess', '--type', ...type, file], locale)
  return { status: 'trusted', signer }
}

async function verifyBundle(bundle, { version, arch, signer }, run) {
  const executable = path.join(bundle, 'Contents/MacOS/Clarvy')
  if (await realpath(executable) !== executable) throw new Error('Unexpected bundle path')
  const identity = await inspectMacSigner(bundle, false, run)
  if (identity.signer !== signer) throw new Error('Wrong bundle publisher')
  const plist = path.join(bundle, 'Contents/Info.plist')
  const { stdout } = await run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', plist])
  if (stdout.trim() !== version) throw new Error('Wrong bundle version')
  // Thin 64-bit Mach-O, matching scripts/verify-installers.mjs. No Xcode dependency.
  const handle = await open(executable, 'r')
  try {
    const magic = Buffer.alloc(8)
    await handle.read(magic, 0, magic.length, 0)
    if (magic.toString('hex') !== (arch === 'arm64' ? 'cffaedfe0c000001' : 'cffaedfe07000001')) {
      throw new Error('Wrong bundle architecture')
    }
  } finally {
    await handle.close()
  }
}

// The helper contains no interpolated paths. It runs unprivileged, waits for
// natural exit and retains the old bundle until LaunchServices accepts the new one.
// Never delete a backup if either restoring move fails.
export const MAC_SWAP = `
set -eu
app=$1
stage=$2
old="$stage/previous.app"
next="$stage/Clarvy.app"
n=0
while kill -0 "$3" 2>/dev/null; do
  n=$((n + 1))
  [ "$n" -le 240 ] || exit 1
  sleep 0.25
done
[ -d "$app" ] && [ ! -L "$app" ] && [ -d "$next" ] && [ ! -L "$next" ] || exit 1
[ ! -e "$old" ] && [ ! -L "$old" ] || exit 1
if ! codesign --verify --strict -R "$4" "$next" || ! mv "$app" "$old"; then
  open "$app"
  exit 1
fi
if mv "$next" "$app"; then
  if open -n "$app"; then
    rm -r "$old"
    rmdir "$stage"
    exit 0
  fi
  mv "$app" "$next"
fi
mv "$old" "$app"
open "$app"
exit 1
`

export async function prepareMacReplacement({ file, app, signer, version, arch }, run) {
  let stage
  let mounted = false
  const cleanup = async () => {
    if (stage && !mounted) await rm(stage, { recursive: true, force: true })
  }
  try {
    // Same-volume rename, no privilege prompt, no writes to the running app.
    stage = await mkdtemp(path.join(path.dirname(app), '.clarvy-update-'))
    const mount = path.join(stage, 'image')
    const source = path.join(mount, 'Clarvy.app')
    const next = path.join(stage, 'Clarvy.app')
    await mkdir(mount)
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, file])
    mounted = true
    try {
      if (!(await lstat(source)).isDirectory()) throw new Error('Missing application')
      await run('/usr/bin/ditto', ['--rsrc', '--extattr', source, next], { timeout: 180_000 })
    } finally {
      await run('/usr/bin/hdiutil', ['detach', mount])
      mounted = false
    }
    await rm(mount, { recursive: true, force: true })
    try {
      await verifyBundle(next, { version, arch, signer }, run)
    } catch {
      throw Object.assign(new Error('Untrusted application'), { code: 'UPDATE_TRUST_FAILED' })
    }
    // codesign -R treats a parameter without the leading '=' as a filename.
    const requirement = `=identifier "${bundleId}" and anchor apple generic and certificate leaf[subject.OU] = "${signer}"`
    return {
      file: '/bin/sh', args: ['-c', MAC_SWAP, 'clarvy-update', app, stage, String(process.pid), requirement],
      options: { cwd: '/', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME } },
      cleanup,
    }
  } catch (err) {
    await cleanup().catch(() => {})
    if (err.code === 'UPDATE_TRUST_FAILED') throw err
    throw Object.assign(new Error('Failed to stage update'), { code: 'UPDATE_PREPARE_FAILED' })
  }
}
