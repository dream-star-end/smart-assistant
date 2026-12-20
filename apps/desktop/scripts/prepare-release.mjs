import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PINNED_APP_ORIGIN, validateProfileOrigin } from '../src/security-policy.mjs'

export function personalReleaseTag(version, origin) {
  if (!origin?.startsWith('https://') || validateProfileOrigin(origin) !== origin ||
      new URL(origin).hostname === new URL(PINNED_APP_ORIGIN).hostname) {
    throw new Error('Expected a canonical HTTPS personal site origin')
  }
  return `desktop-v${version}-personal-${createHash('sha256').update(origin).digest('hex').slice(0, 16)}`
}

export function targetForTag(tag, version, origin) {
  if (tag === `desktop-v${version}`) return { edition: 'commercial', origin: PINNED_APP_ORIGIN }
  if (tag !== personalReleaseTag(version, origin)) throw new Error('Desktop tag, package version or site mismatch')
  return { edition: 'personal', origin }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const origin = process.env.CLARVY_PERSONAL_ORIGIN
  if (process.argv[2] === '--print-tag') {
    console.log(personalReleaseTag(version, origin))
  } else {
    const target = targetForTag(process.argv[2], version, origin)
    if (target.edition === 'personal') {
      const res = await fetch(`${target.origin}/api/client/bootstrap`, {
        redirect: 'error', signal: AbortSignal.timeout(15000),
      })
      if (!res.ok || (await res.json()).deployEnv !== 'dogfood') {
        throw new Error('Personal desktop target did not identify as dogfood')
      }
    }
    await writeFile(new URL('../src/install-target.mjs', import.meta.url),
      `export const installTarget = Object.freeze(${JSON.stringify(target)})\n`)
    console.log('Desktop installer target verified:', target.edition)
  }
}
