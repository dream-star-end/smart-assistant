import assert from 'node:assert/strict'
import test from 'node:test'

import {
  checkForDesktopUpdate,
  compareSemver,
  isSafeHttpsUrl,
  selectPlatformRelease,
} from '../src/updateChecker.mjs'

const VALID_SHA256 = 'a'.repeat(64)

test('compareSemver orders major/minor/patch and prereleases accurately', () => {
  assert.equal(compareSemver('0.5.0', '0.5.0'), 0)
  assert.equal(compareSemver('0.5.0', '0.6.0'), -1)
  assert.equal(compareSemver('1.0.0', '0.9.9'), 1)
  assert.equal(compareSemver('0.5.0-beta.1', '0.5.0'), -1)
  assert.equal(compareSemver('v0.5.0', '0.5.0'), 0)
  assert.equal(compareSemver('not-semver', '0.5.0'), null)
})

test('selectPlatformRelease validates strict HTTPS URL and 64-hex SHA-256', () => {
  const win = selectPlatformRelease(
    {
      'win32-x64': {
        url: 'https://github.com/dream-star-end/openclaude/releases/download/v0.6.0/Clarvy-Setup-0.6.0-x64.exe',
        fileName: 'Clarvy-Setup-0.6.0-x64.exe',
        sha256: VALID_SHA256.toUpperCase(),
        size: 85_000_000,
        signed: true,
      },
    },
    { platform: 'win32', arch: 'x64' },
  )
  assert.equal(win.platformKey, 'win32-x64')
  assert.equal(win.sha256, VALID_SHA256)
  assert.equal(win.signed, true)

  const unsafe = selectPlatformRelease(
    {
      'win32-x64': {
        url: 'http://insecure.example/Clarvy.exe',
        sha256: 'not-a-sha',
      },
    },
    { platform: 'win32', arch: 'x64' },
  )
  assert.equal(unsafe.url, null)
  assert.equal(unsafe.sha256, null)
  assert.equal(isSafeHttpsUrl('javascript:alert(1)'), false)
  assert.equal(isSafeHttpsUrl('https://user:pass@example.com/a.exe'), false)
})

test('checkForDesktopUpdate detects newer version, up-to-date, and required policy signals', async () => {
  const newer = await checkForDesktopUpdate({
    origin: 'https://claudeai.chat',
    currentVersion: '0.5.0',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: async (url) => {
      assert.equal(url, 'https://claudeai.chat/api/desktop/releases/latest')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: '0.6.0',
          configured: true,
          releasePageUrl: 'https://github.com/dream-star-end/openclaude/releases/latest',
          publishedAt: '2026-12-13T18:00:00.000Z',
          notes: 'Windows E2E upgrade',
          platforms: {
            'win32-x64': {
              url: 'https://github.com/dream-star-end/openclaude/releases/download/v0.6.0/Clarvy-Setup-0.6.0-x64.exe',
              fileName: 'Clarvy-Setup-0.6.0-x64.exe',
              sha256: VALID_SHA256,
              size: 90_000_000,
              signed: false,
            },
          },
        }),
      }
    },
  })
  assert.equal(newer.ok, true)
  assert.equal(newer.status, 'recommended')
  assert.equal(newer.updateAvailable, true)
  assert.equal(newer.required, false)
  assert.equal(newer.latestVersion, '0.6.0')
  assert.equal(newer.sha256, VALID_SHA256)
  assert.equal(
    newer.downloadUrl,
    'https://github.com/dream-star-end/openclaude/releases/download/v0.6.0/Clarvy-Setup-0.6.0-x64.exe',
  )
  assert.equal(newer.installerUrl, newer.downloadUrl)
  assert.equal(newer.canDownloadInApp, true)

  const same = await checkForDesktopUpdate({
    origin: 'https://claudeai.chat',
    currentVersion: '0.6.0',
    platform: 'win32',
    arch: 'x64',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        version: '0.6.0',
        configured: true,
        releasePageUrl: 'https://github.com/dream-star-end/openclaude/releases/latest',
        platforms: {},
      }),
    }),
  })
  assert.equal(same.status, 'up-to-date')
  assert.equal(same.updateAvailable, false)

  // Host UPDATE_REQUIRED or bootstrapUpgradePolicy=required surfaces even if releases endpoint returns 404
  const hostRequired = await checkForDesktopUpdate({
    origin: 'https://claudeai.chat',
    currentVersion: '0.5.0',
    hostUpdateRequired: true,
    fetchImpl: async () => ({ ok: false, status: 404 }),
  })
  assert.equal(hostRequired.ok, true)
  assert.equal(hostRequired.status, 'required')
  assert.equal(hostRequired.required, true)
  assert.equal(hostRequired.reason, 'host_update_required')

  const bootstrapRequired = await checkForDesktopUpdate({
    origin: 'https://claudeai.chat',
    currentVersion: '0.5.0',
    bootstrapUpgradePolicy: 'required',
    fetchImpl: async () => {
      throw new Error('network down')
    },
  })
  assert.equal(bootstrapRequired.status, 'required')
  assert.equal(bootstrapRequired.required, true)
})

test('checkForDesktopUpdate keeps externalOnly security baseline for non-prod origins and supports darwin-x64 on prod', async () => {
  const releasePayload = {
    version: '0.6.0',
    configured: true,
    releasePageUrl: 'https://github.com/dream-star-end/smart-assistant/releases/latest',
    platforms: {
      'darwin-x64': {
        url: 'https://github.com/dream-star-end/smart-assistant/releases/download/desktop-v0.6.0/Clarvy-0.6.0-x64.dmg',
        fileName: 'Clarvy-0.6.0-x64.dmg',
        sha256: VALID_SHA256,
        size: 112_000_000,
        signed: true,
      },
    },
  }

  // Non-prod / custom server must remain externalOnly with canDownloadInApp = false.
  const dogfood = await checkForDesktopUpdate({
    origin: 'https://v3-dev-sg.claudeai.chat',
    currentVersion: '0.5.2',
    platform: 'darwin',
    arch: 'x64',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => releasePayload,
    }),
  })
  assert.equal(dogfood.ok, true)
  assert.equal(dogfood.updateAvailable, true)
  assert.equal(dogfood.externalOnly, true)
  assert.equal(dogfood.canDownloadInApp, false)
  assert.equal(dogfood.installerUrl, null)
  assert.equal(dogfood.downloadUrl, releasePayload.releasePageUrl)
  assert.equal(dogfood.releasePageUrl, releasePayload.releasePageUrl)

  // Official prod origin supports darwin-x64 in-app verified download.
  const prodIntelMac = await checkForDesktopUpdate({
    origin: 'https://claudeai.chat',
    currentVersion: '0.5.2',
    platform: 'darwin',
    arch: 'x64',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => releasePayload,
    }),
  })
  assert.equal(prodIntelMac.ok, true)
  assert.equal(prodIntelMac.externalOnly, false)
  assert.equal(prodIntelMac.canDownloadInApp, true)
  assert.equal(prodIntelMac.platformKey, 'darwin-x64')
  assert.equal(prodIntelMac.fileName, 'Clarvy-0.6.0-x64.dmg')
  assert.equal(prodIntelMac.installerUrl, releasePayload.platforms['darwin-x64'].url)
})
