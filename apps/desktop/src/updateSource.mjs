import { createHash } from 'node:crypto'
import { installTarget } from './install-target.mjs'
import { PINNED_APP_ORIGIN, validateProfileOrigin } from './security-policy.mjs'

export function personalReleaseTag(version, origin) {
  if (!origin?.startsWith('https://') || validateProfileOrigin(origin) !== origin ||
      new URL(origin).hostname === new URL(PINNED_APP_ORIGIN).hostname) {
    throw new Error('Expected a canonical HTTPS personal site origin')
  }
  return `desktop-v${version}-personal-${createHash('sha256').update(origin).digest('hex').slice(0, 16)}`
}

// A personal feed can point only at this repository's exact site-bound asset.
// Never derive the trust anchor from a profile, the response or the active tab.
export function isPersonalAsset(origin, version, fileName, url, size) {
  if (installTarget.edition !== 'personal' || origin !== installTarget.origin ||
      !/^\d+\.\d+\.\d+$/.test(version) || !fileName || !Number.isSafeInteger(size) || size <= 0) return false
  const tag = personalReleaseTag(version, origin)
  return url === `https://github.com/dream-star-end/smart-assistant/releases/download/${tag}/${fileName}`
}

export function matchesInstallSource(release) {
  if (!release || release.origin !== installTarget.origin) return false
  if (installTarget.edition === 'commercial') return release.origin === PINNED_APP_ORIGIN && !release.personalFeed
  return release.personalFeed === true && !release.commercialFeed &&
    isPersonalAsset(release.origin, release.latestVersion, release.fileName, release.installerUrl, release.size)
}
