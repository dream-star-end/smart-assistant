/** Guard the exact installer set consumed by v5-desktop.yml, before upload. */
import { open, readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

async function bytes(file, count, offset = 0) {
  const handle = await open(file, 'r')
  try {
    const stat = await handle.stat()
    const start = offset < 0 ? stat.size + offset : offset
    if (!stat.isFile() || start < 0 || start + count > stat.size) {
      throw new Error('Empty or truncated desktop artifact: ' + file)
    }
    const buffer = Buffer.alloc(count)
    const result = await handle.read(buffer, 0, count, start)
    if (result.bytesRead !== count) throw new Error('Incomplete read: ' + file)
    return buffer
  } finally {
    await handle.close()
  }
}

async function checkMagic(file, magic, offset = 0) {
  const expected = Buffer.from(magic, 'hex')
  if (!(await bytes(file, expected.length, offset)).equals(expected)) {
    throw new Error('Unexpected format or CPU architecture: ' + file)
  }
}

export async function verifyInstallers(root, target, version) {
  const mac = target === 'mac'
  if (!mac && target !== 'win') throw new Error('Expected win or mac')
  const arches = ['arm64', 'x64']
  const expected = mac
    ? arches.flatMap(arch => ['dmg', 'zip'].map(ext => `Clarvy-${version}-${arch}.${ext}`))
    : [`Clarvy-Setup-${version}-x64.exe`]
  const filter = mac ? /^Clarvy-.*\.(zip|dmg)$/i : /^Clarvy-Setup-.*\.exe$/i
  const found = (await readdir(root)).filter(name => filter.test(name))
  for (const name of expected) {
    if (!found.includes(name)) throw new Error('Missing candidate: ' + name)
  }
  for (const name of found) {
    if (!expected.includes(name)) throw new Error('Stale or unexpected candidate: ' + name)
  }

  if (mac) {
    for (const arch of arches) {
      const base = join(root, `Clarvy-${version}-${arch}`)
      await checkMagic(base + '.zip', '504b0304')
      await checkMagic(base + '.dmg', '6b6f6c79', -512) // UDIF trailer: koly
      const dir = arch === 'arm64' ? 'mac-arm64' : 'mac'
      const app = join(root, dir, 'Clarvy.app', 'Contents', 'MacOS', 'Clarvy')
      // Mach-O MH_MAGIC_64 followed by CPU_TYPE_ARM64 or CPU_TYPE_X86_64.
      await checkMagic(app, arch === 'arm64' ? 'cffaedfe0c000001' : 'cffaedfe07000001')
    }
  } else {
    // NSIS itself can be 32-bit. Check the architecture of the payload instead.
    await checkMagic(join(root, expected[0]), '4d5a')
    const app = join(root, 'win-unpacked', 'Clarvy.exe')
    await checkMagic(app, '4d5a')
    const peOffset = (await bytes(app, 4, 0x3c)).readUInt32LE()
    await checkMagic(app, '504500006486', peOffset)
  }
  return expected
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const checked = await verifyInstallers(fileURLToPath(new URL('../release/', import.meta.url)), process.argv[2], version)
  console.log('Checked desktop candidate formats and unpacked CPU architectures:', checked.join(', '))
}
