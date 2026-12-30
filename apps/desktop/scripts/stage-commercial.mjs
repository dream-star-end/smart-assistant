// Build a promotion candidate from the commercial tag job, never from GitHub Latest.
// No production access here: publishing bytes and activating their metadata are separate.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { PINNED_APP_ORIGIN } from '../src/security-policy.mjs'

function filesFor(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected stable desktop version')
  return [
    ['win', 'WIN', 'Windows x64', `Clarvy-Setup-${version}-x64.exe`],
    ['mac', 'MAC_ARM64', 'Mac · Apple 芯片', `Clarvy-${version}-arm64.dmg`],
    ['mac', 'MAC_X64', 'Mac · Intel', `Clarvy-${version}-x64.dmg`],
  ]
}

const downloadBase = version => `${PINNED_APP_ORIGIN}/desktop-downloads/${version}/`

// Only the native verification jobs return the SHA-256 of the final signed
// installer. A requested signing mode, an uploaded hash list, or one successful
// platform on its own must never cause the public signed flags to be asserted.
export function releaseVerification(mode, { WIN, MAC_ARM64, MAC_X64 } = {}) {
  if (mode === 'unsigned' && !WIN && !MAC_ARM64 && !MAC_X64) return null
  if (mode !== 'signed' || ![WIN, MAC_ARM64, MAC_X64].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) {
    throw new Error('Expected three verified commercial installer digests or explicit unsigned mode')
  }
  return { WIN, MAC_ARM64, MAC_X64 }
}

export async function stageCommercial({ tag, version, artifacts, destination, verified = null }) {
  if (tag !== `desktop-v${version}`) throw new Error('Expected an exact commercial desktop release tag')
  const files = filesFor(version)
  const base = downloadBase(version)
  const signed = verified !== null
  const env = [`OC_DESKTOP_RELEASE_VERSION=${version}`,
    `OC_DESKTOP_WIN_SIGNED=${Number(signed)}`, `OC_DESKTOP_MAC_SIGNED=${Number(signed)}`]
  const links = []
  const stage = await mkdtemp(join(dirname(destination), `.${basename(destination)}-`))
  try {
    const dir = join(stage, 'desktop-downloads', version)
    await mkdir(dir, { recursive: true })
    for (const [os, key, label, name] of files) {
      const source = join(artifacts, os)
      const sums = await readFile(join(source, os === 'win' ? 'SHA256SUMS.txt' : 'SHA256SUMS-mac.txt'), 'utf8')
      const matches = sums.trim().split(/\r?\n/).map(line => line.split(/\s+/)).filter(parts => parts[1] === name)
      if (matches.length !== 1 || matches[0].length !== 2 || !/^[a-f0-9]{64}$/.test(matches[0][0])) {
        throw new Error(`Missing or ambiguous checksum for ${name}`)
      }
      if (!(await lstat(join(source, name))).isFile()) throw new Error(`Not a regular installer: ${name}`)
      const staged = join(dir, name)
      await copyFile(join(source, name), staged)
      const hash = createHash('sha256')
      const winHash = os === 'win' ? createHash('sha512') : null
      let size = 0
      for await (const chunk of createReadStream(staged)) {
        size += chunk.length
        hash.update(chunk)
        winHash?.update(chunk)
      }
      const digest = hash.digest('hex')
      if (!size || digest !== matches[0][0]) throw new Error(`Invalid installer: ${name}`)
      if (signed && verified?.[key] !== digest) throw new Error(`Native signature evidence mismatch: ${name}`)
      const prefix = `OC_DESKTOP_${key}`
      env.push(prefix + (os === 'win' ? '_DOWNLOAD_URL=' : '_URL=') + base + name,
        `${prefix}_SHA256=${digest}`, `${prefix}_SIZE=${size}`)
      if (winHash) env.push(`${prefix}_SHA512=${winHash.digest('base64')}`)
      links.push(`<p><a download href="./${name}">下载 ${label}</a><br><small>SHA-256：${digest}</small></p>`)
    }
    await writeFile(join(dir, 'index.html'), [
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
      `<title>从简桌面版 · ${version}</title>`,
      '<style>body{font:16px/1.6 system-ui;margin:8vh auto;max-width:42rem;padding:1rem;overflow-wrap:anywhere}small{color:#565b64}a{color:#1554bb}p{margin:1.5rem 0}</style>',
      `<h1>从简桌面版 ${version}</h1><p>${signed ? '安装包已通过系统签名验证。' : '未签名内测版，安装前请核对校验码。'}已安装？打开从简检查更新即可。</p>`,
      ...links, '</html>',
    ].join('\n'))
    // Keep the config outside the public tree. Never replace an existing non-empty destination.
    await writeFile(join(stage, 'desktop-release.env'), `${env.join('\n')}\n`)
    await rename(stage, destination)
  } finally {
    await rm(stage, { force: true, recursive: true })
  }
}

// Before promoting the environment, prove what the previous desktop actually gets.
// In particular, a redirect that eventually returns 200 is not a usable 200.
export async function verifyCommercial(directory, get = fetch) {
  const env = parseEnv(await readFile(join(directory, 'desktop-release.env'), 'utf8'))
  const version = env.OC_DESKTOP_RELEASE_VERSION
  const base = downloadBase(version)
  for (const [os, key, , name] of filesFor(version)) {
    const prefix = `OC_DESKTOP_${key}`
    const expected = Number(env[`${prefix}_SIZE`])
    const url = base + name
    if (env[prefix + (os === 'win' ? '_DOWNLOAD_URL' : '_URL')] !== url || !Number.isSafeInteger(expected) || expected <= 0) {
      throw new Error(`Invalid promotion metadata: ${name}`)
    }
    const response = await get(url, { redirect: 'error', signal: AbortSignal.timeout(300_000) })
    if (response.status !== 200 || !response.body || !/^attachment(?:;|$)/i.test(response.headers.get('content-disposition') || '')) {
      await response.body?.cancel()
      throw new Error(`Expected a direct attachment: ${name}`)
    }
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > expected) throw new Error(`Oversize download: ${name}`)
      hash.update(chunk)
    }
    if (size !== expected || env[`${prefix}_SHA256`] !== hash.digest('hex')) {
      throw new Error(`Download verification failed: ${name}`)
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const [, , tag, artifacts, destination] = process.argv
  if (tag === '--verify') await verifyCommercial(artifacts)
  else {
    const verified = releaseVerification(process.env.CLARVY_RELEASE_MODE ?? 'unsigned', {
      WIN: process.env.VERIFIED_WIN_SHA256,
      MAC_ARM64: process.env.VERIFIED_MAC_ARM64_SHA256,
      MAC_X64: process.env.VERIFIED_MAC_X64_SHA256,
    })
    await stageCommercial({ tag, version, artifacts, destination: resolve(destination), verified })
  }
}
