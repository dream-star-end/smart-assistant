import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PINNED_APP_ORIGIN } from './security-policy.mjs'
import { compareSemver } from './updateChecker.mjs'
import { matchesInstallSource } from './updateSource.mjs'

const delays = [30_000, 120_000, 600_000, 1_800_000]
const transient = new Set(['NETWORK_ERROR', 'STALL_TIMEOUT', 'HTTP_ERROR', 'ECONNRESET', 'EAI_AGAIN',
  'ETIMEDOUT', 'ENETUNREACH', 'ECONNREFUSED', 'INCOMPLETE_DOWNLOAD', 'EMPTY_BODY'])

// Retry through the feed, not a cached URL: a newer or withdrawn version wins.
// Explicit cancellation suspends that version until manual retry or a new release.
export function createUpdateRecovery(check, { schedule = setTimeout, clear = clearTimeout } = {}) {
  let timer = null
  let attempts = 0
  let paused = null
  let generation = 0
  const stop = () => {
    generation++
    if (timer !== null) clear(timer)
    timer = null
  }
  function arm(ms) {
    stop()
    const id = generation
    timer = schedule(() => {
      if (id !== generation) return
      timer = null
      check()
    }, ms)
    timer?.unref?.()
  }
  function reset() {
    stop()
    attempts = 0
    paused = null
  }
  return {
    reset,
    pause(version) { reset(); paused = version },
    allows(version) { return !paused || paused !== version },
    failed(code) {
      if (timer !== null || attempts >= delays.length || !transient.has(code)) return
      arm(delays[attempts++])
    },
    reconnect() {
      if (timer !== null || attempts > 0) arm(2_000)
    },
    checking: stop,
  }
}

export function matchesDownloadedRelease(release, ready, origin) {
  return Boolean(release?.canDownloadInApp && release.newerRelease && release.origin === origin &&
    matchesInstallSource(release) && ready?.status === 'ready' && ready.verified &&
    ready.targetVersion === release.latestVersion && ready.fileName === release.fileName &&
    ready.actualSha256 === release.sha256 && ready.expectedSha256 === release.sha256)
}

// A signed flag is not proof. Both binaries are independently verified by the
// native installer immediately before the handoff. A signed installation may
// never be downgraded to an unsigned one (including via the manual path).
export function installationMode(release, target, installed, currentVersion) {
  if (!release?.canDownloadInApp || !matchesInstallSource(release) || target.origin !== release.origin ||
      release.currentVersion !== currentVersion || compareSemver(currentVersion, release.latestVersion) !== -1 ||
      !['trusted', 'unsupported', 'unsigned'].includes(installed) ||
      (installed === 'trusted' && !release.signed)) return 'blocked'
  const base = `${PINNED_APP_ORIGIN}/desktop-downloads/${release.latestVersion}/`
  return target.edition === 'commercial' && target.origin === PINNED_APP_ORIGIN &&
    release.commercialFeed && installed === 'trusted' && release.signed && release.size > 0 &&
    /^\d+\.\d+\.\d+$/.test(release.latestVersion) && release.installerUrl === base + release.fileName
    ? 'automatic' : 'manual'
}

// This marker is a receipt only. It never supplies a path, executable or URL.
export function installReceipt(dir) {
  const file = path.join(dir, 'pending-update.json')
  return {
    async mark(version) {
      await mkdir(dir, { recursive: true })
      await writeFile(`${file}.tmp`, JSON.stringify({ version }), { mode: 0o600 })
      await rename(`${file}.tmp`, file)
    },
    async clear() {
      await rm(file, { force: true })
    },
    async consume(currentVersion) {
      let raw
      try { raw = await readFile(file, 'utf8') } catch { return null }
      await rm(file, { force: true })
      try {
        const { version } = JSON.parse(raw)
        const cmp = compareSemver(currentVersion, version)
        return cmp === null ? null : { version, updated: cmp >= 0 }
      } catch { return null }
    },
  }
}
